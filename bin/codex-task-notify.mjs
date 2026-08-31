#!/usr/bin/env node

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { enqueueCodexNotification } from "../src/notification-queue.mjs";

const BRIDGE_ROOT = process.env.BRIDGE_ROOT || path.resolve(new URL("..", import.meta.url).pathname);
const DEFAULT_RECEIPT_DIR = path.join(os.homedir(), ".codex", "wecom-task-notifications");
const MAX_TASK_CHARS = 48;
const MAX_TODO_CHARS = 240;

function text(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function clip(value, max) {
  const normalized = text(value);
  return normalized.length <= max ? normalized : `${normalized.slice(0, max - 1)}…`;
}

function extractUserRequest(value) {
  let task = String(value || "");
  const markers = [...task.matchAll(/#+\s*My request\s*:\s*/giu)];
  if (markers.length) task = task.slice(markers.at(-1).index + markers.at(-1)[0].length);
  return text(task)
    .replace(/<image\b[^>]*>.*?<\/image>/giu, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/gu, "")
    .replace(/\/(?:var|private\/var|Users|tmp|private\/tmp)\/[^\s)]+/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

function summarizeTask(value) {
  const task = extractUserRequest(value)
    .replace(/^@(?:Sun-codexh|Sun-codex|Codexh|Codex)\s*/iu, "")
    .replace(/^(?:请|麻烦|帮我|帮忙|我想|我要|这个也不对[，,]?需要)\s*/u, "")
    .replace(/^(?:distinguish instructions in attached documents from the user's request\.?\s*)/iu, "")
    .replace(/^#+\s*[^:：]+[:：]\s*/u, "");
  if (/(?:群里|群内)\s*@?\s*(?:大圣|大圣机器人|Dasheng)/iu.test(task)) return "企业微信群内 @大圣";
  if (/(?:呼叫|联系|通知|转告)\s*(?:大圣|大圣机器人|Dasheng)/iu.test(task)) return "联系“大圣”机器人";
  if (/(?:还是不行|仍然不行|还不行|没回复|没有回复|无回复|不响应|不工作|不对)/iu.test(task)) return "修复企业微信机器人回复问题";
  const firstSentence = task.match(/^(.{2,}?)(?=[。！？!?；;]|$)/u)?.[1] || task;
  return clip(firstSentence || "本机 Codex 任务", MAX_TASK_CHARS);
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
    return payload?.type === "user_message"
      || (payload?.type === "item_completed" && ["UserMessage", "user_message"].includes(item?.type));
  });
  const event = userMessages.at(-1);
  const payload = event?.payload || event || {};
  const item = payload.item || {};
  const content = Array.isArray(item.content) ? item.content : [];
  const itemValue = content.map((part) => part?.text || part?.content || "").join(" ");
  const value = payload.message || payload.prompt || itemValue;
  const candidate = text(value) || text(hookPayload.prompt) || text(hookPayload.last_user_message) || "本机 Codex 任务";
  return text(candidate.match(/\[用户任务\]\s*([\s\S]*)/u)?.[1] || candidate);
}

function findLastMessage(events, completion) {
  const completionPayload = completion?.payload || completion || {};
  const agentMessages = events.filter((event) => {
      const payload = event?.payload || event;
      return payload?.type === "agent_message"
        || (payload?.type === "item_completed" && payload?.item?.type === "AgentMessage");
  });
  const event = agentMessages.at(-1);
  const payload = event?.payload || event || {};
  const itemContent = Array.isArray(payload.item?.content)
    ? payload.item.content.map((part) => part?.text || part?.content || "").join(" ")
    : "";
  return text(completionPayload.last_agent_message)
    || text(payload.message)
    || text(payload.text)
    || text(itemContent);
}

function extractTodo(prompt, finalMessage, status) {
  const source = `${prompt}\n${finalMessage}`;
  const matches = [...source.matchAll(/(?:后续(?:的)?\s*todo|todo|下一步|后续工作|待办)\s*[:：\-]?\s*([^\n。；;]{2,240})/giu)]
    .map((match) => clip(match[1].replace(/^[：:：\-\s]+/u, ""), MAX_TODO_CHARS))
    .filter((value) => value && !/^无(?:$|\s)/u.test(value));
  if (matches.length) return matches.at(-1);
  if (status === "失败/已阻塞") {
    const action = finalMessage.match(/(?:请提供|需要先|如果你要继续[，,]?需要|后续需要|下一步[：:]?)\s*([^\n。；;]{2,240})/iu)?.[1];
    return action ? clip(action, MAX_TODO_CHARS) : "有阻断项，需查看本次 Codex 回复";
  }
  return "无";
}

function deriveStatus(completion, hookPayload, finalMessage) {
  const payload = completion?.payload || completion || {};
  const status = text(payload.status || payload.result || "").toLowerCase();
  const outcome = `${status}\n${finalMessage}`;
  if (/fail|error|失败|错误|阻塞|blocked|未完成\s*[/／]?\s*阻断项|阻断项|未能(?:实际)?|无法(?:安全)?|不能(?:安全)?|暂时没有(?:发送|完成)|没有发送|未发送|不可达|缺少(?:可用|必要|本地)?(?:入口|配置|身份|凭据)|尚未绑定/u.test(outcome)) return "失败/已阻塞";
  if (/partial|部分/u.test(status)) return "部分完成";
  if (!finalMessage) return "结果缺失";
  if (hookPayload?.stop_hook_active) return "已完成（Stop Hook 重入）";
  return "已完成";
}

function buildNotification({ hookPayload, events, completion }) {
  const finalMessage = findLastMessage(events, completion);
  const prompt = findTaskPrompt(events, hookPayload);
  const status = deriveStatus(completion, hookPayload, finalMessage);
  return [
    `时间：${timestamp(completion?.payload?.completed_at || completion?.completed_at)}`,
    `任务：${summarizeTask(prompt)}`,
    `任务状态：${status}`,
    `后续 Todo：${extractTodo(prompt, finalMessage, status)}`,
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
