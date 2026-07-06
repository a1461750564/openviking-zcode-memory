# OpenViking ZCode Memory Plugin

基于 [OpenViking](https://github.com/volcengine/OpenViking) Claude Code 插件适配，为 ZCode 提供长期语义记忆能力。

## 功能

- **自动记忆召回**（SessionStart / UserPromptSubmit）：在会话开始和每次用户提问时，自动搜索 OpenViking 记忆库，注入相关上下文
- **自动记忆捕获**（Stop）：每次 assistant 回复结束后，自动将对话推送到 OV session，积累到阈值后触发 VLM 提取
- **用户消息推送**（UserPromptSubmit）：ZCode 的 Stop hook 只有 assistant 响应，因此在 auto-recall 中并行推送 user prompt
- **孤儿会话清理**（SessionStart）：ZCode 没有 SessionEnd 事件，通过 idle-TTL sweep 机制在下次启动时提交遗留的 pending 消息

## 与原版（Claude Code）的区别

| 特性 | Claude Code 版 | ZCode 适配版 |
|------|---------------|-------------|
| Stop hook 数据来源 | 读取 transcript 文件 | 从 stdin `responseText` 获取 |
| User 消息捕获 | auto-capture 从 transcript 提取 | auto-recall 并行推送 |
| 会话结束清理 | SessionEnd hook | idle-TTL sweep（SessionStart） |
| 支持的 hook 事件 | 7 种 | 3 种（SessionStart / UserPromptSubmit / Stop） |

## 安装

### 前置条件

1. 安装并运行 [OpenViking](https://github.com/volcengine/OpenViking) 服务（默认 `http://127.0.0.1:1933`）
2. 安装 ZCode

### 方法一：通过 marketplace 安装

```bash
# 1. 添加 marketplace
zcode plugins marketplace add /path/to/this/repo

# 2. 安装插件
zcode plugins install openviking-zcode-memory@openviking-plugins-local

# 3. 重启 ZCode
```

### 方法二：手动安装

```bash
# 1. 复制插件到 ZCode 缓存目录
mkdir -p ~/.zcode/cli/plugins/cache/openviking-plugins-local/openviking-zcode-memory/0.2.2
cp -r openviking-zcode-memory/* ~/.zcode/cli/plugins/cache/openviking-plugins-local/openviking-zcode-memory/0.2.2/

# 2. 复制 marketplace 定义
mkdir -p ~/.zcode/cli/plugins/marketplaces/openviking-plugins-local/.claude-plugin
cp .claude-plugin/marketplace.json ~/.zcode/cli/plugins/marketplaces/openviking-plugins-local/.claude-plugin/

# 3. 注册到 installed_plugins.json（参考下方配置）

# 4. 在 config.json 中启用
# ~/.zcode/cli/config.json → plugins.enabledPlugins:
#   "openviking-zcode-memory@openviking-plugins-local": true

# 5. 重启 ZCode
```

### installed_plugins.json 配置

在 `~/.zcode/cli/plugins/installed_plugins.json` 的 `plugins` 数组中添加：

```json
{
  "id": "openviking-zcode-memory@openviking-plugins-local",
  "name": "openviking-zcode-memory",
  "marketplace": "openviking-plugins-local",
  "version": "0.2.2-zcode",
  "installPath": "/Users/<your-username>/.zcode/cli/plugins/cache/openviking-plugins-local/openviking-zcode-memory/0.2.2",
  "installedAt": "2026-07-06T08:40:00.000Z",
  "updatedAt": "2026-07-06T08:40:00.000Z",
  "scope": "user",
  "source": "./openviking-zcode-memory"
}
```

## 配置

### OpenViking 配置（~/.openviking/ov.conf）

```json
{
  "claude_code": {
    "debug": true,
    "commitTokenThreshold": 5000
  }
}
```

`commitTokenThreshold` 控制 pending 消息积累到多少 token 时触发 commit（VLM 提取）。默认 20000，建议降到 5000 以获得更频繁的记忆提取。

### 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `OPENVIKING_ZCODE_ACTIVE_WINDOW_MS` | `120000` (2 min) | 启发式 commit 的时间窗口 |
| `OPENVIKING_ZCODE_IDLE_TTL_MS` | `1800000` (30 min) | 超时判定会话为孤儿的时间 |

## 技术细节

### auto-capture.mjs（Stop hook）

ZCode 的 Stop hook 通过 stdin 传入 `{ responseText, session_id, cwd }`，直接从 `responseText` 获取 assistant 响应文本，不依赖 transcript 文件。

### auto-recall.mjs（UserPromptSubmit hook）

在搜索记忆的同时，将 user prompt 推送到 OV session（`addMessage`）。使用 `await` 确保推送完成后再执行搜索。

### session-start.mjs（SessionStart hook）

- **Active-window 启发式**：扫描 `~/.openviking/zcode-plugin-state/`，找到除当前 session 外在 2 分钟内活跃的 session，如果恰好 1 个则立即 commit
- **Idle-TTL sweep**：commit 所有超过 30 分钟未更新的 state 文件

## License

Apache-2.0
