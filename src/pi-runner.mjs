import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 本机 Pi 引擎。
 *
 * 与 CodexRunner 保持同一接口：run(prompt, previousSessionId, options) → { text, sessionId }。
 * 区别是这里驱动的是 pi CLI（`-p --mode json`），能执行真实命令、读写文件和加载 Skill。
 *
 * 约定：
 *   - 用绝对路径 + process.execPath 启动，不依赖 PATH（launchd 环境没有 PATH）。
 *   - 会话 id 稳定映射到企微会话，同一群/单聊多轮续接同一份 pi 会话。
 *   - 超时先 SIGTERM，宽限期后 SIGKILL；支持 AbortSignal。
 */

const DEFAULT_SESSION_DIR = path.join(os.homedir(), ".pi/agent/wecom-bot/sessions");
const DEFAULT_CLI = path.join(os.homedir(), ".pi/npm/bin/pi");

/**
 * 父进程里属于“交互式 pi 运行时”的变量，不能泄给子 pi。
 *
 * 如果 bridge 是从一个交互式 pi 里启动的，这些变量会让子 pi 写进父会话，
 * 把企微对话和本地对话污染在一起。子会话由 --session-id/--session-dir 指定。
 */
const PARENT_PI_RUNTIME_ENV = [
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "PI_SUBAGENT_PARENT_SESSION",
  "PI_WEB_PARENT_PID",
  "PI_DESKTOP_INSTANCE_ID",
  "PI_DESKTOP_API_TOKEN",
];

/**
 * 构造子 pi 的环境变量。
 *
 * `WECOM_AGENTHUB_NOTIFY_DISABLED=1` 是关键：本机装了 wecom-agenthub-notify 扩展，
 * 它会在每轮 pi 结束时向 Sun Agenthub 群发一条「时间/任务名称/状态/摘要」通知。
 * bridge 已经把结果流式回在原会话里，子 pi 再发一条就是重复刷屏（同一个任务回复两次）。
 */
export function buildPiEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const name of PARENT_PI_RUNTIME_ENV) delete env[name];
  env.WECOM_AGENTHUB_NOTIFY_DISABLED = "1";
  env.PI_BRIDGE_CHILD = "1";
  return env;
}
const STDERR_TAIL_BYTES = 8 * 1024;
const MAX_LINE_BYTES = 2 * 1024 * 1024;
const PROGRESS_MIN_INTERVAL_MS = 1_500;
const PROGRESS_TOOL_LINES = 6;
const PROGRESS_TEXT_TAIL = 600;

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 去掉开头的 @提及（企微群消息正文会带 @机器人名 / <at> 标记） */
export function stripMentionPrefix(text) {
  let value = String(text || "").replace(/<at[^>]*>[\s\S]*?<\/at>/gi, " ");
  value = value.replace(/^@[^\s:：,，、]{1,40}[\s:：,，、]*/u, "");
  return value.trim();
}

/**
 * 识别前缀触发词。前缀后面必须是结尾、空白、冒号逗号或中文，避免命中 pick/api/pipeline。
 * @returns {{hit: boolean, prefix: string|null, question: string}}
 */
export function parseTrigger(raw, prefixes = []) {
  const text = String(raw || "").trim();
  for (const prefix of prefixes) {
    if (!prefix) continue;
    const re = new RegExp(`^${escapeRegExp(prefix)}(?=$|[\\s:：,，、]|[\\u4e00-\\u9fa5])`, "i");
    if (re.test(text)) {
      return { hit: true, prefix, question: text.replace(re, "").replace(/^[\s:：,，、]+/u, "").trim() };
    }
  }
  return { hit: false, prefix: null, question: text };
}

/** 识别本机 Pi 触发词（群聊/单聊的显式前缀）。 */
export function parsePiTrigger(raw, prefixes = ["pi", "#pi", "/pi"]) {
  return parseTrigger(raw, prefixes);
}

/**
 * 判断一条企微消息是否走本机 Pi。
 *
 * 路由决策只看文本与会话类型：附件不再把消息排除出 Pi 链路，
 * 入站文件会先下载落盘，再由 message-handler 把本地路径写进 prompt 交给 Pi 自己读。
 * - 显式前缀 pi / #pi / /pi 任何会话都生效。
 * - 默认路由：单聊看 PI_DEFAULT_FOR_SINGLE_CHAT，群聊看 PI_DEFAULT_FOR_GROUP
 *   或 PI_DEFAULT_CHAT_IDS 里显式列出的 chatid；`defaults=false` 时只认显式前缀
 *   （确定性命令如 /检查日报 不能被默认路由抢走）。
 * - codex / #codex / /codex 是逃生前门：该会话默认走 Pi 时仍可强制交回 Codex，
 *   命中时返回 `codexQuestion`（已剥离前缀的正文），由调用方继续走 Codex 链路。
 * - 授权 fail-closed：PI_ALLOW_USER_IDS 为空或缺失时一律拒绝。
 */
