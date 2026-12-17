#!/usr/bin/env node
/**
 * Sun-PW 企微机器人常驻守护进程。
 *
 * 职责：
 *   1. 入站：连 wss://openws.work.weixin.qq.com，收到 @机器人 的消息 → 调模型 → 流式回复
 *   2. 出站：在 127.0.0.1 上开一个本地 HTTP 端点，供 send-report.mjs 通过长连接主动推送
 *
 * 为什么出站也要走这里：
 *   同一个 bot 只允许一条 WS 长连接（新连接会把旧连接踢下线，见 disconnected_event）。
 *   所以 send-report.mjs 不能自己连 WS，只能把消息交给本进程代发。
 *
 * 安全：
 *   - HTTP 只监听 127.0.0.1，不对外
 *   - 需要 Bearer token 校验，token 存在 ~/.config/wecom/daemon.token（0600），首次启动自动生成
 *   - 凭据只从 ~/.config/wecom/credentials.enc 读，不落盘、不打日志
 *
 * 用法：
 *   node daemon.mjs              前台运行（调试）
 *   launchd 托管见 com.sun.wecom-daemon.plist
 */
import { createServer } from "node:http";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { WSClient } from "@wecom/aibot-node-sdk";
import { loadBotCredentials } from "./lib/credentials.mjs";
import { askModel } from "./lib/model.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(HERE, "config.json");
const TOKEN_PATH = join(homedir(), ".config", "wecom", "daemon.token");
const HTTP_HOST = "127.0.0.1";
const HTTP_PORT = Number(process.env.WECOM_DAEMON_PORT || 17650);

/** 每个会话保留的历史轮数（一轮 = user + assistant） */
const HISTORY_TURNS = 8;
/** 单条回复内容上限（字节），协议限制 20480 */
const REPLY_MAX_BYTES = 18_000;

const SYSTEM_PROMPT = [
  "你是 Sun-PW，孙京君在企业微信里的工作助手。",
  "回答用中文，简洁直接，先给结论再给细节。",
  "企业微信不渲染 markdown，所以不要用 #、*、`、- 之类的标记，用纯文本和「・」做列举。",
  "不清楚的事情直说不清楚，不要编造。",
].join("\n");

// ── 基础设施 ────────────────────────────────────────────────────────────

function ts() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const log = {
  info: (m, ...a) => console.log(`[${ts()}] INFO  ${m}`, ...a),
  warn: (m, ...a) => console.warn(`[${ts()}] WARN  ${m}`, ...a),
  error: (m, ...a) => console.error(`[${ts()}] ERROR ${m}`, ...a),
  debug: (m, ...a) => {
    if (process.env.WECOM_DAEMON_DEBUG) console.log(`[${ts()}] DEBUG ${m}`, ...a);
  },
};

function loadConfig() {
  return JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
}

/** 读取或生成本地 HTTP 端点的 token */
function ensureToken() {
  if (existsSync(TOKEN_PATH)) {
    const t = readFileSync(TOKEN_PATH, "utf8").trim();
    if (t) return t;
  }
  const t = randomBytes(32).toString("base64url");
  mkdirSync(dirname(TOKEN_PATH), { recursive: true, mode: 0o700 });
  writeFileSync(TOKEN_PATH, t + "\n", { mode: 0o600 });
  log.info(`已生成本地推送 token：${TOKEN_PATH}`);
  return t;
}

function tokenMatches(provided, expected) {
  const a = Buffer.from(String(provided || ""));
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** 按 UTF-8 字节裁剪，不切断字符 */
function clipBytes(str, maxBytes) {
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= maxBytes) return str;
  const note = "\n\n（内容过长已截断）";
  const room = maxBytes - Buffer.byteLength(note, "utf8");
  let cut = buf.subarray(0, room).toString("utf8");
  // 去掉末尾可能的替换字符（被切断的多字节序列）
  cut = cut.replace(/\uFFFD+$/, "");
  return cut + note;
}

