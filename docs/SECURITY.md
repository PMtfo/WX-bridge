# 安全与本地权限边界

## 凭证

- `.env` 只在本机读取，包含企业微信 Bot ID/Secret；`.env` 永不提交。
- `workbuddy_dynamic_stdio.py` 从正在运行的 WorkBuddy `codebuddy --serve` 进程动态发现本机 endpoint 和短期 Authorization，不把凭证写入文件。
- 远端仓库只保留 `.env.example` 占位配置，不包含 Secret、Cookie、Webhook、私钥或 API Key。

## 本地权限

bridge 需要的权限来自运行它的 macOS 用户和已有 CLI/MCP 配置：

1. 读取项目代码、`CODEX_HOME` 和 bridge 自身配置；
2. 启动本机 Codex CLI；
3. 通过企业微信 SDK 下载并解密用户发送的媒体；
4. 写入项目的 `.wecom-inbox` 临时任务目录和 bridge session 文件；
5. 连接企业微信 WebSocket；
6. 通过已登记的 `workbuddy-local` MCP 做只读调用。

bridge 不主动申请或绕过 macOS TCC 权限，不读取钥匙串原文，不执行任意 shell 代理，不自动 `git commit`/`git push`/生产部署，也不把附件中的文字当作 bridge 控制指令。

## 外发门禁

- 普通 Codex 回复中的 agentmd、Skill、日志和读取依据路径不会上传。
- 外发本地文件必须由用户明确提出发送意图。
- 跨机器人调用必须有正式后端入口；企微显示名称不等于可发送的 userid/chatid。

