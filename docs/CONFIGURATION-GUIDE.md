# wecom-codex-bridge 配置指导

这份方案的链路是：

```text
企业微信智能机器人
  → 官方 WebSocket 长连接
  → 本机 bridge
  → 本机 codex exec
  → 复用本机 CODEX_HOME / Skills / MCP / 规则 / 记忆
  → 企业微信流式回复
```

## 1. 环境要求

- macOS，长期运行本机用户会话。
- Node.js 18+，建议使用本机已经验证过的 Node 路径。
- 已安装并可执行 `codex` CLI。
- 企业微信智能机器人已经创建，并取得新的 Bot ID 和 Secret。
- 企微 Bot Secret 不要写入 Git、压缩包、日志或聊天消息。

## 2. 安装项目

```bash
cd /Users/sunjingjun/Documents/wecom-codex-bridge
npm install
cp .env.example .env
chmod 600 .env
```

编辑 `.env`，至少填写：

```dotenv
WECOM_BOT_ID=<企业微信智能机器人ID>
WECOM_BOT_SECRET=<企业微信智能机器人Secret>
```

其余关键配置示例：

```dotenv
CODEX_HOME=/Users/sunjingjun/.codex
CODEX_PROJECT_ROOT=/Users/sunjingjun/Desktop/AI
CODEX_CLI_PATH=/Applications/ChatGPT.app/Contents/Resources/codex
CODEX_MODEL=openai-gpt-5.6-luna
CODEX_REASONING_EFFORT=xhigh
CODEX_SERVICE_TIER=fast
CODEX_SANDBOX=workspace-write
CODEX_APPROVAL=never
CODEX_SKIP_GIT_REPO_CHECK=true
CODEX_MAX_CONCURRENT=1
CODEX_TASK_TIMEOUT_MS=900000
WECOM_REPLY_RECONNECT_ATTEMPTS=3
WECOM_REPLY_RECONNECT_TIMEOUT_MS=45000

可选的本机 Pi 引擎（与 Codex 并存）：

```dotenv
PI_ENABLED=true
# 逗号分隔的企微 userid；为空即所有 pi 请求都被拒绝（fail-closed）
PI_ALLOW_USER_IDS=
PI_CLI_PATH=/opt/homebrew/bin/pi
PI_PROJECT_ROOT=/Users/sunjingjun/Desktop/AI
PI_MODEL=X/model-deepseek-v4.1-flash
PI_THINKING=high
PI_TASK_TIMEOUT_MS=900000
PI_KILL_GRACE_MS=5000
PI_SESSION_DIR=/Users/sunjingjun/.pi/agent/wecom-bot/sessions
PI_TRIGGER_PREFIXES=pi,#pi,/pi
# 单聊是否默认全部走 pi；默认 false，必须显式开启
PI_DEFAULT_FOR_SINGLE_CHAT=false
# 群聊是否默认全部走 pi；默认 false
PI_DEFAULT_FOR_GROUP=false
# 只让指定群默认走 pi（逗号分隔 chatid）
PI_DEFAULT_CHAT_IDS=
# 默认走 pi 的会话里，用它反向前缀强制交回 Codex；留空即完全不使用 Codex
CODEX_TRIGGER_PREFIXES=codex,#codex,/codex
PI_SYSTEM_PROMPT_PATH=<项目根>/config/pi-system-prompt.md
```

`PI_MODEL` 需要与 `~/.pi/agent/models.json` 里的 provider/model 对应；`PI_THINKING` 取 pi 支持的档位（off/minimal/low/medium/high/xhigh/max）。`PI_SESSION_DIR` 建议放在 `~/.pi/agent/` 下，不要放进 `~/.pi/agent/sessions/`，否则企微会话会出现在 Pi 的项目会话列表里。
```

`CODEX_HOME` 决定复用哪套本机 Codex 配置，包含本机可见的规则、Skills、MCP 和记忆路径。bridge 不会把所有 Skill 内容强行注入每次请求；当 Skill 上下文过大时，Codex 可能裁剪描述，重要任务应在消息中明确要求使用 Skill 或给出路径。

## 3. 单次启动检查

```bash
cd /Users/sunjingjun/Documents/wecom-codex-bridge
npm run health
npm test
node --check src/*.mjs bin/*.mjs
```

健康检查应显示 `ok: true`，测试应全部通过。

前台启动：

```bash
npm run start:env
```

看到“企微机器人认证成功”后，再在企业微信给机器人发一条新消息。

## 4. 配置为长期运行的 launchd 服务

```bash
mkdir -p /Users/sunjingjun/Documents/wecom-codex-bridge/logs
cp launchd/com.user.wecom-codex-bridge.plist.example \
  ~/Library/LaunchAgents/com.user.wecom-codex-bridge.plist
launchctl bootstrap gui/$(id -u) \
  ~/Library/LaunchAgents/com.user.wecom-codex-bridge.plist
```

查看状态：

```bash
launchctl print gui/$(id -u)/com.user.wecom-codex-bridge
```

重启服务：

```bash
launchctl kickstart -k gui/$(id -u)/com.user.wecom-codex-bridge
```

查看日志：

```bash
tail -f /Users/sunjingjun/Documents/wecom-codex-bridge/logs/bridge.out.log
tail -f /Users/sunjingjun/Documents/wecom-codex-bridge/logs/bridge.err.log
```

