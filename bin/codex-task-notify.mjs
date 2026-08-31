#!/usr/bin/env node

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { enqueueCodexNotification } from "../src/notification-queue.mjs";

const BRIDGE_ROOT = process.env.BRIDGE_ROOT || path.resolve(new URL("..", import.meta.url).pathname);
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
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(date).reduce((result, part) => { result[part.type] = part.value; return result; }, {});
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
      && (!sessionId || (!payload.thread_id && !payload.session_id)
        || payload.thread_id === sessionId || payload.session_id === sessionId);
  });
}

function completionFromStopPayload(payload) {
  const lastMessage = text(payload.last_assistant_message);
  if (!lastMessage) return undefined;
  return { payload: {
    type: "task_complete",
    thread_id: text(payload.session_id),
    turn_id: text(payload.turn_id) || lastMessage.slice(0, 64),
    last_agent_message: lastMessage,
    completed_at: payload.completed_at || new Date().toISOString(),
  } };
}

function findTaskPrompt(events, hookPayload) {
  const userMessages = events.filter((event) => {
    const payload = event?.payload || event;
    const item = payload?.item || {};
    return payload?.type === "item_completed" && ["UserMessage", "user_message"].includes(item?.type);
  });
  const item = userMessages.at(-1)?.payload?.item || {};
  const content = Array.isArray(item.content) ? item.content : [];
  const value = content.map((part) => part?.text || part?.content || "").join(" ");
  const candidate = text(value) || text(hookPayload.prompt) || "本机 Codex 任务";
  return text(candidate.match(/\[用户任务\]\s*([\s\S]*)/u)?.[1] || candidate);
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
    .map((match) => clip(match[1].replace(/^[：:：\-\s]+/u, ""), MAX_TODO_CHARS))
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
  const prompt = findTaskPrompt(events, hookPayload);
  return [
    `时间：${timestamp(completion?.payload?.completed_at || completion?.completed_at)}`,
    `任务：${clip(prompt, MAX_TASK_CHARS)}`,
    `任务状态：${deriveStatus(completion, hookPayload, finalMessage)}`,
    `后续 Todo：${extractTodo(prompt, finalMessage)}`,
  ].join("\n");
}

async function readHookInput() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { return {}; }
}

async function processPayload(payload, { send = true } = {}) {
  const transcript = text(payload.transcript_path);
  if (!transcript) return { sent: false, skipped: "缺少 transcript_path" };
  const events = parseJsonLines(await fs.readFile(transcript, "utf8"));
  const completion = findCompletion(events, text(payload.session_id)) || completionFromStopPayload(payload);
  if (!completion) return { sent: false, skipped: "未找到 task_complete" };
  const completionPayload = completion.payload || completion;
  const sessionId = text(payload.session_id) || text(completionPayload.thread_id) || "unknown";
  const turnId = text(payload.turn_id) || text(completionPayload.turn_id) || text(completionPayload.completed_at);
  const key = `${sessionId}:${turnId}`;
  const receiptDir = process.env.WECOM_NOTIFY_RECEIPT_DIR || DEFAULT_RECEIPT_DIR;
  const receiptPath = path.join(receiptDir, `${key.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
  try { await fs.access(receiptPath); return { sent: false, skipped: "已通知", receiptPath }; } catch {}
  const content = buildNotification({ hookPayload: payload, events, completion });
  if (process.env.WECOM_NOTIFY_DRY_RUN === "1" || !send) return { sent: false, dryRun: true, content, receiptPath };
  const queued = await enqueueCodexNotification({
    bridgeRoot: BRIDGE_ROOT,
    payload: {
      source: "codex-stop-hook",
      chatId: process.env.WECOM_NOTIFY_CHAT_ID || "sunjingjun",
      dedupKey: key,
      sessionId,
      turnId,
      content,
      createdAt: new Date().toISOString(),
    },
  });
  await fs.mkdir(receiptDir, { recursive: true, mode: 0o700 });
  await fs.writeFile(receiptPath, JSON.stringify({ key, queuedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
  return { sent: false, queued: queued.queued, content, receiptPath };
}

const args = new Set(process.argv.slice(2));
const payload = await readHookInput();
try {
  const result = await processPayload(payload, { send: !args.has("--dry-run") });
  if (process.env.WECOM_NOTIFY_VERBOSE === "1" || args.has("--dry-run")) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`[wecom-codex-task-notify] ${error?.stack || error}\n`);
}
