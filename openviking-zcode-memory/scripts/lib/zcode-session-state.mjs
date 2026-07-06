/**
 * Per-ZCode-session state for the OpenViking memory plugin.
 *
 * One state file per ZCode session_id, tracking the OpenViking session id
 * and lastUpdatedAt timestamp. The idle-TTL sweep in session-start.mjs
 * uses lastUpdatedAt to detect orphaned sessions (Ctrl+C, /exit, crash)
 * and commits their pending messages before the state is cleared.
 *
 * State directory: $OPENVIKING_ZCODE_STATE_DIR or ~/.openviking/zcode-plugin-state
 *
 * Ported from codex-memory-plugin/scripts/session-state.mjs, adapted for
 * ZCode's session lifecycle (no SessionEnd event, no PreCompact event).
 */

import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULT_STATE_DIR = join(homedir(), ".openviking", "zcode-plugin-state");

export function getStateDir() {
  return process.env.OPENVIKING_ZCODE_STATE_DIR || DEFAULT_STATE_DIR;
}

function safeId(zcodeSessionId) {
  return String(zcodeSessionId).replace(/[^a-zA-Z0-9_-]/g, "_");
}

function statePath(zcodeSessionId) {
  return join(getStateDir(), `${safeId(zcodeSessionId)}.json`);
}

function defaultState(zcodeSessionId) {
  const now = Date.now();
  return {
    zcodeSessionId,
    ovSessionId: null,
    createdAt: now,
    lastUpdatedAt: now,
  };
}

export async function loadState(zcodeSessionId) {
  try {
    const raw = await readFile(statePath(zcodeSessionId), "utf-8");
    const parsed = JSON.parse(raw);
    return { ...defaultState(zcodeSessionId), ...parsed };
  } catch {
    return defaultState(zcodeSessionId);
  }
}

export async function saveState(state) {
  if (!state || !state.zcodeSessionId) return;
  // mode: 0o700 — owner-only access; state files contain session IDs.
  await mkdir(getStateDir(), { recursive: true, mode: 0o700 });
  const next = { ...state, lastUpdatedAt: Date.now() };
  // Atomic write (tmpfile + rename) so a crash mid-write can't leave a
  // truncated/corrupt state file. mode: 0o600 — owner-only read/write.
  const final = statePath(state.zcodeSessionId);
  const tmp = `${final}.tmp`;
  await writeFile(tmp, JSON.stringify(next), { mode: 0o600 });
  await rename(tmp, final);
}

export async function clearState(zcodeSessionId) {
  try {
    await rm(statePath(zcodeSessionId), { force: true });
  } catch { /* best effort */ }
}

export async function listStates() {
  try {
    const dir = getStateDir();
    const files = await readdir(dir);
    const out = [];
    for (const file of files) {
      // .json only — atomic writes briefly create `<id>.json.tmp`, skipped
      // by this check (endsWith(".json") is false for ".json.tmp").
      if (!file.endsWith(".json")) continue;
      try {
        const raw = await readFile(join(dir, file), "utf-8");
        const parsed = JSON.parse(raw);
        if (parsed?.zcodeSessionId) out.push(parsed);
      } catch { /* skip */ }
    }
    return out;
  } catch {
    return [];
  }
}
