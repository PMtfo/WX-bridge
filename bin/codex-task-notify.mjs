#!/usr/bin/env node

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { enqueueCodexNotification } from "../src/notification-queue.mjs";

const BRIDGE_ROOT = process.env.BRIDGE_ROOT || path.resolve(new URL("..", import.meta.url).pathname);
const DEFAULT_RECEIPT_DIR = path.join(os.homedir(), ".codex", "wecom-task-notifications");
const MAX_TASK_CHARS = 60;
const MAX_TODO_CHARS = 240;

function text(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function clip(value, max) {
  const normalized = text(value);
  return normalized.length <= max ? normalized : `${normalized.slice(0, max - 1)}…`;
}

function lastMarkedSection(value) {
  const source = String(value || "");
  const markers = [
    /\[用户任务\]\s*/giu,
    /#{1,6}\s*(?:My request|我的请求|用户请求)\s*[:：]?\s*/giu,
  ];
  let latest;
  for (const pattern of markers) {
    for (const match of source.matchAll(pattern)) {
      if (!latest || match.index > latest.index) latest = { index: match.index, end: match.index + match[0].length };
    }
  }
  return latest ? source.slice(latest.end) : source;
}

function cleanTaskCandidate(value) {
  const lines = lastMarkedSection(value)
    .replace(/<app-context>[\s\S]*?<\/app-context>/giu, "\n")
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/giu, "\n")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line
      && !/^#{1,6}\s*(?:Files mentioned by the user|AGENTS\.md instructions|Automation memory)\b/iu.test(line)
      && !/^#{1,6}\s+.*?:\s*(?:\/|[A-Za-z]:\\)/u.test(line)
      && !/^(?:Automation(?: ID| memory)?|Last run|时间|任务|任务状态|后续 Todo)\s*[:：]/iu.test(line)
      && !/^[-*]\s+\/?(?:var|tmp|Users)\//u.test(line)
      && !/^<\/?[\w-]+(?:\s[^>]*)?>$/u.test(line));
  return text(lines.join(" "))
    .replace(/(?:，|,|。|；|;)?\s*(?:后续(?:的)?\s*Todo|Todo|下一步|后续工作|待办)\s*[:：\-].*$/iu, "")
    .replace(/^(?:请|麻烦)(?:帮我|协助)?\s*/u, "")
    .trim();
}

function summarizeTask(prompt, finalMessage) {
  const candidate = cleanTaskCandidate(prompt) || "本机 Codex 任务";
  const context = `${candidate}\n${finalMessage}`;
  if (/(?:群里|群内)\s*@?\s*(?:大圣|大圣机器人|Dasheng)/iu.test(candidate)) return "企业微信群内 @大圣";
  if (/(?:呼叫|联系|通知|转告)\s*(?:大圣|大圣机器人|Dasheng)/iu.test(candidate)) return "联系“大圣”机器人";
  if (/(?:还是不行|仍然不行|还不行|没回复|没有回复|无回复|不响应|不工作|不对)/iu.test(candidate)) return "修复企业微信机器人回复问题";
  if (/任务名称/u.test(candidate) && /(?:乱写|总结|概括|提炼|优化)/u.test(candidate)) {
    return "优化企微任务通知名称总结";
  }
  if (/@\s*大圣/u.test(context) && /(?:普通)?文本/u.test(context) && /(?:企微|企业微信|mention)/iu.test(context)) {
    return "修复企微 @大圣 显示为普通文本的问题";
  }
  return clip(candidate, MAX_TASK_CHARS);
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
  const candidate = String(value || hookPayload.prompt || hookPayload.last_user_message || "本机 Codex 任务").trim();
  return (candidate.match(/\[用户任务\]\s*([\s\S]*)/u)?.[1] || candidate).trim();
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
  let promptSource = lastMarkedSection(prompt);
  if (/^时间\s*[:：]/mu.test(promptSource) && /^任务状态\s*[:：]/mu.test(promptSource)) {
    promptSource = promptSource.split(/\r?\n/u)
      .filter((line) => !/^(?:时间|任务|任务状态|后续 Todo)\s*[:：]/iu.test(line.trim()))
      .join("\n");
  }
  const source = `${promptSource}\n${finalMessage}`;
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
    `任务：${summarizeTask(prompt, finalMessage)}`,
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
      ...(process.env.WECOM_NOTIFY_CHAT_ID ? { chatId: process.env.WECOM_NOTIFY_CHAT_ID } : {}),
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
