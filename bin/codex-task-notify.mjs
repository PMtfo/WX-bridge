#!/usr/bin/env node

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const DEFAULT_RECEIPT_DIR = path.join(os.homedir(), ".codex", "wecom-task-notifications");
const MAX_TASK_CHARS = 160;
const MAX_TODO_CHARS = 240;

function text(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function clip(value, max) {
  const normalized = text(value);
  return normalized.length <= max ? normalized : `${normalized.slice(0, max - 1)}…`;
}

function timestamp(value) {
  const numeric = typeof value === "number" || /^\d+(?:\.\d+)?$/u.test(String(value || ""));
  const date = value ? new Date(numeric ? Number(value) * 1000 : value) : new Date();
  if (Number.isNaN(date.getTime())) return timestamp();
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: process.env.WECOM_NOTIFY_TIMEZONE || "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date).reduce((result, part) => {
    result[part.type] = part.value;
    return result;
  }, {});
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

function parseJsonLines(source) {
  return String(source || "").split(/\r?\n/).map((line) => {
    try { return JSON.parse(line); } catch { return undefined; }
  }).filter(Boolean);
}

function findCompletion(events, sessionId) {
  return [...events].reverse().find((event) => {
    const payload = event?.payload || event;
    return payload?.type === "task_complete"
      && (!sessionId || !payload.thread_id && !payload.session_id
        || payload.thread_id === sessionId || payload.session_id === sessionId);
  });
}

function completionFromStopPayload(payload) {
  const lastMessage = text(payload.last_assistant_message);
  if (!lastMessage) return undefined;
  return {
    payload: {
      type: "task_complete",
      thread_id: text(payload.session_id),
      turn_id: text(payload.turn_id) || text(payload.last_assistant_message).slice(0, 64),
      last_agent_message: lastMessage,
      completed_at: payload.completed_at || new Date().toISOString(),
    },
  };
}

function findTaskPrompt(events, hookPayload) {
  const userMessages = events.filter((event) => {
    const payload = event?.payload || event;
    const item = payload?.item || {};
    return payload?.type === "item_completed"
      && ["UserMessage", "user_message"].includes(item?.type);
  });
  const item = userMessages.at(-1)?.payload?.item || {};
  const content = Array.isArray(item.content) ? item.content : [];
  const value = content.map((part) => part?.text || part?.content || "").join(" ");
  const candidate = text(value) || text(hookPayload.prompt) || "本机 Codex 任务";
  const taskSection = candidate.match(/\[用户任务\]\s*([\s\S]*)/u)?.[1];
  return text(taskSection || candidate);
}

function findLastMessage(events, completion) {
  const completionPayload = completion?.payload || completion || {};
  return text(completionPayload.last_agent_message)
    || text(events.filter((event) => {
      const payload = event?.payload || event;
      return payload?.type === "item_completed" && payload?.item?.type === "AgentMessage";
    }).at(-1)?.payload?.item?.content?.map((part) => part?.text || "").join(" "));
}

function extractTodo(prompt, finalMessage) {
  const source = `${prompt}\n${finalMessage}`;
  const matches = [...source.matchAll(/(?:后续(?:的)?\s*todo|todo|下一步|后续工作|待办)\s*[:：\-]?\s*([^\n。；;]{2,240})/giu)]
    .map((match) => clip(match[1], MAX_TODO_CHARS))
    .filter((value) => value && !/^无(?:$|\s)/u.test(value));
  return matches.at(-1) || "无";
}

function deriveStatus(completion, hookPayload, finalMessage) {
  if (hookPayload?.stop_hook_active) return "已完成（Stop Hook 重入）";
  const payload = completion?.payload || completion || {};
  const status = text(payload.status || payload.result || "").toLowerCase();
  if (/fail|error|失败|错误|阻塞|blocked/u.test(status) || /失败|错误|阻塞|无法完成/u.test(finalMessage)) return "失败/已阻塞";
  if (/partial|部分/u.test(status)) return "部分完成";
  return "已完成";
}

