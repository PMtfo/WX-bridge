#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const envFile = path.join(root, ".env");

function loadEnv(file) {
  if (!fs.existsSync(file)) return false;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)\s*$/);
    if (!match || match[1] in process.env) continue;
    let value = match[2].trim();
    if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    process.env[match[1]] = value;
  }
  return true;
}

if (!loadEnv(envFile)) {
  console.error(`未找到 ${envFile}`);
  console.error("请先复制 .env.example 为 .env，并在本机填写 WECOM_BOT_ID/WECOM_BOT_SECRET。");
  process.exit(2);
}
const missing = ["WECOM_BOT_ID", "WECOM_BOT_SECRET"].filter((name) => !process.env[name]?.trim());
if (missing.length) {
  console.error(`.env 缺少必填变量：${missing.join(", ")}`);
  console.error("启动器只读取本机 .env，不会重置或回显 Secret。");
  process.exit(2);
}
// 在当前进程内加载 bridge，避免 launchd 只监管外层 wrapper、无法正确处理
// WebSocket 重连和 SIGTERM，进而把正常退出误记为 EX_CONFIG。
await import("../src/index.mjs");