export function piRequested({ text, chattype, chatId, userId, config, defaults = true }) {
  if (!config?.piEnabled) return { hit: false };
  const stripped = stripMentionPrefix(text);
  const codexEscape = parseTrigger(stripped, config.codexTriggerPrefixes || []);
  if (codexEscape.hit) return { hit: false, codexQuestion: codexEscape.question };
  const trigger = parseTrigger(stripped, config.piTriggerPrefixes);
  const chatDefault = defaults && Boolean(chatId) && (config.piDefaultChatIds || []).includes(String(chatId));
  const singleDefault = defaults && chattype === "single" && config.piDefaultForSingleChat === true;
  const groupDefault = defaults && chattype === "group" && config.piDefaultForGroup === true;
  if (!trigger.hit && !singleDefault && !groupDefault && !chatDefault) return { hit: false };
  const allow = Array.isArray(config.piAllowUserIds) ? config.piAllowUserIds : [];
  return {
    hit: true,
    via: trigger.hit ? "prefix" : chatDefault ? "chat" : groupDefault ? "group" : "single",
    question: trigger.hit ? trigger.question : stripped,
    authorized: allow.length > 0 && allow.includes(String(userId || "")),
  };
}

/** 每个企微会话一个稳定的 pi session id */
export function piSessionIdFor(conversationKey) {
  const digest = crypto.createHash("sha1").update(String(conversationKey)).digest("hex").slice(0, 12);
  return `wecom-${digest}`;
}

/** CLI 可能是 `#!/usr/bin/env node` 的软链，解析成 { command, prefixArgs } */
export function resolvePiCli(cliPath) {
  let real = cliPath || DEFAULT_CLI;
  try {
    real = fs.realpathSync(real);
  } catch {
    // 软链损坏时保留原路径，让 spawn 给出明确错误
  }
  if (/\.(c|m)?js$/.test(real)) return { command: process.execPath, prefixArgs: [real] };
  return { command: real, prefixArgs: [] };
}

function readSystemPrompt(config) {
  const inline = String(config.piSystemPrompt || "").trim();
  const filePath = config.piSystemPromptPath;
  let fromFile = "";
  if (filePath) {
    try {
      fromFile = fs.readFileSync(filePath, "utf8").trim();
    } catch {
      fromFile = "";
    }
  }
  return [fromFile, inline].filter(Boolean).join("\n\n");
}

/** 问题放在 `--` 之后，避免以 `-` 开头被当成选项 */
export function buildPiArgs({ prompt, sessionId, config }) {
  const args = [
    "-p",
    "--mode",
    "json",
    "--session-dir",
    config.piSessionDir || DEFAULT_SESSION_DIR,
    "--session-id",
    sessionId,
    "--model",
    config.piModel,
    "--thinking",
    config.piThinking,
  ];
  const system = readSystemPrompt(config);
  if (system) args.push("--append-system-prompt", system);
  args.push("--", prompt);
  return args;
}

function lastAssistantText(messages) {
  if (!Array.isArray(messages)) return "";
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    const text = message.content
      .filter((item) => item?.type === "text" && typeof item.text === "string")
      .map((item) => item.text)
      .join("");
    if (text.trim()) return text;
  }
  return "";
}

function briefArgs(args) {
  if (!args || typeof args !== "object") return "";
  const key = ["command", "path", "file_path", "pattern", "query", "url", "description"].find(
    (name) => typeof args[name] === "string" && args[name].trim(),
  );
  const value = key ? args[key] : JSON.stringify(args);
  const oneLine = String(value).replace(/\s+/g, " ").trim();
  return oneLine.length > 120 ? `${oneLine.slice(0, 120)}…` : oneLine;
}

