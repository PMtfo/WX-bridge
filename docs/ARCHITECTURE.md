# wecom-codex-bridge 架构与路由

## 主链路

```text
企业微信智能机器人 WebSocket
  → @wecom/aibot-node-sdk
  → 入站消息解析（文字 / 链接 / 图片 / 文件 / 视频 / mixed）
  → 本地媒体解密落盘（仅当前任务附件）
  → 本机 pi 路由（前缀 pi / #pi / /pi，或私信/群聊默认开关，或 chatid 白名单）
  → 身份识别（identity-map.json）
  → Agent 池路由（agent-pool.json）
  → 本机 pi（prefix 命中）或本机 codex exec
  → 流式回复当前企微会话
```

## 双引擎路由

| 条件 | 引擎 | 会话 key | 说明 |
| --- | --- | --- | --- |
| 去掉 @ 后以 `codex` / `#codex` / `/codex` 开头 | Codex | `chat` | 逃生前门，优先级最高，前缀会被剥掉；把 `CODEX_TRIGGER_PREFIXES` 置空即禁用 |
| 去掉 @ 后以 `pi` / `#pi` / `/pi` 开头 | Pi | `chat:pi` | 前缀后需是空格/冒号/逗号/中文 |
| 单聊且 `PI_DEFAULT_FOR_SINGLE_CHAT=true` | Pi | `chat:pi` | 默认关闭；私信建联 pi 时打开 |
| 群聊且 `PI_DEFAULT_FOR_GROUP=true` | Pi | `chat:pi` | 默认关闭；群里 @机器人 建联 pi 时打开 |
| 会话 chatid 在 `PI_DEFAULT_CHAT_IDS` | Pi | `chat:pi` | 默认关闭；只想放开某个群时用它 |
| 带附件（图片/文件/视频/mixed） | Pi | `chat:pi` | 先落盘到 `.wecom-inbox/`，本地路径写进 prompt |
| 其他 | Codex | `chat` | 仅当前缀被置空时的兜底 |

Pi 引擎排他规则：

- `PI_ALLOW_USER_IDS` 为空或缺失即全部拒绝（fail-closed），不继承 Codex 链路权限；
- 同一进程内与 Codex 共用串行队列（`CODEX_MAX_CONCURRENT`），不会并发抢本机资源；
- 会话 id 由 `sha1(会话 key + ":pi")` 稳定生成，进程重启后仍能续接；
- 进度帧按 1.5s 节流，终帧为完整结果。

默认编排者是 `Sun-codex`。用户显式提及 `Sun-workbd`、`workbuddy` 或 `WorkBuddy` 时，bridge 会在 Codex 上下文中标记目标为 `workbuddy-local`；当前该 MCP 是只读桥，bridge 不会伪造“已向 WorkBuddy 发出写任务”。

企微 `replyStream` 只发送 Markdown 流式正文，不携带结构化 mention 字段。`mentioned_list` 是群机器人文本消息的成员提醒能力，不能把智能机器人名称变成可唤醒的机器人目标。因此 `@名称` 只是普通文本，不得作为真实 mention 的实现；同群或历史会话也不能建立机器人间调用。对于 `recognized_unbound` 身份，输入侧跨机器人联系请求和输出侧裸 `@别名` 都必须 fail-closed。跨机器人协作必须绑定目标机器人背后的独立 API/MCP/OpenClaw 入口，由 bridge 直接调用。

## 消息类型

| 类型 | bridge 行为 |
| --- | --- |
| text | 原文交给 Codex |
| link | 提取标题、描述、URL |
| image | 使用 `downloadFile(url, aeskey)` 解密并落盘 |
| file | 使用 `downloadFile(url, aeskey)` 解密并落盘 |
| video | 使用 `downloadFile(url, aeskey)` 解密并落盘 |
| mixed | 保留文字并下载其中图片 |

## 会话与文件

- 每个单聊 `userid`、群聊 `chatid` 对应独立 Codex session。
- session 落盘在 `data/sessions.json`，运行时被 `.gitignore` 排除。
- 入站附件落盘在 `CODEX_PROJECT_ROOT/.wecom-inbox/<msgid>/`，运行时目录不入 Git。
- 只有用户明确要求“发给我 / 发送文件 / 作为附件”时，Codex 回复中的本地路径才会被上传。
