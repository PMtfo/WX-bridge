# 贡献指南

## 环境

- Node.js ≥ 20
- 企业微信智能机器人（仅联调时需要；单元测试不需要真实 Bot）

## 本地检查

```bash
npm ci
npm test
```

测试使用 `node --test`，不依赖真实企微连接。

## 提交约定

- 不要提交真实 Secret、Bot ID、企微 userid/chatid、会话日志或 `data/`。
- 变更涉及权限、外发或自动执行边界时，同步更新 `README.md` 与 `SECURITY.md`。
- 新增可选的本机集成时，默认关闭或提供独立环境变量，避免影响通用路径。