function buildNotification({ hookPayload, events, completion }) {
  const finalMessage = findLastMessage(events, completion);
  const task = clip(findTaskPrompt(events, hookPayload), MAX_TASK_CHARS);
  const todo = extractTodo(findTaskPrompt(events, hookPayload), finalMessage);
  return [
    `时间：${timestamp(completion?.payload?.completed_at || completion?.completed_at)}`,
    `任务：${task}`,
    `任务状态：${deriveStatus(completion, hookPayload, finalMessage)}`,
    `后续 Todo：${todo}`,
  ].join("\n");
}

async function readJson(pathname) {
  return JSON.parse(await fs.readFile(pathname, "utf8"));
}

async function readHookInput() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { return {}; }
}

async function sendWeCom(content) {
  const target = process.env.WECOM_NOTIFY_TARGET || "me";
  const args = ["message", "aibot", "send", "--json"];
  const payload = { msg_type: "markdown", markdown: { content } };
  payload.chat_id = target === "me" ? await resolveAuthorizedChatId() : target;
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.WECOM_CLI_PATH || "wecom-cli", [...args, JSON.stringify(payload)], {
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(stdout.trim()) : reject(new Error(`wecom-cli 退出码 ${code}: ${text(stderr || stdout)}`)));
  });
}

async function resolveAuthorizedChatId() {
  const cli = process.env.WECOM_CLI_PATH || "wecom-cli";
  return new Promise((resolve, reject) => {
    const child = spawn(cli, ["message", "aibot", "sessions", "list"], { env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`无法读取企微授权身份：${text(stderr || stdout)}`));
      try {
        const body = JSON.parse(stdout);
        const matches = (body.sessions || []).filter((item) => item.chat_name === "孙京君");
        if (matches.length !== 1 || !matches[0].chat_id) return reject(new Error("企微当前没有唯一的授权真人会话"));
        // 只在本机进程内传递本次 sessions list 返回的 chat_id，不写入通知、日志或仓库。
        resolve(matches[0].chat_id);
      } catch (error) {
        reject(new Error(`企微会话列表不是有效 JSON：${error.message}`));
      }
    });
  });
}

async function processPayload(payload, { send = true } = {}) {
  const transcript = text(payload.transcript_path);
  if (!transcript) return { sent: false, skipped: "缺少 transcript_path" };
  const events = parseJsonLines(await fs.readFile(transcript, "utf8"));
  const completion = findCompletion(events, text(payload.session_id)) || completionFromStopPayload(payload);
  if (!completion) return { sent: false, skipped: "未找到 task_complete" };
  const completionPayload = completion.payload || completion;
  const key = `${text(payload.session_id) || text(completionPayload.thread_id) || "unknown"}:${text(completionPayload.turn_id) || text(completionPayload.completed_at)}`;
  const receiptDir = process.env.WECOM_NOTIFY_RECEIPT_DIR || DEFAULT_RECEIPT_DIR;
  const receiptPath = path.join(receiptDir, `${key.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
  try {
    await fs.access(receiptPath);
    return { sent: false, skipped: "已通知", receiptPath };
  } catch {}
  const content = buildNotification({ hookPayload: payload, events, completion });
  if (process.env.WECOM_NOTIFY_DRY_RUN === "1" || !send) return { sent: false, dryRun: true, content, receiptPath };
  await sendWeCom(content);
  await fs.mkdir(receiptDir, { recursive: true, mode: 0o700 });
  await fs.writeFile(receiptPath, JSON.stringify({ key, sentAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
  return { sent: true, content, receiptPath };
}

const args = new Set(process.argv.slice(2));
const payload = await readHookInput();
try {
  const result = await processPayload(payload, { send: !args.has("--dry-run") });
  if (process.env.WECOM_NOTIFY_VERBOSE === "1" || args.has("--dry-run")) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} catch (error) {
  // 通知失败不能覆盖 Codex 的真实任务结果；只写 stderr 并以 0 退出。
  process.stderr.write(`[wecom-codex-task-notify] ${error?.stack || error}\n`);
}
