#!/usr/bin/env node

/**
 * SessionStart Hook (ZCode-adapted).
 *
 * Three responsibilities:
 *
 *   1. Idle-TTL sweep (ZCode adaptation, source=startup only):
 *      ZCode has no SessionEnd event. When a ZCode session is closed
 *      (Ctrl+C, /exit, crash), pending messages in the OV session are
 *      left uncommitted. On the next startup, we scan state files in
 *      ~/.openviking/zcode-plugin-state/ and commit any session whose
 *      lastUpdatedAt is older than IDLE_TTL_MS (default 30 min).
 *      Also runs the active-window heuristic: if exactly one other
 *      session was active within ACTIVE_WINDOW_MS (default 2 min), it
 *      is committed immediately (the just-ended session).
 *
 *   2. Profile injection (every source unless OPENVIKING_NO_AUTO_INJECT=1):
 *      full profile.md + description-annotated ls of preferences/ and
 *      entities/. Total capped at OPENVIKING_PROFILE_TOKEN_BUDGET.
 *
 *   3. Archive injection (resume only): OV's persistent session's
 *      latest_archive_overview + pre-archive abstracts, fetched at
 *      OPENVIKING_RESUME_CONTEXT_BUDGET tokens. Re-hydrates context
 *      lost when ZCode restarted.
 *
 * The composed payload is mirrored to ~/.openviking/last_inject.md for audit.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { isPluginEnabled, loadConfig } from "./config.mjs";
import { createLogger } from "./debug-log.mjs";
import {
  commitSession,
  deriveOvSessionId,
  getSessionContext,
  isBypassed,
  makeFetchJSON,
} from "./lib/ov-session.mjs";
import { replayPending } from "./lib/pending-queue.mjs";
import { buildProfileBlock, estimateTokens } from "./lib/profile-inject.mjs";
import { writeJsonState } from "./lib/state.mjs";
import {
  clearState,
  listStates,
} from "./lib/zcode-session-state.mjs";

// Idle-TTL sweep constants (ported from codex-memory-plugin/session-start-commit.mjs).
// Active window: sessions touched within this window are candidates for
// the "just ended" heuristic commit.
const ACTIVE_WINDOW_MS = (() => {
  const v = Number(process.env.OPENVIKING_ZCODE_ACTIVE_WINDOW_MS);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 120_000; // 2 min
})();

// Idle TTL: sessions older than this are considered orphaned (Ctrl+C, /exit,
// crash) and get committed + cleared on the next startup.
const IDLE_TTL_MS = (() => {
  const v = Number(process.env.OPENVIKING_ZCODE_IDLE_TTL_MS);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 1_800_000; // 30 min
})();

if (!isPluginEnabled()) {
  process.stdout.write(JSON.stringify({ decision: "approve" }) + "\n");
  process.exit(0);
}

const cfg = loadConfig();
const { log, logError } = createLogger("session-start");
const fetchJSON = makeFetchJSON(cfg);

function output(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function approve(additionalContext) {
  const out = { decision: "approve" };
  if (additionalContext) {
    out.hookSpecificOutput = {
      hookEventName: "SessionStart",
      additionalContext,
    };
  }
  output(out);
}

/**
 * Build the inner <session-archive> block from session context.
 * Returns null when there is no archive content yet.
 */
function formatArchiveSection(sessionCtx) {
  if (!sessionCtx || typeof sessionCtx !== "object") return null;
  const overview = (sessionCtx.latest_archive_overview || "").trim();
  if (!overview) return null;

  const abstracts = Array.isArray(sessionCtx.pre_archive_abstracts)
    ? sessionCtx.pre_archive_abstracts.filter((a) => typeof a === "string" && a.trim())
    : [];

  const lines = [
    "<session-archive>",
    `  <archive-overview>${overview}</archive-overview>`,
  ];
  for (const abs of abstracts.slice(0, 5)) {
    lines.push(`  <archive-abstract>${abs.trim()}</archive-abstract>`);
  }
  lines.push("</session-archive>");
  return lines.join("\n");
}

function writeLastInject(content) {
  try {
    const path = join(homedir(), ".openviking", "last_inject.md");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, "utf-8");
  } catch {
    /* best effort — last_inject.md is for audit only */
  }
}

/**
 * Commit and clear a single orphaned session's state file.
 * On commit failure, preserve state (don't clear) so the next sweep retries.
 * Returns { committed: bool, ovSessionId: string|null }.
 */
