# 安全策略

## 报告漏洞

请通过 GitHub Security Advisories 私下报告：

https://github.com/PMtfo/wx-bridge/security/advisories/new

不要在公开 issue 中贴 Secret、Bot ID、企微 userid/chatid 或可直接复现的攻击细节。

## 运行边界

- 本项目把企业微信消息转给本机 Codex/Pi 执行，等价于一个远程命令执行入口。
- `PI_ALLOW_USER_IDS` 为空或缺失时，所有 pi 请求都会被拒绝（fail-closed）；不要为了省事关掉。
- `.env` 只存本机并保持 0600；不要提交 Secret、会话数据或日志。
- 更细的本机权限与凭证边界见 [docs/SECURITY.md](docs/SECURITY.md)。

## 支持版本

仅支持 `main` 最新版本；历史版本不单独回补安全修复。
