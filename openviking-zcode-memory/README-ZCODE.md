# OpenViking ZCode 适配版插件

基于 Claude Code 版 OpenViking 插件适配，支持 ZCode 的 hook 系统。

## 与原版的区别

### 1. auto-capture.mjs（Stop hook）

**原版问题**：Claude Code 在 Stop hook 时传入完整对话的 transcript 文件路径，插件读取文件提取增量消息。ZCode 的 `mdn()` 函数只写入当前一条 assistant 响应到临时文件，且 ZCode 的 `cleanup` 回调会在父进程退出后立即删除该文件——与 `maybeDetach` 的 detached worker 产生竞态条件，导致 worker 读取文件时 ENOENT。

**适配方案**：检测 ZCode 模式（`input.responseText` 存在于 stdin），直接从 stdin 获取 assistant 响应文本，完全不读 transcript 文件。同时跳过 `capturedTurnCount` 增量追踪（ZCode 每次都是新的 1-turn transcript，增量无意义）。

### 2. auto-recall.mjs（UserPromptSubmit hook）

**原版问题**：Claude Code 的 transcript 包含 user 和 assistant 消息，auto-capture 可以同时捕获。ZCode 的 Stop hook 只有 assistant 响应，user 消息不会被捕获。

**适配方案**：在 auto-recall 中，搜索记忆的同时并行将 user prompt 推送到 OV session（`addMessage`）。两个操作通过 `Promise.all` 模式并行（push 不 await，不增加延迟）。

### 3. hooks.json

移除了 ZCode 不支持的 hook 事件：

| 事件 | 原版 | 适配版 | 原因 |
|------|------|--------|------|
| SessionStart | ✅ | ✅ | ZCode 支持（新增 idle-TTL sweep） |
| UserPromptSubmit | ✅ | ✅ | ZCode 支持 |
| Stop | ✅ | ✅ | ZCode 支持（仅无 tool call 时触发） |
| PreCompact | ✅ | ❌ 移除 | ZCode 无此事件 |
| SessionEnd | ✅ | ❌ 移除 | ZCode 无此事件 |
| SubagentStart | ✅ | ❌ 移除 | ZCode 无此事件 |
| SubagentStop | ✅ | ❌ 移除 | ZCode 无此事件 |

### 4. session-start.mjs（idle-TTL sweep）

**原版问题**：Claude Code 有 SessionEnd 事件，会话关闭时 commit pending 消息。ZCode 没有此事件，Ctrl+C / `/exit` / 崩溃时 pending 消息永远不会被 commit。

**适配方案**：在 SessionStart（source=startup）时运行 sweep，参考 codex-memory-plugin 的设计：

- **Active-window 启发式**：扫描 `~/.openviking/zcode-plugin-state/` 下的 state 文件，找到除当前 session 外在 2 分钟内活跃的 session。如果恰好 1 个，立即 commit（这很可能就是刚关闭的会话）。如果 ≥2 个，跳过（无法确定哪个结束了）。
- **Idle-TTL sweep**：在 active-window 之后运行，commit 所有超过 30 分钟未更新的 state 文件。捕获 Ctrl+C / `/exit` / 崩溃等场景。
- **State 追踪**：`auto-capture.mjs` 和 `auto-recall.mjs` 在每次推送消息后更新 `lastUpdatedAt`，sweep 据此判断会话是否已孤儿化。

| 配置项 | 环境变量 | 默认值 | 说明 |
|--------|----------|--------|------|
| Active window | `OPENVIKING_ZCODE_ACTIVE_WINDOW_MS` | `120000` (2 min) | 启发式 commit 的时间窗口 |
| Idle TTL | `OPENVIKING_ZCODE_IDLE_TTL_MS` | `1800000` (30 min) | 超时判定会话为孤儿的时间 |

## 安装方法

### 方法一：替换 ZCode 插件缓存

```bash
# 1. 备份原插件
mv ~/.zcode/cli/plugins/cache/openviking-plugins-local/openviking-zcode-memory/0.2.2 \
   ~/.zcode/cli/plugins/cache/openviking-plugins-local/openviking-zcode-memory/0.2.2.bak

# 2. 复制适配版
cp -r /Users/jiaye/ZCodeProject/openviking-zcode-memory \
   ~/.zcode/cli/plugins/cache/openviking-plugins-local/openviking-zcode-memory/0.2.2

# 3. 重启 ZCode
```

### 方法二：注册为本地插件

在 `~/.zcode/cli/config.json` 中添加：

```json
{
  "plugins": {
    "localPlugins": [
      {
        "source": "/Users/jiaye/ZCodeProject/openviking-zcode-memory",
        "enabled": true
      }
    ]
  }
}
```

## 配置

在 `~/.openviking/ov.conf` 中添加 `claude_code` 配置段：

```json
{
  "claude_code": {
    "debug": true,
    "commitTokenThreshold": 5000
  }
}
```

| 配置项 | 默认值 | 推荐值 | 说明 |
|--------|--------|--------|------|
| `debug` | `false` | `true` | 启用 hook 调试日志，写入 `~/.openviking/logs/cc-hooks.log` |
| `commitTokenThreshold` | `20000` | `5000` | commit 触发阈值。ZCode 每次只捕获 1 条响应（~500-2000 tokens），20000 太高需要 10-40 轮才触发 commit |

## 验证

安装后：

1. 重启 ZCode
2. 发送一条消息，检查 `~/.openviking/logs/cc-hooks.log`：
   - 应有 `auto-recall` 的 `start` 和 `user_msg_push` 日志
   - 应有 `auto-capture` 的 `zcode_capture` 日志
3. 对话 3-5 轮后，检查日志是否有 `commit` 记录
4. 在 OV 控制台检查是否有新 session 和 archive

## 工作原理

```
ZCode 启动 / 新会话
    │
    ▼
SessionStart hook (session-start.mjs)
    ├── idle-TTL sweep: commit 孤儿会话的 pending 消息
    ├── profile 注入 (profile.md + preferences + entities)
    └── resume 时注入 archive overview
    │
    ▼
用户发送消息
    │
    ▼
UserPromptSubmit hook (auto-recall.mjs)
    ├── 并行1: addMessage(user prompt) → OV session + 更新 lastUpdatedAt
    └── 并行2: search(find) → 注入 <openviking-context> 块
    │
    ▼
模型响应（无 tool call 时）
    │
    ▼
Stop hook (auto-capture.mjs)
    ├── 从 stdin 读取 responseText
    ├── shouldCapture 过滤
    ├── addMessage(assistant response) → OV session + 更新 lastUpdatedAt
    └── 检查 pending_tokens ≥ threshold → commit → VLM 提取
```

## 已知限制

- **Stop hook 仅在无 tool call 时触发**：ZCode 的 Stop hook 只在模型停止且无工具调用时触发。如果模型响应以工具调用结束（如读文件、执行命令），auto-capture 不会触发。下一次无工具调用的响应时会触发。
- **无 SessionEnd commit，但有 idle-TTL sweep 替代**：会话关闭（Ctrl+C / `/exit`）时，pending 消息会在下次 ZCode 启动时被 sweep 机制 commit。如果 30 分钟内没有新 ZCode 启动，pending 消息会一直等待。降低 `commitTokenThreshold` 到 5000 可让活跃会话更频繁地 commit，减少 pending 积压。
- **无 Subagent 捕获**：子代理（Explore）的中间步骤不被捕获，但其输出摘要会回到主会话被捕获。
