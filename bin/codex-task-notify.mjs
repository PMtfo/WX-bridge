#!/usr/bin/env node

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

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
    /^#{1,6}\s*(?:My request|我的请求|用户请求)\s*[:：]?\s*/gimu,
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
  return String(value || hookPayload.prompt || "本机 Codex 任务").trim();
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
  const extract = (source) => [...String(source || "").matchAll(/(?:后续(?:的)?\s*todo|todo|下一步|后续工作|待办)\s*[:：\-]?\s*([^\n。；;]{2,240})/giu)]
    .map((match) => clip(String(match[1] || "").replace(/^[:：\-]\s*/u, ""), MAX_TODO_CHARS))
    .filter((value) => value && !/^无(?:$|\s)/u.test(value))
    .at(-1);
  let promptSource = lastMarkedSection(prompt);
  if (/^时间\s*[:：]/mu.test(promptSource) && /^任务状态\s*[:：]/mu.test(promptSource)) {
    promptSource = promptSource.split(/\r?\n/u)
      .filter((line) => !/^(?:时间|任务|任务状态|后续 Todo)\s*[:：]/iu.test(line.trim()))
      .join("\n");
  }
  return extract(finalMessage) || extract(promptSource) || "无";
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
  const task = summarizeTask(prompt, finalMessage);
  const todo = extractTodo(prompt, finalMessage);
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