function briefResult(result) {
  const items = Array.isArray(result?.content) ? result.content : [];
  const text = items
    .filter((item) => item?.type === "text" && typeof item.text === "string")
    .map((item) => item.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 100 ? `${text.slice(0, 100)}…` : text;
}

function clipBytes(text, maxBytes) {
  const buffer = Buffer.from(String(text || ""), "utf8");
  if (buffer.length <= maxBytes) return String(text || "");
  return `${buffer.subarray(0, maxBytes).toString("utf8").replace(/\uFFFD+$/u, "")}\n…（进度已截断）`;
}

export class PiRunner {
  constructor(config, logger = console) {
    this.config = config;
    this.logger = logger;
    this.active = 0;
    this.waiters = [];
  }

  async run(prompt, previousSessionId, options = {}) {
    await this.acquire();
    try {
      return await this.runOne(prompt, previousSessionId, options);
    } finally {
      this.release();
    }
  }

  async acquire() {
    if (this.active < this.config.maxConcurrent) {
      this.active += 1;
      return;
    }
    await new Promise((resolve) => this.waiters.push(resolve));
    this.active += 1;
  }

  release() {
    this.active -= 1;
    this.waiters.shift()?.();
  }

  async runOne(prompt, previousSessionId, options = {}) {
    const projectRoot = options.projectRoot || this.config.piProjectRoot;
    const sessionId = previousSessionId || options.sessionId || piSessionIdFor(prompt);
    if (this.config.dryRun) {
      return { text: `[dry-run] 将在 ${projectRoot} 调用本机 Pi：${prompt}`, sessionId };
    }

    const { command, prefixArgs } = resolvePiCli(this.config.piCliPath);
    const args = buildPiArgs({ prompt, sessionId, config: this.config });
    const startedAt = Date.now();
    const timeoutMs = this.config.piTaskTimeoutMs;
    const graceMs = this.config.piKillGraceMs;

    return new Promise((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      let stdoutBuffer = "";
      let stderrTail = "";
      let currentTurnText = "";
      let finalText = "";
      let exitCode = null;
      let timer = null;
      let killTimer = null;

      const tools = [];
      let lastProgressAt = 0;

      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        const text = (finalText || currentTurnText || "").trim();
        if (error) {
          error.text = text;
          reject(error);
          return;
        }
        resolve({ text: text || "（本机 Pi 执行完成，但没有输出文本）", sessionId });
      };

      const emitProgress = () => {
        if (!options.onProgress) return;
        const now = Date.now();
        if (now - lastProgressAt < PROGRESS_MIN_INTERVAL_MS) return;
        lastProgressAt = now;
        const head = `本机 Pi 执行中（${((now - startedAt) / 1000).toFixed(1)}s）`;
        const lines = tools.slice(-PROGRESS_TOOL_LINES).map((line) => `・${line}`);
        const tail = currentTurnText.trim().slice(-PROGRESS_TEXT_TAIL);
        const body = [head, lines.join("\n"), tail].filter(Boolean).join("\n\n");
        Promise.resolve(options.onProgress(clipBytes(body, 6_000))).catch((error) => {
          this.logger.warn?.(`Pi 进度帧发送失败：${error.message}`);
        });
      };

      const handleLine = (line) => {
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          return;
        }
        if (event?.type === "turn_start") currentTurnText = "";
        if (event?.type === "message_update" && event.assistantMessageEvent?.type === "text_delta") {
          currentTurnText += event.assistantMessageEvent.delta || "";
          emitProgress();
        }
        if (event?.type === "tool_execution_start") {
          tools.push(`${event.toolName || "tool"}: ${briefArgs(event.args)}`.trim());
          emitProgress();
        }
        if (event?.type === "tool_execution_end") {
          const snippet = briefResult(event.result);
          tools.push(`${event.toolName || "tool"} ${event.isError ? "失败" : "完成"}${snippet ? `：${snippet}` : ""}`);
          emitProgress();
        }
        if (event?.type === "agent_end") {
          finalText = lastAssistantText(event.messages) || finalText;
        }
      };

      const child = spawn(command, [...prefixArgs, ...args], {
        cwd: projectRoot,
        env: buildPiEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });

      timer = setTimeout(() => {
        timedOut = true;
        this.logger.warn?.(`本机 Pi 超时，准备终止：${Math.round(timeoutMs / 1000)}s`);
        try {
          child.kill("SIGTERM");
        } catch {}
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {}
          finish(new Error(`本机 Pi 执行超时（${Math.round(timeoutMs / 1000)}s）`));
        }, graceMs);
      }, timeoutMs);

      child.on("error", (error) => finish(new Error(`启动本机 Pi 失败：${error.message}`)));

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        stdoutBuffer += chunk;
        if (stdoutBuffer.length > MAX_LINE_BYTES && !stdoutBuffer.includes("\n")) {
          stdoutBuffer = "";
          return;
        }
        let index;
        while ((index = stdoutBuffer.indexOf("\n")) >= 0) {
          const line = stdoutBuffer.slice(0, index).trim();
          stdoutBuffer = stdoutBuffer.slice(index + 1);
          if (line) handleLine(line);
        }
      });

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_BYTES);
      });

      child.on("close", (code) => {
        exitCode = code;
        if (stdoutBuffer.trim()) handleLine(stdoutBuffer.trim());
        this.logger.info?.(`本机 Pi 进程结束：code=${exitCode} session=${sessionId}`);
        if (timedOut) {
          finish(new Error(`本机 Pi 执行超时（${Math.round(timeoutMs / 1000)}s）`));
          return;
        }
        if (code === 0) {
          finish();
          return;
        }
        const tail = stderrTail.split("\n").filter(Boolean).slice(-3).join("\n");
        finish(new Error(`本机 Pi 退出码 ${code}${tail ? `：${tail}` : ""}`));
      });
    });
  }
}