/** 去掉消息里的 @机器人 前缀 / XML mention 标记 */
function stripMention(text, botName) {
  let s = String(text || "");
  s = s.replace(/<at[^>]*>.*?<\/at>/gi, " ");
  if (botName) {
    const esc = botName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    s = s.replace(new RegExp(`@${esc}`, "gi"), " ");
  }
  return s.replace(/\s+/g, " ").trim();
}

// ── 会话历史 ────────────────────────────────────────────────────────────

/** chatKey -> [{role, content}] */
const histories = new Map();

function historyKey(body) {
  return body.chatid ? `group:${body.chatid}` : `single:${body.from?.userid}`;
}

function getHistory(key) {
  if (!histories.has(key)) histories.set(key, []);
  return histories.get(key);
}

function pushHistory(key, role, content) {
  const h = getHistory(key);
  h.push({ role, content });
  const max = HISTORY_TURNS * 2;
  if (h.length > max) h.splice(0, h.length - max);
}

// ── 消息处理 ────────────────────────────────────────────────────────────

/** 已处理过的 msgid，用于排重（协议明确要求） */
const seenMsgIds = new Set();
const SEEN_MAX = 1000;

function alreadySeen(msgid) {
  if (!msgid) return false;
  if (seenMsgIds.has(msgid)) return true;
  seenMsgIds.add(msgid);
  if (seenMsgIds.size > SEEN_MAX) {
    // Set 保序，删掉最早的一批
    const drop = seenMsgIds.size - SEEN_MAX;
    let i = 0;
    for (const id of seenMsgIds) {
      seenMsgIds.delete(id);
      if (++i >= drop) break;
    }
  }
  return false;
}

async function handleTextMessage(client, frame, config) {
  const body = frame.body || {};
  if (alreadySeen(body.msgid)) {
    log.debug(`跳过重复 msgid=${body.msgid}`);
    return;
  }

  const raw = body.text?.content ?? "";
  const question = stripMention(raw, config.bot?.name);
  const key = historyKey(body);
  const streamId = body.msgid || `s_${Date.now()}`;

  if (!question) {
    await client.replyStream(frame, streamId, "收到，请把问题说清楚一点。", true).catch((e) => log.warn(`空问题回复失败：${e.message}`));
    return;
  }

  log.info(`收到消息 ${body.chattype} key=${key} 长度=${question.length}`);

  // 先回一帧占位，避免用户以为没反应
  try {
    await client.replyStream(frame, streamId, "思考中…", false);
  } catch (err) {
    log.warn(`占位帧发送失败：${err.message}`);
  }

  const messages = [...getHistory(key), { role: "user", content: question }];

  let answer;
  try {
    const r = await askModel({ config, system: SYSTEM_PROMPT, messages, logger: log });
    answer = r.text;
    log.info(`模型回复成功 ${r.provider}/${r.model} 长度=${answer.length}`);
  } catch (err) {
    log.error(`模型调用失败：${err.message}`);
    answer = `模型调用失败了：${err.message}`;
  }

  const finalText = clipBytes(answer, REPLY_MAX_BYTES);
  try {
    await client.replyStream(frame, streamId, finalText, true);
  } catch (err) {
    log.error(`回复发送失败：${err.message}`);
    return;
  }

  pushHistory(key, "user", question);
  pushHistory(key, "assistant", answer);
}

// ── 本地出站 HTTP 端点 ──────────────────────────────────────────────────

