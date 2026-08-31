import path from "node:path";
import AiBot from "@wecom/aibot-node-sdk";
import { loadConfig } from "./config.mjs";
import { CodexRunner } from "./codex-runner.mjs";
import { registerMessageHandlers } from "./message-handler.mjs";
import { SessionStore } from "./session-store.mjs";
import { loadIdentityMap } from "./identity-map.mjs";
import { loadAgentPool } from "./agent-pool.mjs";
import { flushCodexNotifications } from "./notification-queue.mjs";

const logger = console;

async function main() {
  const config = loadConfig();
  const identityMap = await loadIdentityMap(config.identityMapPath);
  const agentPool = await loadAgentPool(config.agentPoolPath);
  const sessions = new SessionStore(path.join(config.bridgeRoot, "data", "sessions.json"), config.sessionTtlMs);
  await sessions.load();
  const runner = new CodexRunner(config, logger);
  const client = new AiBot.WSClient({ botId: config.botId, secret: config.botSecret, maxReconnectAttempts: -1, logger });
  client.on("connected", () => logger.info("企微 WebSocket 已连接"));
  client.on("authenticated", () => logger.info("企微机器人认证成功"));
  client.on("reconnecting", (attempt) => logger.warn(`企微连接重试：${attempt}`));
  client.on("disconnected", (reason) => logger.warn(`企微连接断开：${reason}`));
  client.on("error", (error) => logger.error("企微客户端错误", error));
  client.on("message", (frame) => {
    const body = frame.body || {};
    logger.info(`企微通用消息回调：cmd=${frame.cmd || "none"} msgid=${body.msgid || "unknown"} msgtype=${body.msgtype || "unknown"} chat=${body.chatid || body.from?.userid || "unknown"}`);
  });
  client.on("event", (frame) => {
    const body = frame.body || {};
    logger.info(`企微事件回调：cmd=${frame.cmd || "none"} msgid=${body.msgid || "unknown"} event=${body.event?.eventtype || "unknown"} chat=${body.chatid || body.from?.userid || "unknown"}`);
  });
  client.on("message.text", (frame) => {
    const body = frame.body || {};
    logger.info(`收到企微文本消息：msgid=${body.msgid || "unknown"} chat=${body.chatid || body.from?.userid || "unknown"} chars=${body.text?.content?.length || 0}`);
  });
  for (const type of ["image", "mixed", "file", "video", "link"]) {
    client.on(`message.${type}`, (frame) => {
      const body = frame.body || {};
      logger.info(`收到企微${type}消息：msgid=${body.msgid || "unknown"} chat=${body.chatid || body.from?.userid || "unknown"}`);
    });
  }
  registerMessageHandlers({ client, runner, sessions, config, identityMap, agentPool, logger });
  client.connect();
  const flushNotifications = () => flushCodexNotifications({
    bridgeRoot: config.bridgeRoot,
    send: async (notification) => {
      const chatId = notification.chatId || config.wecomNotifyChatId || "sunjingjun";
      if (!chatId) throw new Error("未配置企业微信通知目标");
      await client.sendMessage(chatId, {
        msgtype: "markdown",
        markdown: { content: notification.content },
      });
    },
    logger,
  }).catch((error) => logger.error("Codex 通知队列处理失败", error));
  const notificationTimer = setInterval(flushNotifications, 1_000);
  flushNotifications();
  const stop = () => { clearInterval(notificationTimer); client.disconnect(); process.exit(0); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

main().catch((error) => { logger.error(error); process.exit(1); });
