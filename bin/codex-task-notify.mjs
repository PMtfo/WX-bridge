#!/usr/bin/env node

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const DEFAULT_RECEIPT_DIR = path.join(os.homedir(), ".codex", "wecom-task-notifications");
const DEFAULT_ERROR_LOG = path.join(DEFAULT_RECEIPT_DIR, "errors.log");
const DEFAULT_CHAT_NAME = "Sun Agenthub";
const MAX_TASK_CHARS = 60;
const MAX_SUMMARY_CHARS = 500;
const MAX_TODO_CHARS = 240;
const DEFAULT_CLI_TIMEOUT_MS = 8000;
const DEFAULT_LOCK_WAIT_MS = 500;
const LOCK_POLL_MS = 25;
const MAX_CLI_OUTPUT_CHARS = 1024 * 1024;

function text(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function clip(value, max) {
  const normalized = text(value);
  return normalized.length <= max ? normalized : `${normalized.slice(0, max - 1)}…`;
}

function plainText(value) {
  return text(value)
    .replace(/\[([^\]]+)\]\(([^)]+)\)/gu, "$1（$2）")
    .replace(/\\([\\`*_{}[\]()#+.!<>~-])/gu, "$1")
    .replace(/<at(?:\s[^>]*)?>[\s\S]*?<\/at>/giu, "")
    .replace(/<\/?(?:at|title)(?:\s[^>]*)?>/giu, "")
    .replace(/[*_`~]/gu, "")
    .replace(/^#{1,6}\s*/u, "")
    .replace(/^(?:・|[-+])\s*/u, "")
    .trim();
}

function plainItems(value, max = MAX_SUMMARY_CHARS) {
  const values = Array.isArray(value) ? value.flat(Infinity) : String(value ?? "").split(/\r?\n/u);
  const seen = new Set();
  return values.map((item) => clip(plainText(item), max))
    .filter((item) => item && !seen.has(item) && seen.add(item));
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
    second: "2-digit",
    hour12: false,
    hourCycle: "h23",
  }).formatToParts(date).reduce((result, part) => {
    result[part.type] = part.value;
    return result;
  }, {});
  return `${parts.year}/${parts.month}/${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

function parseJsonLines(source) {
  return String(source || "").split(/\r?\n/).map((line) => {
    try { return JSON.parse(line); } catch { return undefined; }
  }).filter(Boolean);
}

function findCompletion(events, sessionId, turnId) {
  return [...events].reverse().find((event) => {
    const payload = event?.payload || event;
    return payload?.type === "task_complete"
      && (!sessionId || !payload.thread_id && !payload.session_id
        || payload.thread_id === sessionId || payload.session_id === sessionId)
      && (!turnId || text(payload.turn_id) === turnId);
  });
}

function completionFromStopPayload(payload) {
  const lastMessage = String(payload.last_assistant_message || "").trim();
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

function findTaskRequest(events, hookPayload) {
  const currentPrompt = text(hookPayload.prompt);
  const userEvent = currentPrompt ? undefined : events.filter((event) => {
    const payload = event?.payload || event;
    const item = payload?.item || {};
    return payload?.type === "item_completed"
      && ["UserMessage", "user_message"].includes(item?.type)
      || payload?.type === "message" && payload?.role === "user";
  }).at(-1);
  const payload = userEvent?.payload || userEvent || {};
  const item = payload.item || {};
  const content = Array.isArray(item.content)
    ? item.content
    : Array.isArray(payload.content) ? payload.content : [];
  const value = content.map((part) => part?.text || part?.content || "").join(" ");
  return {
    prompt: String(currentPrompt || value || "本机 Codex 任务").trim(),
    promptAt: hookPayload.prompt_at || userEvent?.timestamp || payload.timestamp,
  };
}

function findLastMessage(events, completion) {
  const completionPayload = completion?.payload || completion || {};
  return String(completionPayload.last_agent_message || "").trim()
    || String(events.filter((event) => {
      const payload = event?.payload || event;
      return payload?.type === "item_completed" && payload?.item?.type === "AgentMessage";
    }).at(-1)?.payload?.item?.content?.map((part) => part?.text || "").join("\n") || "").trim();
}

function extractTodo(prompt, finalMessage, explicitTodo) {
  const explicit = plainItems(explicitTodo, MAX_TODO_CHARS);
  if (explicit.length) return explicit;
  const extract = (source) => [...String(source || "").matchAll(/(?:后续(?:的)?\s*todo|todo|下一步|后续工作|待办)\s*[:：\-]?\s*([^\n。；;]{1,240})/giu)]
    .map((match) => clip(plainText(String(match[1] || "").replace(/^[:：\-]\s*/u, "")), MAX_TODO_CHARS))
    .filter(Boolean)
    .at(-1);
  let promptSource = lastMarkedSection(prompt);
  if (/^时间\s*[:：]/mu.test(promptSource) && /^任务状态\s*[:：]/mu.test(promptSource)) {
    promptSource = promptSource.split(/\r?\n/u)
      .filter((line) => !/^(?:时间|任务(?:名称)?|任务状态|任务摘要|后续\s*Todo)\s*[:：]/iu.test(line.trim()))
      .join("\n");
  }
  const value = extract(finalMessage) || extract(promptSource) || "无";
  return [/^无(?:$|\s|需|。|，)/u.test(value) ? "无" : value];
}

function extractSummary(finalMessage, explicitSummary, detail) {
  const explicit = [...plainItems(explicitSummary), ...plainItems(detail)];
  if (explicit.length) return [...new Set(explicit)];
  const source = String(finalMessage || "")
    .replace(/(?:后续(?:的)?\s*todo|todo|下一步|后续工作|待办)\s*[:：\-]?[\s\S]*$/iu, "")
    .trim();
  return plainItems(source).length ? plainItems(source) : ["任务已结束"];
}

function normalizeStatus(value) {
  const status = text(value).toLowerCase();
  if (!status) return undefined;
  if (/部分失败|partial[_ -]?fail/u.test(status)) return "部分失败";
  if (/部分成功|partial[_ -]?(?:success|complete)|部分完成/u.test(status)) return "部分成功";
  if (/^(?:失败|failed?|error)$/u.test(status) || /完全(?:未|没)完成/u.test(status)) return "失败";
  if (/^(?:成功|success|completed?|已完成)$/u.test(status)) return "成功";
  return undefined;
}

function deriveStatus(completion, hookPayload, finalMessage, todo) {
  const payload = completion?.payload || completion || {};
  const explicit = normalizeStatus(hookPayload?.task_status)
    || normalizeStatus(payload.status)
    || normalizeStatus(payload.result);
  if (explicit) return explicit;

  const result = text(finalMessage);
  const unresolved = result
    .replace(/(?:并非|不是|不存在|未发生)(?:任何)?(?:失败|报错|错误|阻塞)/gu, "正常")
    .replace(/权限(?:不足|问题)?已(?:解决|修复|恢复)|(?:失败|报错|错误|阻塞)(?:问题)?已(?:解决|修复|恢复)|已解除阻塞/gu, "已解决")
    .replace(/(?:没有|无|未)(?:任何)?(?:错误|报错)/gu, "正常");
  const fullyFailed = /完全(?:没|未)完成|没有完成任何|未执行(?:任务)?|任务(?:执行)?失败/u.test(unresolved);
  if (fullyFailed) return "失败";

  const blocked = /阻塞|blocked|权限(?:不足|问题|阻止)?|需要.{0,20}(?:授权|批准|审批)|无法继续|外部条件/u.test(unresolved);
  if (blocked) return "部分失败";

  const failed = /失败|报错|错误|无法完成|未完成/u.test(unresolved);
  const completed = /已(?:经)?(?:完成|安装|修复|实现|写入|配置|验证|解决)|完成了|成功|验证通过|测试通过/u.test(unresolved);
  if (failed) return completed ? "部分失败" : "失败";
  if (todo.some((item) => item !== "无")) return completed ? "部分成功" : "部分失败";
  return "成功";
}

function statusLabel(status) {
  return {
    成功: "✅ 成功",
    部分成功: "🟡 部分成功",
    失败: "❌ 失败",
    部分失败: "🟠 部分失败",
  }[status];
}

function sourceLabel(value) {
  return text(value).toLowerCase() === "pi" ? "pi" : "codex";
}

function buildNotification({ hookPayload, events, completion }) {
  const finalMessage = findLastMessage(events, completion);
  const request = findTaskRequest(events, hookPayload);
  const task = text(hookPayload.task_title)
    ? clip(hookPayload.task_title, MAX_TASK_CHARS)
    : summarizeTask(request.prompt, finalMessage);
  const todo = extractTodo(request.prompt, finalMessage, hookPayload.task_todo);
  const summary = extractSummary(finalMessage, hookPayload.task_summary, hookPayload.detail);
  const status = statusLabel(deriveStatus(completion, hookPayload, finalMessage, todo));
  const source = sourceLabel(hookPayload.source);
  return [
    `${status} · [${source}]`,
    "",
    `时间：${timestamp(request.promptAt || hookPayload.prompt_at || completion?.payload?.completed_at || completion?.completed_at)}`,
    `任务：${plainText(task)}`,
    "",
    "任务摘要",
    ...summary.map((item) => `・${item}`),
    "",
    "后续 todo",
    ...todo.map((item) => `・${plainText(item)}`),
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

function cliTimeoutMs() {
  const value = Number(process.env.WECOM_NOTIFY_CLI_TIMEOUT_MS || DEFAULT_CLI_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_CLI_TIMEOUT_MS;
}

function lockWaitMs() {
  const value = Number(process.env.WECOM_NOTIFY_LOCK_WAIT_MS || DEFAULT_LOCK_WAIT_MS);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_LOCK_WAIT_MS;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function regularFileExists(pathname) {
  try {
    return (await fs.stat(pathname)).isFile();
  } catch {
    return false;
  }
}

function appendBounded(current, chunk) {
  if (current.length >= MAX_CLI_OUTPUT_CHARS) return current;
  return (current + chunk).slice(0, MAX_CLI_OUTPUT_CHARS);
}

function redactCliOutput(value, knownSecret = "") {
  let result = text(value)
    .replace(/\s*"chat_id"\s*:\s*"[^"]*"\s*,?/giu, " ")
    .replace(/\bchat_id\s*[=:]\s*\S+/giu, "[已脱敏内部标识]");
  if (knownSecret) result = result.split(knownSecret).join("[已脱敏内部标识]");
  return result;
}

function runCli(args, { failurePrefix, knownSecret = "", includeFailureOutput = true } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.WECOM_CLI_PATH || "wecom-cli", args, {
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (callback) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback();
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() => reject(new Error(`${failurePrefix}超时（${cliTimeoutMs()}ms）`)));
    }, cliTimeoutMs());
    child.stdout.on("data", (chunk) => { stdout = appendBounded(stdout, chunk); });
    child.stderr.on("data", (chunk) => { stderr = appendBounded(stderr, chunk); });
    child.on("error", (error) => finish(() => {
      const failure = new Error(`${failurePrefix}启动失败：${error.message}`);
      failure.deliveryDefinite = true;
      reject(failure);
    }));
    child.on("close", (code) => finish(() => {
      if (code === 0) return resolve(stdout.trim());
      const detail = includeFailureOutput ? redactCliOutput(stderr || stdout, knownSecret) : "";
      const failure = new Error(`${failurePrefix}退出码 ${code}${detail ? `：${detail}` : ""}`);
      failure.deliveryDefinite = true;
      reject(failure);
    }));
  });
}

async function sendWeCom(content, onDeliveryAttempt = () => {}) {
  const chatId = await resolveAuthorizedChatId(process.env.WECOM_NOTIFY_CHAT_NAME || DEFAULT_CHAT_NAME);
  const payload = {
    chat_id: chatId,
    msg_type: "markdown",
    markdown: { content },
  };
  onDeliveryAttempt();
  return runCli(["message", "aibot", "send", "--json", JSON.stringify(payload)], {
    failurePrefix: "企微消息发送",
    knownSecret: chatId,
    includeFailureOutput: false,
  });
}

async function resolveAuthorizedChatId(chatName) {
  const stdout = await runCli(["message", "aibot", "sessions", "list"], {
    failurePrefix: "企微会话列表读取",
  });
  try {
    const body = JSON.parse(stdout);
    const sessions = body.sessions || body.data?.sessions || [];
    const matches = sessions.filter((item) => text(item.chat_name) === text(chatName));
    if (matches.length !== 1 || !matches[0].chat_id) {
      throw new Error(`企微当前没有唯一匹配的「${chatName}」群聊`);
    }
    // chat_id 仅在本次发送进程内使用，不写入配置、回执、日志或用户可见输出。
    return matches[0].chat_id;
  } catch (error) {
    if (/唯一匹配/u.test(error.message)) throw error;
    throw new Error(`企微会话列表不是有效 JSON：${error.message}`);
  }
}

async function processPayload(payload, { send = true } = {}) {
  const transcript = text(payload.transcript_path);
  let events = [];
  if (transcript) {
    try {
      events = parseJsonLines(await fs.readFile(transcript, "utf8"));
    } catch {
      // 当前 Stop 载荷足以生成通知时，不让缺失或损坏的 transcript 阻断可选通知。
    }
  }
  // 当前 Stop 载荷属于当前 turn；transcript 可能仍只含上一轮 task_complete。
  const completion = completionFromStopPayload(payload)
    || findCompletion(events, text(payload.session_id), text(payload.turn_id));
  if (!completion) return { sent: false, skipped: "未找到 task_complete" };
  const completionPayload = completion.payload || completion;
  const key = [
    text(payload.source) || "codex",
    text(payload.session_id) || text(completionPayload.thread_id) || "unknown",
    text(payload.turn_id) || text(completionPayload.turn_id) || text(completionPayload.completed_at),
  ].join(":");
  const receiptDir = process.env.WECOM_NOTIFY_RECEIPT_DIR || DEFAULT_RECEIPT_DIR;
  const safeKey = key.replace(/[^A-Za-z0-9._-]/g, "_");
  const receiptPath = path.join(receiptDir, `${safeKey}.json`);
  const lockPath = path.join(receiptDir, `${safeKey}.lock`);
  if (await regularFileExists(receiptPath)) {
    return { sent: false, skipped: "已通知", receiptPath };
  }
  const content = buildNotification({ hookPayload: payload, events, completion });
  if (process.env.WECOM_NOTIFY_DRY_RUN === "1" || !send) return { sent: false, dryRun: true, content, receiptPath };

  await fs.mkdir(receiptDir, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + lockWaitMs();
  let lock;
  while (!lock) {
    try {
      lock = await fs.open(lockPath, "wx", 0o600);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      if (await regularFileExists(receiptPath)) {
        return { sent: false, skipped: "已通知", receiptPath };
      }
      if (Date.now() >= deadline) {
        return { sent: false, skipped: "通知处理中", receiptPath };
      }
      await sleep(LOCK_POLL_MS);
      continue;
    }
    try {
      await lock.writeFile(JSON.stringify({ key, startedAt: new Date().toISOString() }));
    } catch (error) {
      await lock.close().catch(() => {});
      await fs.rm(lockPath, { force: true }).catch(() => {});
      throw error;
    }
  }
  await lock.close();

  // 第二次检查关闭“首次检查后暂停、前一发送完成并释放锁、随后取得锁”的窗口。
  if (await regularFileExists(receiptPath)) {
    await fs.rm(lockPath, { force: true });
    return { sent: false, skipped: "已通知", receiptPath };
  }

  let sent = false;
  let deliveryAttempted = false;
  try {
    await sendWeCom(content, () => { deliveryAttempted = true; });
    sent = true;
    const tempPath = `${receiptPath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tempPath, JSON.stringify({ key, sentAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
    await fs.rename(tempPath, receiptPath);
    await fs.rm(lockPath, { force: true });
    return { sent: true, content, receiptPath };
  } catch (error) {
    // 只有明确发送失败才释放锁让竞争者接管；发送成功但回执失败时保留锁，避免重复发送。
    if (!deliveryAttempted || error?.deliveryDefinite) await fs.rm(lockPath, { force: true });
    throw error;
  }
}

async function logNotificationError(error, payload) {
  const pathname = process.env.WECOM_NOTIFY_ERROR_LOG || DEFAULT_ERROR_LOG;
  const record = {
    at: new Date().toISOString(),
    source: text(payload?.source) || "codex",
    session: text(payload?.session_id) || "unknown",
    error: String(error?.stack || error),
  };
  try {
    await fs.mkdir(path.dirname(pathname), { recursive: true, mode: 0o700 });
    await fs.appendFile(pathname, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  } catch {}
  return pathname;
}

const args = new Set(process.argv.slice(2));
const payload = await readHookInput();
try {
  const result = await processPayload(payload, { send: !args.has("--dry-run") });
  if (process.env.WECOM_NOTIFY_VERBOSE === "1" || args.has("--dry-run")) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} catch (error) {
  // 通知失败不得覆盖主任务结果：保留本地错误日志，用户侧只输出不含会话标识的摘要。
  const errorLog = await logNotificationError(error, payload);
  process.stderr.write(`[wecom-codex-task-notify] 通知失败，已记录到 ${errorLog}\n`);
}