async function commitAndClear(state, reason) {
  if (state.ovSessionId) {
    const ovSessionId = state.ovSessionId;
    const commitRes = await commitSession(fetchJSON, ovSessionId);
    if (!commitRes.ok) {
      logError("sweep_commit_failed_keep_state", {
        reason,
        zcodeSessionId: state.zcodeSessionId,
        ovSessionId,
      });
      return { committed: false, ovSessionId: null };
    }
    log("sweep_commit", {
      reason,
      zcodeSessionId: state.zcodeSessionId,
      ovSessionId,
    });
    await clearState(state.zcodeSessionId);
    return { committed: true, ovSessionId };
  }
  // No OV session attached — nothing to commit, but stale state should be removed.
  log("sweep_clear_no_ov", { reason, zcodeSessionId: state.zcodeSessionId });
  await clearState(state.zcodeSessionId);
  return { committed: true, ovSessionId: null };
}

/**
 * Idle-TTL sweep + active-window heuristic.
 * Runs on SessionStart source="startup" to catch sessions orphaned by
 * Ctrl+C, /exit, or crash. Ported from codex-memory-plugin/session-start-commit.mjs.
 *
 * Returns a summary message (or null if nothing was committed).
 */
async function sweepOrphanedSessions(newSessionId) {
  const now = Date.now();
  const states = await listStates();

  // ── Active-window heuristic ──────────────────────────────────────────
  // Find sessions OTHER than the current one that were recently active.
  // If exactly 1 is recent, it's likely the just-ended session → commit it.
  // If ≥2 are recent, we can't tell which ended → defer to idle TTL.
  const otherStates = states.filter(
    (s) => s?.zcodeSessionId && s.zcodeSessionId !== newSessionId,
  );
  const recentlyActive = otherStates.filter(
    (s) => typeof s.lastUpdatedAt === "number"
      && (now - s.lastUpdatedAt) <= ACTIVE_WINDOW_MS,
  );

  let heuristicCommitted = 0;
  const committedOvIds = [];
  // Track sessions committed by the heuristic so the idle-TTL loop below
  // doesn't re-process them. Avoids a second listStates() disk read.
  const committedZcodeIds = new Set();

  if (recentlyActive.length === 1) {
    const target = recentlyActive[0];
    log("sweep_heuristic", {
      branch: "1_active",
      action: "commit",
      zcodeSessionId: target.zcodeSessionId,
      ovSessionId: target.ovSessionId,
    });
    const r = await commitAndClear(target, "heuristic_1_active");
    if (r.committed) {
      heuristicCommitted += 1;
      if (r.ovSessionId) committedOvIds.push(r.ovSessionId);
      committedZcodeIds.add(target.zcodeSessionId);
    }
  } else {
    log("sweep_heuristic", {
      branch: recentlyActive.length === 0 ? "0_active" : ">=2_active",
      action: recentlyActive.length === 0 ? "noop" : "skip; rely on idle TTL",
      activeCount: recentlyActive.length,
    });
  }

  // ── Idle TTL sweep (tail) ─────────────────────────────────────────────
  // Any state file older than IDLE_TTL_MS gets committed + cleared.
  // This catches SIGTERM/Ctrl+C/`/exit` exits and crashes.
  // Reuses the in-memory `states` list from the initial listStates() call,
  // skipping any already committed by the heuristic above.
  let idleCommitted = 0;
  for (const s of states) {
    if (!s?.zcodeSessionId) continue;
    if (committedZcodeIds.has(s.zcodeSessionId)) continue;
    if (typeof s.lastUpdatedAt !== "number") continue;
    if ((now - s.lastUpdatedAt) <= IDLE_TTL_MS) continue;
    log("sweep_idle", {
      zcodeSessionId: s.zcodeSessionId,
      ovSessionId: s.ovSessionId,
      ageMs: now - s.lastUpdatedAt,
    });
    const r = await commitAndClear(s, "idle_ttl");
    if (r.committed) {
      idleCommitted += 1;
      if (r.ovSessionId) committedOvIds.push(r.ovSessionId);
    }
  }

  const totalCommitted = heuristicCommitted + idleCommitted;
  log("sweep_done", {
    heuristicCommitted,
    idleCommitted,
    totalCommitted,
    ovSessionIds: committedOvIds,
  });

  if (totalCommitted === 0) return null;
  if (committedOvIds.length === 1) return `OpenViking session ${committedOvIds[0]} committed (orphan sweep)`;
  return `OpenViking sessions ${committedOvIds.join(", ")} committed (orphan sweep)`;
}