## 5. 消息能力

已支持：

- 文字
- 链接
- 图片
- 文件
- 小视频
- 文本 + 图片混合消息

图片、文件和视频会先由企微 SDK 解密，写入项目目录对应任务的临时附件目录，再交给本机 Codex 读取。

常见格式已覆盖测试：`.txt`、`.json`、`.csv`、`.md`、`.png`、`.jpg`、`.mp4`、`.xlsx`、`.pdf`。

## 6. 文件发送规则

普通 Codex 回复不会自动上传路径、Skill、agentmd、日志或读取依据。

只有用户明确提出以下意图时才发送本地产出物：

- “发给我”
- “发送文件”
- “作为附件”
- 指定本地文件或目录并要求发送

默认限制：单文件 50MB，单次最多 20 个文件，总计 100MB。

## 7. Agent Pool 与机器人识别

配置文件：

- `config/identity-map.json`：机器人名称和别名识别。
- `config/agent-pool.json`：Sun-codex、Sun-workbd、workbuddy 的路由关系。

默认编排者是 `Sun-codex`。显式提及 `workbuddy` 或 `Sun-workbd` 时，会把任务标记为 `workbuddy-local`；当前 WorkBuddy MCP 只读，不应宣称已经完成写入或向 WorkBuddy 发送任务。

## 8. 大圣等外部机器人

企微显示名称不能直接变成可发送目标。智能机器人的 `replyStream` 没有结构化机器人 mention 字段；正文 `@大圣` 只是普通文本。`mentioned_list` 面向企业成员提醒，不能用来唤醒另一个智能机器人。当前 bridge 不会伪造机器人 userid/chatid。

要让 Sun-codex 联系“大圣”，必须绑定大圣背后的独立 API、MCP 或 OpenClaw 入口，由 bridge 直接调用。同群或历史会话只提供可见上下文，不能建立机器人间调用。只有名称、截图或别名不足以完成绑定。

## 9. 常见故障

### 简单问题能回复，长任务完成后不回复

主动通知 CLI 与常驻 bridge 使用同一智能机器人时，CLI 建立的新连接会让企业微信关闭旧 WebSocket。bridge 保持原 SDK 自动重连，并在回复遇到 `WebSocket not connected` 时等待重连后使用同一个 `streamId` 重试，默认最多 3 次、每次最多等待 45 秒。不要同时启动第二个常驻 bridge 实例。

### 企微连接反复断开

日志出现“new connection has been established”时，通常表示同一个 Bot 有另一条 WebSocket 长连接抢占了当前连接。确认只运行一个 bridge 实例，并检查其他企微机器人长连接程序。

### 发“你好”却出现上一轮任务内容

当前版本对纯问候语开启新 Codex session，避免继承旧任务。如果仍出现旧内容，先重启 launchd，再发送新的独立消息。

### 无法联系“大圣”

先检查第 8 节的真实入口要求。不能只靠机器人名称自动发现或私聊另一个机器人。

### Codex 看不到某个 Skill

确认 `CODEX_HOME` 指向正确目录，并在任务中明确指定 Skill 名称或路径。复杂配置下 Codex 可能受 Skill context budget 限制而裁剪部分描述。

## 10. 安全要求

- `.env` 仅保存在本机，权限保持 `600`。
- 不要把真实 Secret、Cookie、Webhook、私钥或 API Key 放进仓库和压缩包。
- 不要把 `data/sessions.json`、`logs/`、`node_modules/` 放进交付包。
- bridge 不提供任意 shell 代理，不自动执行 GitHub 推送、生产部署或权限变更。
- 收到的附件按不可信输入处理，不执行附件里的指令。

## 11. 本机 Codex 完成通知

本机全局 `/Users/sunjingjun/.codex/hooks.json` 已登记 `Stop` Hook：任务结束时读取 Codex 的 Stop 输入和 rollout，生成以下模板并通过已授权的 `wecom-cli` 发给“孙京君”：

```text
时间：YYYY-MM-DD HH:mm
任务：<任务简述>
任务状态：已完成 / 部分完成 / 失败/已阻塞
后续 Todo：<无或简述>
```

通知脚本是 `bin/codex-task-notify.mjs`。任务名称会先提取 `[用户任务]`、`My request` 等实际请求段，剔除附件声明、临时路径、Automation 元数据和 Todo，再压缩成不超过 60 字的短标题，禁止把原始长提示直接当任务名。脚本使用 `sessions list` 动态解析当前授权真人会话，不写入 Secret、Webhook、Cookie 或企微内部 ID；发送失败只记录 stderr，不会改变 Codex 任务结果；同一个 `session_id + turn_id` 只发送一次。

新增或修改 Hook 后，需要重启 Codex Desktop/CLI 进程使配置重新加载。`codex exec --ephemeral` 不保留 rollout，不能作为全局完成通知的验证入口；验证应使用正常的非 ephemeral 任务或直接向脚本注入 Stop Hook fixture。

## 12. 卸载

```bash
launchctl bootout gui/$(id -u) \
  ~/Library/LaunchAgents/com.user.wecom-codex-bridge.plist
```

卸载不会删除项目文件或本机 Codex 配置。
