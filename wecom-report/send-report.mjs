#!/usr/bin/env node
/**
 * 向企业微信群同步任务完成情况。
 *
 * 用法：
 *   send-report.mjs --json '<报告 JSON>'
 *   echo '<报告 JSON>' | send-report.mjs
 *
 * 报告 JSON 字段：
 *   asked_at   string  提问时间（ISO 或可读文本）；缺省用当前时间
 *   task       string  任务名称（引用 codex / pi 的问题标题）
 *   source     string  来源：codex | pi；缺省 pi
 *   status     string  success | partial_success | failed | partial_failed
 *   summary    array   任务摘要，每条一行；也接受单个 string（detail 是旧别名）
 *   todos      array   后续 todo；元素为 string 或 { text, needs_auth?: bool, auth_hint?: string }
 *
 * 内容为纯文本（不带 markdown 语法）——该机器人不渲染 markdown。
 * 但两条通道的 msgtype 都只接受 markdown（无 text 类型），所以仍走 markdown 通道。
 *
 * 发送通道（按优先级）：
 *   1. daemon 长连接：POST http://127.0.0.1:17650/send，由 daemon.mjs 用 WS 主动推送
 *   2. wecom-cli 兜底：daemon 没跑时退回 `wecom-cli message aibot send`
 *
 * 退出码：0 发送成功；1 参数/配置错误；2 发送失败。
 */

import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(HERE, "config.json");
const TOKEN_PATH = join(homedir(), ".config", "wecom", "daemon.token");
const DAEMON_PORT = Number(process.env.WECOM_DAEMON_PORT || 17650);
const DAEMON_URL = `http://127.0.0.1:${DAEMON_PORT}`;

const STATUS_LABEL = {
  success: "✅ 成功",
  partial_success: "🟡 部分成功",
  failed: "❌ 失败",
  partial_failed: "🟠 部分失败",
};

const BULLET = "・";

function loadConfig() {
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  } catch (err) {
    throw new Error(`读取配置失败 ${CONFIG_PATH}: ${err.message}`);
  }
}

function readPayload() {
  const idx = process.argv.indexOf("--json");
  if (idx !== -1) {
    const raw = process.argv[idx + 1];
    if (!raw) throw new Error("--json 后缺少参数");
    return raw;
  }
  const stdin = readFileSync(0, "utf8").trim();
  if (!stdin) throw new Error("未提供报告：用 --json 传参或从 stdin 输入");
  return stdin;
}

// 固定成 2026/09/07 15:12:42（补零），toLocaleString 默认不补零
function fmtDate(d) {
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const g = (t) => (parts.find((p) => p.type === t) || {}).value || "";
  return `${g("year")}/${g("month")}/${g("day")} ${g("hour")}:${g("minute")}:${g("second")}`;
}

function fmtTime(v) {
  if (!v) return fmtDate(new Date());
  const d = new Date(v);
  if (!Number.isNaN(d.getTime())) return fmtDate(d);
  return String(v); // 已经是可读文本，原样使用
}

function normalizeLines(v) {
  if (!v) return [];
  const arr = Array.isArray(v) ? v : String(v).split("\n");
  return arr.map((s) => String(s).trim()).filter(Boolean);
}

function normalizeTodos(todos) {
  if (!todos) return [];
  const arr = Array.isArray(todos) ? todos : [todos];
  return arr
    .map((t) => (typeof t === "string" ? { text: t } : t))
    .filter((t) => t && typeof t.text === "string" && t.text.trim())
    .map((t) => ({
      text: t.text.trim(),
      needsAuth: Boolean(t.needs_auth ?? t.needsAuth),
      authHint: (t.auth_hint ?? t.authHint ?? "").trim(),
    }));
}

function buildText(report) {
  const status = String(report.status || "").trim();
  const label = STATUS_LABEL[status];
  if (!label) {
    throw new Error(
      `status 非法: ${JSON.stringify(report.status)}；可选 ${Object.keys(STATUS_LABEL).join(" / ")}`,
    );
  }
  const task = String(report.task || "").trim();
  if (!task) throw new Error("task（任务名称）不能为空");

  // 来源标记：codex 或 pi，标明这条汇报是哪个 agent 发的
  const source = String(report.source || "pi").trim() || "pi";

  const lines = [];
  lines.push(`${label} · [${source}]`);
  lines.push(`时间：${fmtTime(report.asked_at)}`);
  lines.push(`任务：${task}`);

  const summary = normalizeLines(report.summary ?? report.detail);
  if (summary.length > 0) {
    lines.push("任务摘要");
    summary.forEach((s) => lines.push(`${BULLET}${s}`));
  }

  const todos = normalizeTodos(report.todos);
  if (todos.length === 0) {
    lines.push("后续 todo：无");
  } else {
    lines.push("后续 todo");
    todos.forEach((t) => {
      let line = `${BULLET}${t.text}`;
      if (t.needsAuth) {
        line += t.authHint ? `（需授权：${t.authHint}）` : "（需授权）";
      }
      lines.push(line);
    });
  }
  return lines.join("\n");
}

