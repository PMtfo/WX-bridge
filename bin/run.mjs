#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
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
  console.error("请先复制 .env.example 为 .env，并在本机填写重置后的 WECOM_BOT_ID/WECOM_BOT_SECRET。");
  process.exit(2);
}
const missing = ["WECOM_BOT_ID", "WECOM_BOT_SECRET"].filter((name) => !process.env[name]?.trim());
if (missing.length) {
  console.error(`.env 缺少必填变量：${missing.join(", ")}`);
  console.error("不要使用已经在对话中暴露的旧 Secret；请先在企业微信后台重置后再填写。");
  process.exit(2);
}
const child = spawn(process.execPath, [path.join(root, "bin", "bridge.mjs")], { cwd: root, env: process.env, stdio: "inherit" });
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