async function main() {
  let input = {};
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    input = JSON.parse(Buffer.concat(chunks).toString() || "{}");
  } catch { /* best effort */ }

  const source = input.source || "startup";
  const sessionId = input.session_id;
  const cwd = input.cwd;
  log("start", { source, sessionId });

  if (isBypassed(cfg, { sessionId, cwd })) {
    log("skip", { reason: "bypass_session_pattern" });
    approve();
    return;
  }

  const willInjectProfile = !cfg.noAutoInject;
  const willInjectArchive = (source === "resume" || source === "compact") && !!sessionId;

  const health = await fetchJSON("/health");
  if (!health.ok) {
    logError("health_check", "server unreachable");
    approve();
    return;
  }

  // Pending replay is independent from profile/archive injection. A user may
  // disable injection but still expect failed writes from prior short-lived
  // coding sessions to be recovered when OpenViking is healthy again.
  try {
    const replayResult = await replayPending(fetchJSON, log);
    if (replayResult.replayed > 0 || replayResult.failed > 0 || replayResult.deferred > 0) {
      log("pending-replay", replayResult);
    }
  } catch (err) {
    logError("pending-replay", err);
  }

  // ── Idle-TTL sweep (ZCode adaptation) ─────────────────────────────────
  // ZCode has no SessionEnd event. On startup, commit orphaned sessions
  // (Ctrl+C, /exit, crash) whose pending messages were never committed.
  // Resume is skipped — same session continues, not an orphan.
  let sweepMessage = null;
  if (source === "startup" && sessionId) {
    try {
      sweepMessage = await sweepOrphanedSessions(sessionId);
    } catch (err) {
      logError("sweep_uncaught", err);
    }
  }

  if (!willInjectProfile && !willInjectArchive) {
    log("skip", { reason: "no_injection_planned", source, noAutoInject: cfg.noAutoInject });
    approve();
    return;
  }

  // 1. Profile injection — every source unless explicitly disabled.
  let profile = null;
  if (!cfg.noAutoInject) {
    try {
      profile = await buildProfileBlock(fetchJSON, cfg.profileTokenBudget, cfg.peerId);
    } catch (err) {
      logError("profile_inject", err);
    }
  }

  // 2. Archive injection — resume/compact only, requires session_id.
  let archiveSection = null;
  let ovSessionId = null;
  if ((source === "resume" || source === "compact") && sessionId) {
    ovSessionId = deriveOvSessionId(sessionId);
    const sessionCtx = await getSessionContext(fetchJSON, ovSessionId, cfg.resumeContextBudget);
    archiveSection = formatArchiveSection(sessionCtx);
  }

  // One-shot signal for the statusline (preserved from prior behavior:
  // statusline expects this on every resume/compact, regardless of whether
  // OV had archive content to inject).
  if (source === "resume" || source === "compact") {
    writeJsonState("last-session-event.json", {
      source,
      cc_session_id: sessionId,
      ov_session_id: ovSessionId,
      had_context: Boolean(archiveSection),
    });
  }

  // Compose. If both halves are empty, return without injecting.
  const sections = [];
  if (profile?.block) sections.push(profile.block);
  if (archiveSection) sections.push(archiveSection);

  if (sections.length === 0) {
    log("no_inject", { source, profile: !!profile, archive: !!archiveSection });
    // Even without profile/archive injection, surface sweep results.
    approve(sweepMessage || undefined);
    return;
  }

  const composed = `<openviking-context source="${source}">\n${sections.join("\n")}\n</openviking-context>`;
  writeLastInject(composed);

  // Append sweep message to the injected context if any sessions were committed.
  const finalContext = sweepMessage
    ? `${composed}\n\n<!-- ${sweepMessage} -->`
    : composed;

  if (cfg.debug) {
    process.stderr.write(
      `[ov] session-start injected ~${finalContext.length} chars / ~${estimateTokens(finalContext)} tokens` +
      (profile ? ` (profile=${profile.profileChars} chars, prefs=${profile.prefCount}${profile.droppedPref ? `(+${profile.droppedPref} dropped)` : ""}, entities=${profile.entCount}${profile.droppedEnt ? `(+${profile.droppedEnt} dropped)` : ""})` : "") +
      (archiveSection ? " +archive" : "") +
      (sweepMessage ? " +sweep" : "") +
      "\n",
    );
  }

  log("inject", {
    source,
    chars: finalContext.length,
    tokens: estimateTokens(finalContext),
    profile: profile && {
      tokens: profile.tokens,
      profileChars: profile.profileChars,
      prefCount: profile.prefCount,
      entCount: profile.entCount,
      droppedPref: profile.droppedPref,
      droppedEnt: profile.droppedEnt,
    },
    archive: Boolean(archiveSection),
    sweep: Boolean(sweepMessage),
  });
  approve(finalContext);
}

main().catch((err) => { logError("uncaught", err); approve(); });
