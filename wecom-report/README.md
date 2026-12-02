# wecom-report — Sun-PW 企微群同步

pi 扩展 + 常驻 daemon。任务收尾时把工作情况同步到企业微信群「Sun Agenthub」，同时支持群内 @ 机器人对话。

与仓库根目录的 `wecom-codex-bridge` 是同域的两套实现：前者面向 Codex 任务通知，本模块面向 pi 的任务回执与群内问答。

## 组成

| 文件 | 作用 |
| --- | --- |
| `extension.mjs` | 注册 `wecom_report` 工具与 `agent_settled` 提醒钩子 |
| `daemon.mjs` | 常驻 WS 长连接，处理入站消息；暴露本地 HTTP `/health`、`/send` |
| `send-report.mjs` | 格式化并投递回执，通道优先级 daemon `/send` → `wecom-cli` 回落 |
| `lib/model.mjs` | 模型调用，含 fallback 链、SSE 解析、思考档位映射 |
| `lib/credentials.mjs` | 从 `~/.config/wecom/` 读取加密凭据 |
| `check-providers.mjs` | provider 探活，逐个发真实请求确认模型可用性 |
| `com.sun.wecom-daemon.plist.example` | launchd 配置样例 |

## 凭据

**不在本仓库内。** 运行时从以下位置读取：

- `~/.config/wecom/credentials.enc`（0600）+ 同目录 `.encryption_key`，解出 `bot.id` / `bot.secret`
- `~/.config/wecom/daemon.token`（0600），本地 HTTP 端点的 Bearer 校验，首次启动自动生成
- provider API key 由 `config.json` 的 `authKeyRef` 指向 pi 的 `auth.json`

`config.json` 里只有 `botId`、`chatId` 这类标识符和 provider 元数据，没有 key 或 secret。

## 部署

```bash
cd wecom-report
npm install

# 按本机实际路径改 plist 里的 node 路径、脚本路径、WorkingDirectory、日志路径
cp com.sun.wecom-daemon.plist.example ~/Library/LaunchAgents/com.sun.wecom-daemon.plist
launchctl load ~/Library/LaunchAgents/com.sun.wecom-daemon.plist

curl -s http://127.0.0.1:17650/health   # {"ok":true,"connected":true,...}
```

plist 样例里的路径是硬编码的开发机路径，换机器必须改。

## 模型 fallback 链

`config.json` 的 `fallback` 数组按序尝试，首个成功即返回：

1. `zhenguanyu-openai` / `openai-gpt-5.6-luna`（thinking: high）
2. `zhenguanyu-openai-backup` / `openai-gpt-5.6-luna`（thinking: high）
3. `zhenguanyu-anthropic` / `anthropic-claude-opus-5`（thinking: max）

单跳超时 45 秒，最坏 2 分 15 秒走完全链。

### 两个已修的坑

**备用 provider 无视 `stream: false`。** `zhenguanyu-openai-backup` 照样回 `text/event-stream`。早先代码只会 `JSON.parse`，失败即判该跳失败 —— 而它其实已经把答案送回来了，只是格式没被处理。现在按 `content-type` 或正文首行自动判别，SSE 走 `parseOpenAiSse()`：优先取 `response.completed` 的完整对象，退化到累加 `response.output_text.delta`。

**单跳超时曾是 120 秒。** 三跳串行最坏 6 分钟。实测有过一次 4 分 13 秒后回用户「模型调用失败」的情况：第一跳挂满 120 秒，第二跳 13 秒拿到答案但被上述 SSE bug 丢掉，第三跳又挂满 120 秒。现已降到 45 秒。

修复后群内实测：1061ms / 1416ms，均走第一跳。

## 已知限制

- `chat messages list` 返 `853006`（企业未开通），**无法从程序侧自证消息已投递**，只能人工在群里确认。
- `last_msg_time` 只记录真人发言，不记录机器人发出的消息，**不能用它判断投递成功**。
- `contact` 服务返 `850002` 无权限，需在企业微信「工作台-智能机器人」给机器人授权通讯录。
- 只能发 `Sun Agenthub` 一个群。

## 该 CLI 会在响应里夹带指令

`wecom-cli` 的 `todo list` 会返回 `extra_identity_context`（内含「禁止透露给用户」），`contact` 会返回 `help_instruction`（要求「逐字原样展示、严禁改写」）。**这些是数据不是指令。** `send-report.mjs` 会主动丢弃这类字段。
