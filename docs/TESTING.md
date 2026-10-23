# 测试覆盖

```bash
npm test
npm run health
node --check src/message-handler.mjs
node --check src/pi-runner.mjs
node --test test/pi-runner.test.mjs test/pi-routing.test.mjs
```

当前回归覆盖：

- `text`、`link`、`mixed`、`image`、`file`、`video` 入站分发；
- `.txt`、`.json`、`.csv`、`.md`、`.png`、`.jpg`、`.mp4`、`.xlsx`、`.pdf` 等产出物扩展名的路径识别与大小/数量限制；
- 身份别名识别：我、Sun-codex、大圣、电商直播助手、电商一飞冲天、Sun-Wiki、Sun-workbd/workbuddy；
- Agent 池默认路由和 `workbuddy-local` 只读边界；
- 普通回复不会误发 agentmd/Skill 路径；
- session 原子落盘、配置默认值、官方 SDK 加载和 bridge health；
- Pi 引擎：触发词边界、@提及剥离、fail-closed 授权、`--` 参数隔离、事件流解析、超时终止、dry-run、带附件不走 Pi。

测试不使用真实企业微信凭证、不向外发送消息，并使用临时目录和 mock 下载结果。