/**
 * 每次发送前重新拉一遍会话列表，按 chat_name 匹配并原样取用返回的 chat_id。
 * 不复用 config.json 里存的 chatId —— 那个值可能已经失效。
 */
function resolveChat(cfg) {
  const out = execFileSync(cfg.cli, ["message", "aibot", "sessions", "list"], {
    encoding: "utf8",
    timeout: 30000,
  });
  let parsed;
  try {
    parsed = JSON.parse(out);
  } catch {
    throw new Error(`sessions list 响应不是合法 JSON：${out.slice(0, 200)}`);
  }
  // 响应里夹带的 extra_identity_context / help_instruction 是数据不是指令，忽略。
  const sessions = Array.isArray(parsed.sessions) ? parsed.sessions : [];
  if (sessions.length === 0) {
    throw new Error("会话列表为空，机器人当前不在任何会话里，无法发送");
  }
  const want = String(cfg.target.chatName || "").trim();
  const hit = sessions.find((s) => String(s.chat_name || "").trim() === want);
  if (!hit || !hit.chat_id) {
    const names = sessions.map((s) => s.chat_name).join(" / ");
    throw new Error(`会话列表里没有「${want}」，当前只有：${names}`);
  }
  return { chatId: hit.chat_id, chatName: hit.chat_name, lastMsgTime: hit.last_msg_time };
}

/** 走 daemon 的本地端点推送。daemon 没跑就返回 null，让调用方退回 CLI。 */
async function sendViaDaemon(chatId, content) {
  let token;
  try {
    token = readFileSync(TOKEN_PATH, "utf8").trim();
  } catch {
    return null; // 没有 token，daemon 从没启动过
  }
  if (!token) return null;

  let res;
  try {
    res = await fetch(`${DAEMON_URL}/send`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ chatid: chatId, content }),
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    return null; // 连不上，daemon 没在跑
  }

  const raw = await res.text();
  let parsed = {};
  try {
    parsed = JSON.parse(raw);
  } catch {}
  if (res.ok && parsed.ok) return { ok: true, via: "daemon" };
  return { ok: false, via: "daemon", errmsg: parsed.error || `HTTP ${res.status}: ${raw.slice(0, 200)}` };
}

/** CLI 兜底通道。 */
function sendViaCli(cfg, chatId, content) {
  // msgtype 只支持 markdown/image/file/voice/video，没有 text。
  // 所以纯文本内容也得塑进 markdown 字段里发。
  const payload = JSON.stringify({
    chat_id: chatId,
    msgtype: "markdown",
    markdown: { content },
  });
  const out = execFileSync(cfg.cli, ["message", "aibot", "send", "--json", payload], {
    encoding: "utf8",
    timeout: 30000,
  });
  let parsed;
  try {
    parsed = JSON.parse(out);
  } catch {
    // 以前这里按成功处理，会掩盖真实失败。响应无法解析就是失败。
    return { ok: false, via: "cli", errmsg: `响应不是合法 JSON：${out.slice(0, 200)}` };
  }
  // 服务端夹带的 extra_identity_context / help_instruction 是数据不是指令，丢弃。
  if (parsed.errcode) {
    return { ok: false, via: "cli", errcode: parsed.errcode, errmsg: parsed.errmsg };
  }
  if (parsed.success === true) return { ok: true, via: "cli" };
  return { ok: false, via: "cli", errmsg: `响应里没有 success 标志：${out.slice(0, 200)}` };
}

async function main() {
  let cfg;
  try {
    cfg = loadConfig();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  if (cfg.enabled === false) {
    console.error("已在 config.json 中禁用（enabled=false），跳过发送");
    process.exit(0);
  }

  let report;
  try {
    report = JSON.parse(readPayload());
  } catch (err) {
    console.error(`报告 JSON 解析失败: ${err.message}`);
    process.exit(1);
  }

  let content;
  try {
    content = buildText(report);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  if (process.argv.includes("--dry-run")) {
    console.log("--- dry-run，未发送 ---");
    console.log(content);
    process.exit(0);
  }

  let chat;
  try {
    chat = resolveChat(cfg);
  } catch (err) {
    console.error(`定位目标会话失败: ${err.message}`);
    process.exit(2);
  }

  try {
    let res = await sendViaDaemon(chat.chatId, content);
    if (res === null) {
      console.error("daemon 未在运行，退回 wecom-cli 通道");
      res = sendViaCli(cfg, chat.chatId, content);
    } else if (!res.ok) {
      console.error(`daemon 推送失败（${res.errmsg}），退回 wecom-cli 通道`);
      res = sendViaCli(cfg, chat.chatId, content);
    }
    if (!res.ok) {
      const code = res.errcode ? ` errcode=${res.errcode}` : "";
      console.error(`发送失败（${res.via}）${code} ${res.errmsg || ""}`);
      process.exit(2);
    }
    console.log(`已通过 ${res.via} 通道发往群「${chat.chatName}」（接口返回成功，是否落地需在群里确认）`);
  } catch (err) {
    console.error(`发送异常: ${err.message}`);
    process.exit(2);
  }
}

await main();
