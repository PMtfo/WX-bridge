# wecom-codex-bridge 架构与路由

## 主链路

```text
企业微信智能机器人 WebSocket
  → @wecom/aibot-node-sdk
  → 入站消息解析（文字 / 链接 / 图片 / 文件 / 视频 / mixed）
  → 本地媒体解密落盘（仅当前任务附件）
  → 身份识别（identity-map.json）
  → Agent 池路由（agent-pool.json）
  → 本机 codex exec
  → 流式回复当前企微会话
```

默认编排者是 `Sun-codex`。用户显式提及 `Sun-workbd`、`workbuddy` 或 `WorkBuddy` 时，bridge 会在 Codex 上下文中标记目标为 `workbuddy-local`；当前该 MCP 是只读桥，bridge 不会伪造“已向 WorkBuddy 发出写任务”。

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

