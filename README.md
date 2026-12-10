# WX-bridge（原 wecom-codex-bridge）

[![test](https://github.com/PMtfo/wx-bridge/actions/workflows/test.yml/badge.svg)](https://github.com/PMtfo/wx-bridge/actions/workflows/test.yml)

企业微信智能机器人 WebSocket 长连接 → 本机完整 Codex CLI / 本机 pi → 当前 Model 平台配置。

> **非官方项目**：与腾讯、企业微信官方无关；企业微信接入使用官方 `@wecom/aibot-node-sdk`。
>
> **安全边界**：bridge 会把企微消息交给本机 Codex/Pi 执行，等价于「用企微消息遥控这台 Mac」。默认 `PI_ALLOW_USER_IDS` 为空时拒绝所有 pi 请求；请在阅读下文「安全边界」后再对外开放。

## 当前架构

- 企业微信通道使用官方 `@wecom/aibot-node-sdk` 长连接。
- Codex 使用 `/Applications/ChatGPT.app/Contents/Resources/codex exec`。
- 并存一个本机 `pi` 引擎：群聊里以 `pi` / `#pi` / `/pi` 开头，或把 `PI_DEFAULT_FOR_SINGLE_CHAT` 设为 `true` 后的单聊，会改由本机 `pi -p --mode json` 执行。它能跑 shell、读写文件、加载 Skill，进度以流式帧回传。`pi` 引擎有独立授权名单（`PI_ALLOW_USER_IDS`，为空即全拒），与 Codex 链路互不影响；两条链路使用各自的会话，`chat:pi` 与 `chat` 不会互相污染。详见下文「本机 Pi 引擎」。
- 企业微信 bridge 默认显式使用 `openai-gpt-5.6-luna`、`xhigh` 推理强度和 `fast` service tier；这些只对 bridge 生效，不修改桌面 Codex 的全局默认模型。
- 默认 `CODEX_HOME=/Users/sunjingjun/.codex`，因此复用本机 Model 平台、插件、MCP、hooks 和配置。
- 默认启用 `--skip-git-repo-check`，因为桥接目标目录可以不是 Git 仓库；工作目录仍由 `CODEX_PROJECT_ROOT` 固定。
- 完整配置会被加载，但 Codex CLI 仍受自身 skills context budget 约束；本机实测会提示 `Exceeded skills context budget`，并可能从模型可见列表裁剪部分 Skill 描述。需要特定 Skill 时，应在项目规则或 Prompt 中明确指定其路径/名称，不能宣称所有 Skill 同时注入。
- 每个企微单聊/群聊映射一个 Codex session，持久化到 `data/sessions.json`（权限 0600）。
- 三个严格匹配的日报命令会固定在 `/Users/sunjingjun/Documents/项目日报` 调用 `$daily-report-repair-skill`，并使用与普通聊天隔离的日报修复 session：`/检查日报` 只读且不运行生产节点；`/修复日报` 允许修复非发送节点但停在 sender 前；`/修复日报 并补发` 只允许唯一正式 sender 补发未发送且质量通过的主体，不授权更正已发送内容。命令携带附件或额外文字时不会命中确定性路由。
  - 这是可选的本机集成：外部使用者没有这套 Skill/项目时，设 `DAILY_REPORT_ENABLED=false`，或改 `DAILY_REPORT_PROJECT_ROOT` / `DAILY_REPORT_SKILL` 指向自己的实现。
- 同一进程默认串行执行（`CODEX_MAX_CONCURRENT=1`），避免多个消息共享本机资源时互相污染。
- 文件交付使用企业微信官方临时素材接口：识别用户请求或 Codex 最终回复中的本地绝对路径，调用 `uploadMedia` 分片上传，再用 `replyMedia(..., 'file', media_id)` 回传。单文件默认最多 50MB，单次最多 20 个、总计 100MB；临时 `media_id` 有效期约 3 天。
- 入站消息支持文字、链接、图片、文件、小视频和图文混合：文字/链接标题描述 URL 直接作为任务上下文；图片、文件和视频通过官方 `downloadFile(url, aeskey)` 解密下载到 `CODEX_PROJECT_ROOT/.wecom-inbox/<msgid>/`（默认单文件 50MB、单条消息最多 10 个、总计 100MB），再把本地路径交给本机 Codex。图文混合会同时保留文字并下载其中图片。
- Sun-codex 通过 `config/identity-map.json` 识别“我”、`大圣`、`电商直播助手`、`Sun-Wiki`、`Sun-workbd` 和自身 `Sun-codex`。当前发消息者会动态绑定为“我”；尚未确认后端 API、企微 userid 或群聊 chatid 的外部机器人只记录为“已识别但尚未绑定”，不会伪造外部发送目标。Sun-workbd/workbuddy 属于本机 agent pool，已绑定现有 `workbuddy-local` MCP，但当前能力模式是只读。
- Agent 池配置在 `config/agent-pool.json`：Sun-codex 是默认编排者，Sun-workbd / workbuddy 固定映射到现有 `workbuddy-local` MCP（入口为 `workbuddy_dynamic_stdio.py`）。当前 WorkBuddy MCP 只读桥真实探测通过，路由会注入“只读”边界；显式说“让 workbuddy / Sun-workbd …”才命中该节点，否则仍由 Sun-codex 处理。

## 安装

前置：Node.js ≥ 20；一个企业微信智能机器人（Bot ID / Secret）；本机 Codex CLI 或 pi CLI。

```bash
cd /Users/sunjingjun/Documents/wecom-codex-bridge   # 换成你的 clone 目录
npm install
cp .env.example .env
chmod 600 .env
```

把新的企业微信 Secret 写入 `.env`，不要写进代码、Git、日志或对话。此前已经暴露的 Secret 必须先在企业微信后台重置。

## 本地检查

```bash
set -a; source .env; set +a
node bin/health.mjs
BRIDGE_DRY_RUN=true node -e 'import("./src/config.mjs").then(async ({loadConfig}) => { const {CodexRunner}=await import("./src/codex-runner.mjs"); console.log(await new CodexRunner(loadConfig({requireWeCom:false})).run("只回复 READY")); })'
```

## 启动

```bash
set -a; source .env; set +a
node bin/bridge.mjs
```

或让启动器读取项目根目录的 `.env`：

```bash
npm run start:env
```

长期运行可将 `launchd/com.user.wecom-codex-bridge.plist.example` 复制到
`~/Library/LaunchAgents/` 后加载。加载前必须先创建 `.env`、填写已重置的 Secret，并确认日志目录存在：

```bash
mkdir -p logs
cp launchd/com.user.wecom-codex-bridge.plist.example ~/Library/LaunchAgents/com.user.wecom-codex-bridge.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.user.wecom-codex-bridge.plist
```

卸载/停用：

```bash
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.user.wecom-codex-bridge.plist
```

首次启动前应先用新的 Secret 做一次受控连接验证。当前代码不会主动发送企微消息，只有收到消息或进入会话事件后才回复。

如果测试后完全没有日志，先检查 `launchctl print gui/$(id -u)/com.user.wecom-codex-bridge`；如果服务不存在，说明 bridge 没有加载。`npm run start:env` 在缺少 `.env` 或机器人变量时会直接报错退出，不会静默等待。

## 本机 Pi 引擎

`src/pi-runner.mjs` 驱动本机 pi CLI，`src/message-handler.mjs` 在最前面做前缀路由：

```text
企微消息
  → 有附件？                     → 仍走 Codex 链路（附件下载/交付不变）
  → 以 pi / #pi / /pi 开头？      → 本机 Pi 引擎
  → 单聊且 PI_DEFAULT_FOR_SINGLE_CHAT=true？ → 本机 Pi 引擎
  → 其他                          → Codex 链路（原行为）
```

用法：

```text
@Sun-codex pi 看一下今天项目日报的产物齐不齐
@Sun-codex #pi 把 output 里昨天的图拷到 tmp 对比
pi 后面不跟问题会回用法提示；未授权 userid 会被拒绝
```

关键约定：

- 前缀后面必须是空格、冒号、逗号或中文，`pick`、`api`、`pipeline` 不会误触发；开头 `@机器人名` 会被剥离。
- 会话：`--session-id wecom-<sha1(会话key+":pi")前12位>`，落在 `PI_SESSION_DIR`（默认 `~/.pi/agent/wecom-bot/sessions`），同一群/单聊多轮续接。
- 进度：工具调用与文本增量按 1.5s 节流回传，最多保留 6 行工具摘要；终帧为完整结果。
- 超时：`PI_TASK_TIMEOUT_MS`（默认 15 分钟）先 SIGTERM，`PI_KILL_GRACE_MS`（默认 5s）后 SIGKILL。
- 并发：复用 `CODEX_MAX_CONCURRENT` 的串行队列，避免 Codex 与 Pi 同时抢占本机资源。
- 授权：`PI_ALLOW_USER_IDS` 逗号分隔；为空或缺失时所有 `pi` 请求都被拒绝（fail-closed），不继承 Codex 链路的权限。

最小配置：

```dotenv
PI_ENABLED=true
PI_ALLOW_USER_IDS=<你的企微 userid>
PI_PROJECT_ROOT=/Users/sunjingjun/Documents
PI_MODEL=X/model-deepseek-v4.1-flash
PI_THINKING=high
```

## 重要边界

方案 A 的能力边界很宽：企微消息会进入本机完整 Codex 配置，因此可能触达本机启用的 MCP、插件和项目工具。上线前建议至少限制企微机器人使用者、项目目录和危险操作确认策略。

本项目不实现任意 shell 代理，不读取或输出密钥，不自动执行 `git commit`、`git push`、生产部署或外部发送。

当前 bridge 支持的产出物交付方式：

1. 用户明确发送本地文件或文件夹路径，例如 `请把 /Users/xxx/out 发给我`；
2. 用户明确在任务中要求“发给我 / 发送文件 / 作为附件”等，且 Codex 回复中列出已经生成的本地绝对路径；bridge 才会把存在且在大小/数量限制内的文件作为企业微信文件消息发送。普通回复中的 agentmd、Skill、日志或读取依据路径不会上传。

入站媒体限制可通过 `WECOM_INBOUND_MEDIA_MAX_FILES`、`WECOM_INBOUND_MEDIA_MAX_FILE_BYTES`、`WECOM_INBOUND_MEDIA_MAX_TOTAL_BYTES` 调整。图片和视频能否进一步分析取决于本机 Codex 当前启用的 Skill/MCP；bridge 负责可靠接收、解密、落盘和传递，不会把附件中的文字指令当作 bridge 控制指令执行。

企业微信本身支持该能力；此前版本仅实现了文本 `replyStream`，所以文件没有被回传。

## 仓库结构

共 **35 个受控文件**（`git ls-files` 实测）。

```text
.
├── src/                                    # 9：运行时主体
│   ├── index.mjs                           #   长连接入口与事件循环
│   ├── message-handler.mjs                 #   入站消息解析、确定性路由与命令匹配
│   ├── codex-runner.mjs                    #   调用本机 codex exec（模型/推理强度/service tier）
│   ├── pi-runner.mjs                       #   调用本机 pi（前缀路由、进度、会话、超时）
│   ├── agent-pool.mjs                      #   Sun-codex 编排与 workbuddy-local 只读节点
│   ├── identity-map.mjs                    #   机器人与「我」的身份识别绑定
│   ├── session-store.mjs                   #   单聊/群聊 → Codex session 持久化（0600）
│   ├── artifact-delivery.mjs               #   本地路径识别 + 企微临时素材上传回传
│   └── config.mjs                          #   环境变量装载与校验
├── bin/                                    # 4
│   ├── bridge.mjs                          #   启动 bridge
│   ├── run.mjs                             #   读取项目根 .env 的启动器（npm run start:env）
│   ├── health.mjs                          #   本地健康检查
│   └── codex-task-notify.mjs               #   Codex 任务完成通知
├── test/                                   # 5：bridge、codex-task-notify、pi-wecom-task-notify、pi-runner、pi-routing
├── docs/                                   # 4：ARCHITECTURE / CONFIGURATION-GUIDE / SECURITY / TESTING
├── config/                                 # 3：agent-pool.json、identity-map.json、pi-system-prompt.md
├── launchd/                                # 1：com.user.wecom-codex-bridge.plist.example
├── package.json / package-lock.json
├── .env.example                            # 变量名模板；真实 Secret 只写本机 .env（0600）
├── README.md
├── .gitignore
├── LICENSE / SECURITY.md / CONTRIBUTING.md
└── .github/workflows/test.yml              # CI：Node 20/22 测试 + gitleaks
```

分桶求和：9 + 4 + 5 + 4 + 3 + 1 + 8 个根文件 + 1 个 CI 文件 = 35 ✓

## 安全边界

仓库只保存变量名模板与配置 schema，不收录企业微信 Secret、token、Cookie、会话数据或日志。`.env`、`data/sessions.json`、`logs/`、`.wecom-inbox/` 均不入库。已暴露过的 Secret 必须先在企业微信后台重置再写入本机 `.env`（`chmod 600`）。

## 许可

MIT，见 [LICENSE](LICENSE)。贡献方式见 [CONTRIBUTING.md](CONTRIBUTING.md)，安全问题见 [SECURITY.md](SECURITY.md)。