function startHttpServer(client, token) {
  const server = createServer((req, res) => {
    const reply = (code, obj) => {
      const payload = JSON.stringify(obj);
      res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
      res.end(payload);
    };

    if (req.method === "GET" && req.url === "/health") {
      return reply(200, { ok: true, connected: client.isConnected, pid: process.pid });
    }
    if (req.method !== "POST" || req.url !== "/send") {
      return reply(404, { ok: false, error: "not found" });
    }

    const auth = req.headers.authorization || "";
    const provided = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!tokenMatches(provided, token)) {
      return reply(401, { ok: false, error: "unauthorized" });
    }

    let raw = "";
    req.on("data", (c) => {
      raw += c;
      if (raw.length > 200_000) req.destroy();
    });
    req.on("end", () => {
      let payload;
      try {
        payload = JSON.parse(raw);
      } catch {
        return reply(400, { ok: false, error: "body 不是合法 JSON" });
      }
      const chatid = payload?.chatid;
      const content = payload?.content;
      if (!chatid || typeof content !== "string" || !content.trim()) {
        return reply(400, { ok: false, error: "缺少 chatid 或 content" });
      }
      if (!client.isConnected) {
        return reply(503, { ok: false, error: "WS 未连接，无法发送" });
      }
      client
        .sendMessage(chatid, { msgtype: "markdown", markdown: { content: clipBytes(content, REPLY_MAX_BYTES) } })
        .then((ack) => {
          const errcode = ack?.errcode ?? 0;
          if (errcode !== 0) {
            log.warn(`主动推送被拒 errcode=${errcode} errmsg=${ack?.errmsg}`);
            return reply(502, { ok: false, error: `errcode=${errcode} errmsg=${ack?.errmsg || ""}` });
          }
          log.info(`主动推送成功 chatid=***${String(chatid).slice(-4)}`);
          reply(200, { ok: true, errcode });
        })
        .catch((err) => {
          log.error(`主动推送失败：${err.message}`);
          reply(502, { ok: false, error: err.message });
        });
    });
  });

  server.listen(HTTP_PORT, HTTP_HOST, () => {
    log.info(`本地推送端点已就绪 http://${HTTP_HOST}:${HTTP_PORT}/send`);
  });
  server.on("error", (err) => {
    log.error(`HTTP 服务出错：${err.message}`);
    if (err.code === "EADDRINUSE") {
      log.error("端口被占用，可能已有一个 daemon 在跑。退出。");
      process.exit(1);
    }
  });
  return server;
}

// ── 主流程 ──────────────────────────────────────────────────────────────

function main() {
  const config = loadConfig();
  const { botId, botSecret } = loadBotCredentials();
  if (config.bot?.botId && config.bot.botId !== botId) {
    log.warn("config.json 的 botId 与凭据里的不一致，以凭据为准");
  }
  const token = ensureToken();

  const client = new WSClient({
    botId,
    secret: botSecret,
    maxReconnectAttempts: -1, // 无限重连，launchd 之外再加一层韧性
    maxAuthFailureAttempts: 10,
    heartbeatInterval: 30_000,
    logger: log,
  });

  client.on("connected", () => log.info("WS 已连接，等待认证"));
  client.on("authenticated", () => log.info(`认证成功，机器人 ${config.bot?.name || botId} 上线`));
  client.on("disconnected", (reason) => log.warn(`WS 断开：${reason}`));
  client.on("reconnecting", (n) => log.info(`重连中，第 ${n} 次`));
  client.on("error", (err) => log.error(`WS 错误：${err.message}`));

  client.on("event.disconnected_event", () => {
    log.error("有新连接接入，本连接被服务端踢下线。同一个 bot 只能有一条长连接。");
    log.error("请检查是否重复启动了 daemon。本进程退出，交给 launchd 处理。");
    process.exit(1);
  });

  client.on("message.text", (frame) => {
    handleTextMessage(client, frame, config).catch((err) => log.error(`处理消息异常：${err.stack || err.message}`));
  });

  client.on("message", (frame) => {
    const t = frame.body?.msgtype;
    if (t && t !== "text") log.info(`收到 ${t} 消息，暂不处理`);
  });

  client.connect();
  const server = startHttpServer(client, token);

  const shutdown = (sig) => {
    log.info(`收到 ${sig}，正在退出`);
    try {
      server.close();
    } catch {}
    try {
      client.disconnect();
    } catch {}
    setTimeout(() => process.exit(0), 500);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("unhandledRejection", (r) => log.error(`未处理的 rejection：${r?.stack || r}`));
}

main();
