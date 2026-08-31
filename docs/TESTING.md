# 测试覆盖

```bash
npm test
npm run health
node --check src/message-handler.mjs
```

当前回归覆盖：

- `text`、`link`、`mixed`、`image`、`file`、`video` 入站分发；
- `.txt`、`.json`、`.csv`、`.md`、`.png`、`.jpg`、`.mp4`、`.xlsx`、`.pdf` 等产出物扩展名的路径识别与大小/数量限制；
- 身份别名识别：我、Sun-codex、大圣、电商直播助手、电商一飞冲天、Sun-Wiki、Sun-workbd/workbuddy；
- Agent 池默认路由和 `workbuddy-local` 只读边界；
- 普通回复不会误发 agentmd/Skill 路径；
- session 原子落盘、配置默认值、官方 SDK 加载和 bridge health。

测试不使用真实企业微信凭证、不向外发送消息，并使用临时目录和 mock 下载结果。
