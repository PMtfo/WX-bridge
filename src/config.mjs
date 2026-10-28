import os from "node:os";
import path from "node:path";

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`缺少环境变量 ${name}`);
  return value;
}

function integer(name, fallback, min, max) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} 必须是 ${min}-${max} 的整数`);
  }
  return value;
}

export function loadConfig({ requireWeCom = true } = {}) {
  const bridgeRoot = process.env.BRIDGE_ROOT || path.resolve(new URL(".", import.meta.url).pathname, "..");
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const projectRoot = process.env.CODEX_PROJECT_ROOT || "/Users/sunjingjun/Desktop/Codex";
  const codexCli = process.env.CODEX_CLI_PATH || "/Applications/ChatGPT.app/Contents/Resources/codex";
  const identityMapPath = process.env.WECOM_IDENTITY_MAP_PATH || path.join(bridgeRoot, "config", "identity-map.json");
  const agentPoolPath = process.env.WECOM_AGENT_POOL_PATH || path.join(bridgeRoot, "config", "agent-pool.json");
  const piAllowUserIds = String(process.env.PI_ALLOW_USER_IDS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const piTriggerPrefixes = String(process.env.PI_TRIGGER_PREFIXES || "pi,#pi,/pi")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const codexTriggerPrefixes = String(
    process.env.CODEX_TRIGGER_PREFIXES === undefined ? "codex,#codex,/codex" : process.env.CODEX_TRIGGER_PREFIXES,
  )
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  // 指定群默认走 Pi（逗号分隔 chatid）；PI_DEFAULT_FOR_GROUP 打开时所有群都默认走 Pi。
  const piDefaultChatIds = String(process.env.PI_DEFAULT_CHAT_IDS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  return {
    bridgeRoot,
    codexHome,
    projectRoot,
    codexCli,
    identityMapPath,
    agentPoolPath,
    codexModel: process.env.CODEX_MODEL || "openai-gpt-5.6-luna",
    codexReasoningEffort: process.env.CODEX_REASONING_EFFORT || "xhigh",
    codexServiceTier: process.env.CODEX_SERVICE_TIER || "fast",
    botId: requireWeCom ? required("WECOM_BOT_ID") : process.env.WECOM_BOT_ID || "",
    botSecret: requireWeCom ? required("WECOM_BOT_SECRET") : process.env.WECOM_BOT_SECRET || "",
    codexSandbox: process.env.CODEX_SANDBOX || "workspace-write",
    codexApproval: process.env.CODEX_APPROVAL || "never",
    skipGitRepoCheck: !/^(0|false|no)$/i.test(process.env.CODEX_SKIP_GIT_REPO_CHECK || "true"),
    maxConcurrent: integer("CODEX_MAX_CONCURRENT", 1, 1, 4),
    taskTimeoutMs: integer("CODEX_TASK_TIMEOUT_MS", 15 * 60 * 1000, 30_000, 60 * 60 * 1000),
    maxReplyChars: integer("WECOM_MAX_REPLY_CHARS", 18_000, 1_000, 20_000),
    artifactMaxFiles: integer("WECOM_ARTIFACT_MAX_FILES", 20, 1, 100),
    artifactMaxFileBytes: integer("WECOM_ARTIFACT_MAX_FILE_BYTES", 50 * 1024 * 1024, 1, 50 * 1024 * 1024),
    artifactMaxTotalBytes: integer("WECOM_ARTIFACT_MAX_TOTAL_BYTES", 100 * 1024 * 1024, 1, 500 * 1024 * 1024),
    inboundMediaMaxFiles: integer("WECOM_INBOUND_MEDIA_MAX_FILES", 10, 1, 50),
    inboundMediaMaxFileBytes: integer("WECOM_INBOUND_MEDIA_MAX_FILE_BYTES", 50 * 1024 * 1024, 1, 500 * 1024 * 1024),
    inboundMediaMaxTotalBytes: integer("WECOM_INBOUND_MEDIA_MAX_TOTAL_BYTES", 100 * 1024 * 1024, 1, 1_000 * 1024 * 1024),
    replyReconnectAttempts: integer("WECOM_REPLY_RECONNECT_ATTEMPTS", 3, 1, 10),
    replyReconnectTimeoutMs: integer("WECOM_REPLY_RECONNECT_TIMEOUT_MS", 45_000, 1_000, 5 * 60 * 1000),
    // 服务端因新连接踢掉旧连接时的退避重订阅参数。SDK 对这种断线不自动重连，
    // 由 index.mjs 接管；基础延迟不宜太小，以免与真正的抢占者反复互踢。
    serverDisconnectReconnectBaseDelayMs: integer("WECOM_SERVER_DISCONNECT_RECONNECT_BASE_MS", 3_000, 500, 60_000),
    serverDisconnectReconnectMaxDelayMs: integer("WECOM_SERVER_DISCONNECT_RECONNECT_MAX_MS", 60_000, 1_000, 10 * 60 * 1000),
    sessionTtlMs: integer("CODEX_SESSION_TTL_MS", 24 * 60 * 60 * 1000, 60_000, 30 * 24 * 60 * 60 * 1000),
    // ── 本机 Pi 引擎（与 Codex 并存，前缀路由） ──
    // 默认启用，但 allowlist 为空时任何 pi 请求都会被拒绝（fail-closed）。
    piEnabled: !/^(0|false|no)$/i.test(process.env.PI_ENABLED || "true"),
    piAllowUserIds,
    piCliPath: process.env.PI_CLI_PATH || path.join(os.homedir(), ".pi/npm/bin/pi"),
    piProjectRoot: process.env.PI_PROJECT_ROOT || projectRoot,
    piModel: process.env.PI_MODEL || "X/model-deepseek-v4.1-flash",
    piThinking: process.env.PI_THINKING || "high",
    piTaskTimeoutMs: integer("PI_TASK_TIMEOUT_MS", 15 * 60 * 1000, 30_000, 60 * 60 * 1000),
    piKillGraceMs: integer("PI_KILL_GRACE_MS", 5_000, 100, 60_000),
    piSessionDir: process.env.PI_SESSION_DIR || path.join(os.homedir(), ".pi/agent/wecom-bot/sessions"),
    piTriggerPrefixes,
    codexTriggerPrefixes,
    piDefaultChatIds,
    piDefaultForSingleChat: /^(1|true|yes)$/i.test(process.env.PI_DEFAULT_FOR_SINGLE_CHAT || ""),
    piDefaultForGroup: /^(1|true|yes)$/i.test(process.env.PI_DEFAULT_FOR_GROUP || ""),
    piSystemPromptPath: process.env.PI_SYSTEM_PROMPT_PATH || path.join(bridgeRoot, "config", "pi-system-prompt.md"),
    piSystemPrompt: process.env.PI_SYSTEM_PROMPT || "",
    // 入站附件落地目录：默认跟着 bridge 自身走，不往工作区根目录丢临时文件。
    inboxRoot: process.env.WECOM_INBOX_ROOT || path.join(bridgeRoot, ".wecom-inbox"),
    dryRun: /^(1|true|yes)$/i.test(process.env.BRIDGE_DRY_RUN || ""),
  };
}
