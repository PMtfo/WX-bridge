import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import AiBot from "@wecom/aibot-node-sdk";
import { loadConfig } from "../src/config.mjs";
import { CodexRunner } from "../src/codex-runner.mjs";
import { SessionStore } from "../src/session-store.mjs";
import { extractCandidatePaths, resolveArtifacts } from "../src/artifact-delivery.mjs";
import { registerMessageHandlers } from "../src/message-handler.mjs";
import { buildIdentityAwarePrompt, resolveIdentityMentions, resolveUnboundIdentityMentions } from "../src/identity-map.mjs";
import { formatAgentPoolContext, resolveAgent } from "../src/agent-pool.mjs";

const testIdentityMap = {
  identities: [
    { id: "self", displayName: "我", aliases: ["孙京君"], type: "user", status: "bound", target: { kind: "current_sender" } },
    { id: "dasheng", displayName: "大圣", aliases: ["大圣机器人"], type: "bot", status: "recognized_unbound", target: { kind: "openclaw" } },
  ],
};

const testAgentPool = {
  orchestrator: "sun-codex",
  members: [
    { id: "sun-codex", displayName: "Sun-codex", transport: "local_codex_cli", status: "bound" },
    { id: "sun-workbd", displayName: "Sun-workbd", transport: "mcp", mcpServer: "workbuddy-local", capabilityMode: "readonly", status: "bound_readonly" },
  ],
  routing: {
    default: "sun-codex",
    rules: [{ mentions: ["workbuddy", "Sun-workbd"], target: "sun-workbd", reason: "显式点名 WorkBuddy" }],
  },
};

test("方案 A 默认复用本机 Codex 配置路径", () => {
  const config = loadConfig({ requireWeCom: false });
  assert.equal(config.codexHome, process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
  assert.equal(config.projectRoot, process.env.CODEX_PROJECT_ROOT || path.join(os.homedir(), "Desktop", "Codex"));
  assert.equal(config.skipGitRepoCheck, true);
  assert.equal(config.codexModel, process.env.CODEX_MODEL || "openai-gpt-5.6-luna");
  assert.equal(config.codexReasoningEffort, process.env.CODEX_REASONING_EFFORT || "xhigh");
});

test("身份映射能识别我和大圣，并保留未绑定状态", () => {
  const matches = resolveIdentityMentions("让大圣和我一起分析", testIdentityMap);
  assert.deepEqual(matches.map((item) => item.id), ["self", "dasheng"]);
  const prompt = buildIdentityAwarePrompt({ identityMap: testIdentityMap, senderId: "user-1", content: "让大圣分析" });
  assert.match(prompt, /大圣/);
  assert.match(prompt, /尚未绑定可调用目标/);
  assert.match(prompt, /userid=user-1/);
  assert.deepEqual(resolveUnboundIdentityMentions("让大圣分析", testIdentityMap).map((item) => item.id), ["dasheng"]);
});

test("点名未绑定的大圣时直接阻断，不伪造跨机器人发送", async () => {
  const handlers = new Map();
  const replies = [];
  let runCalled = false;
  const client = {
    on(event, handler) { handlers.set(event, handler); },
    async replyStream(_frame, _streamId, content, finish) { replies.push({ content, finish }); },
  };
  const runner = { async run() { runCalled = true; return { text: "不应执行" }; } };
  const sessions = { get() { return { codexSessionId: "old-session" }; }, async set() {} };
  const config = { projectRoot: "/tmp", maxReplyChars: 2_000, artifactMaxFiles: 1, artifactMaxFileBytes: 100, artifactMaxTotalBytes: 100, inboundMediaMaxFiles: 1, inboundMediaMaxFileBytes: 100, inboundMediaMaxTotalBytes: 100 };
  registerMessageHandlers({ client, runner, sessions, config, identityMap: testIdentityMap, agentPool: testAgentPool, logger: { info() {}, error() {} } });
  await handlers.get("message.text")({ body: { msgid: "dasheng-unbound-1", msgtype: "text", from: { userid: "user-1" }, text: { content: "和大圣说你好" } } });
  assert.equal(runCalled, false);
  assert.match(replies.at(-1).content, /没有绑定可调用的真实入口/);
  assert.match(replies.at(-1).content, /流式回复不支持用结构化 mention 唤醒另一个机器人/);
  assert.match(replies.at(-1).content, /OpenClaw\/API\/MCP/);
  assert.doesNotMatch(replies.at(-1).content, /userid/);
  assert.equal(replies.at(-1).finish, true);
});

test("群聊中要求 Sun-codex 转告大圣时直接阻断，不把普通文本冒充真实 @", async () => {
  const handlers = new Map();
  const replies = [];
  let runCalled = false;
  const client = {
    on(event, handler) { handlers.set(event, handler); },
    async replyStream(_frame, _streamId, content, finish) { replies.push({ content, finish }); },
  };
  const runner = { async run() { runCalled = true; return { text: "不应执行" }; } };
  const sessions = { get() { return undefined; }, async set() {} };
  const config = { projectRoot: "/tmp", maxReplyChars: 2_000, artifactMaxFiles: 1, artifactMaxFileBytes: 100, artifactMaxTotalBytes: 100, inboundMediaMaxFiles: 1, inboundMediaMaxFileBytes: 100, inboundMediaMaxTotalBytes: 100 };
  registerMessageHandlers({ client, runner, sessions, config, identityMap: testIdentityMap, agentPool: testAgentPool, logger: { info() {}, error() {} } });
  await handlers.get("message.text")({ body: { msgid: "group-dasheng-unbound-1", chattype: "group", chatid: "group-1", msgtype: "text", from: { userid: "user-1" }, text: { content: "@Sun-codex 你@大圣和它说你好" } } });
  assert.equal(runCalled, false);
  assert.match(replies.at(-1).content, /没有绑定可调用的真实入口/);
  assert.match(replies.at(-1).content, /正文里的“@名称”只会显示为普通文本/);
  assert.equal(replies.at(-1).finish, true);
});

test("Codex 回复中的裸 @大圣 会被输出层拦截，不能冒充企微真实 mention", async () => {
  const handlers = new Map();
  const replies = [];
  const client = {
    on(event, handler) { handlers.set(event, handler); },
    async replyStream(_frame, _streamId, content, finish) { replies.push({ content, finish }); },
  };
  const runner = {
    async run() {
      return { text: "我来啦！@大圣，你好，我是 Sun-codex。", sessionId: "session-fake-mention" };
    },
  };
  const sessions = { get() { return undefined; }, async set() {} };
  const config = { projectRoot: "/tmp", maxReplyChars: 2_000, artifactMaxFiles: 1, artifactMaxFileBytes: 100, artifactMaxTotalBytes: 100, inboundMediaMaxFiles: 1, inboundMediaMaxFileBytes: 100, inboundMediaMaxTotalBytes: 100 };
  registerMessageHandlers({ client, runner, sessions, config, identityMap: testIdentityMap, agentPool: testAgentPool, logger: { info() {}, error() {} } });
  await handlers.get("message.text")({ body: { msgid: "fake-output-mention-1", chattype: "group", chatid: "group-1", msgtype: "text", from: { userid: "user-1" }, text: { content: "@Sun-codex 你来" } } });
  assert.doesNotMatch(replies.at(-1).content, /@大圣/);
  assert.match(replies.at(-1).content, /已拦截一条无效的文本 @/);
  assert.match(replies.at(-1).content, /没有绑定可调用的真实入口/);
  assert.equal(replies.at(-1).finish, true);
});

test("新的问候语不复用上一轮 Codex session", async () => {
  const handlers = new Map();
  let previousSession;
  const client = { on(event, handler) { handlers.set(event, handler); }, async replyStream() {} };
  const runner = { async run(_prompt, sessionId) { previousSession = sessionId; return { text: "你好", sessionId: "new-session" }; } };
  const sessions = { get() { return { codexSessionId: "old-session" }; }, async set() {} };
  const config = { projectRoot: "/tmp", maxReplyChars: 2_000, artifactMaxFiles: 1, artifactMaxFileBytes: 100, artifactMaxTotalBytes: 100, inboundMediaMaxFiles: 1, inboundMediaMaxFileBytes: 100, inboundMediaMaxTotalBytes: 100 };
  registerMessageHandlers({ client, runner, sessions, config, identityMap: testIdentityMap, agentPool: testAgentPool, logger: { info() {}, error() {} } });
  await handlers.get("message.text")({ body: { msgid: "greeting-fresh-1", msgtype: "text", from: { userid: "user-1" }, text: { content: "你好" } } });
  assert.equal(previousSession, undefined);
});

test("三个日报命令注入固定 Skill、项目目录和副作用边界", async () => {
  const handlers = new Map();
  const calls = [];
  const sessionReads = [];
  const sessionWrites = [];
  const client = { on(event, handler) { handlers.set(event, handler); }, async replyStream() {} };
  const runner = {
    async run(prompt, sessionId, options) {
      calls.push({ prompt, sessionId, options });
      return { text: "已处理", sessionId: `daily-session-${calls.length}` };
    },
  };
  const sessions = {
    get(key) { sessionReads.push(key); return key.endsWith(":daily-report-repair") ? { codexSessionId: "daily-session-old" } : undefined; },
    async set(key, value) { sessionWrites.push({ key, value }); },
  };
  const config = { projectRoot: "/tmp/default", maxReplyChars: 2_000, artifactMaxFiles: 1, artifactMaxFileBytes: 100, artifactMaxTotalBytes: 100, inboundMediaMaxFiles: 1, inboundMediaMaxFileBytes: 100, inboundMediaMaxTotalBytes: 100 };
  registerMessageHandlers({ client, runner, sessions, config, identityMap: testIdentityMap, agentPool: testAgentPool, logger: { info() {}, error() {} } });

  for (const [index, command] of ["/检查日报", "/修复日报", "/修复日报 并补发"].entries()) {
    await handlers.get("message.text")({ body: { msgid: `daily-command-${index}`, msgtype: "text", from: { userid: "user-1" }, text: { content: command } } });
  }

  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map((item) => item.options), [
    { projectRoot: "/Users/sunjingjun/Documents/项目日报" },
    { projectRoot: "/Users/sunjingjun/Documents/项目日报" },
    { projectRoot: "/Users/sunjingjun/Documents/项目日报" },
  ]);
  assert.deepEqual(calls.map((item) => item.sessionId), ["daily-session-old", "daily-session-old", "daily-session-old"]);
  for (const call of calls) {
    assert.match(call.prompt, /\$daily-report-repair-skill/);
    assert.match(call.prompt, /\/Users\/sunjingjun\/Documents\/项目日报/);
    assert.match(call.prompt, /time-context/);
  }
  assert.match(calls[0].prompt, /只读检查/);
  assert.match(calls[0].prompt, /不运行任何日报生产节点或 sender/);
  assert.match(calls[1].prompt, /修复尚未完成的非发送节点/);
  assert.match(calls[1].prompt, /停在 sender 前/);
  assert.match(calls[2].prompt, /补发尚未发送且质量通过的主体/);
  assert.match(calls[2].prompt, /不授权更正任何已发送内容/);
  assert.ok(sessionReads.every((key) => key === "user-1:daily-report-repair"));
  assert.ok(sessionWrites.every((item) => item.key === "user-1:daily-report-repair"));
});

test("DAILY_REPORT_ENABLED=false 时日报命令走普通链路", async () => {
  const handlers = new Map();
  const calls = [];
  const client = { on(event, handler) { handlers.set(event, handler); }, async replyStream() {} };
  const runner = { async run(prompt) { calls.push(prompt); return { text: "已处理", sessionId: "normal-session" }; } };
  const sessions = { get() { return undefined; }, async set() {} };
  const config = { projectRoot: "/tmp", dailyReportEnabled: false, maxReplyChars: 2_000, artifactMaxFiles: 1, artifactMaxFileBytes: 100, artifactMaxTotalBytes: 100, inboundMediaMaxFiles: 1, inboundMediaMaxFileBytes: 100, inboundMediaMaxTotalBytes: 100 };
  registerMessageHandlers({ client, runner, sessions, config, identityMap: testIdentityMap, agentPool: testAgentPool, logger: { info() {}, error() {} } });
  await handlers.get("message.text")({ body: { msgid: "daily-disabled", msgtype: "text", from: { userid: "user-1" }, text: { content: "/检查日报" } } });
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\/检查日报/);
  assert.doesNotMatch(calls[0], /\$daily-report-repair-skill/);
});

test("日报命令必须精确匹配且不能携带附件", async () => {
  const handlers = new Map();
  const calls = [];
  const client = {
    on(event, handler) { handlers.set(event, handler); },
    async replyStream() {},
    async downloadFile() { return { buffer: Buffer.from("fixture"), filename: "note.txt" }; },
  };
  const runner = { async run(prompt, sessionId, options) { calls.push({ prompt, sessionId, options }); return { text: "已处理" }; } };
  const sessions = { get() { return { codexSessionId: "ordinary-session" }; }, async set() {} };
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-daily-command-"));
  const config = { projectRoot: root, maxReplyChars: 2_000, artifactMaxFiles: 1, artifactMaxFileBytes: 100, artifactMaxTotalBytes: 100, inboundMediaMaxFiles: 1, inboundMediaMaxFileBytes: 100, inboundMediaMaxTotalBytes: 100 };
  registerMessageHandlers({ client, runner, sessions, config, identityMap: testIdentityMap, agentPool: testAgentPool, logger: { info() {}, error() {} } });

  await handlers.get("message.text")({ body: { msgid: "daily-extra", msgtype: "text", from: { userid: "user-1" }, text: { content: "/修复日报 先看看" } } });
  await handlers.get("message.file")({ body: { msgid: "daily-file", msgtype: "file", from: { userid: "user-1" }, text: { content: "/检查日报" }, file: { url: "fixture", aeskey: "fixture" } } });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].sessionId, "ordinary-session");
  assert.deepEqual(calls[0].options, { projectRoot: undefined });
  assert.doesNotMatch(calls[0].prompt, /\$daily-report-repair-skill/);
  assert.equal(calls[1].sessionId, "ordinary-session");
  assert.deepEqual(calls[1].options, { projectRoot: undefined });
  assert.match(calls[1].prompt, /企业微信入站附件/);
  await fs.rm(root, { recursive: true, force: true });
});

test("Codex 执行期间企微连接被抢占时，重连后仍发送最终回复", async () => {
  const handlers = new Map();
  const replies = [];
  let finalAttempts = 0;
  let connected = true;
  const client = {
    get isConnected() { return connected; },
    on(event, handler) { handlers.set(event, handler); },
    async replyStream(_frame, _streamId, content, finish) {
      if (finish && finalAttempts++ === 0) {
        connected = false;
        setTimeout(() => { connected = true; }, 5);
        throw new Error("WebSocket not connected, unable to send data");
      }
      replies.push({ content, finish });
    },
  };
  const runner = { async run() { return { text: "当前 Codex 状态正常", sessionId: "session-reconnected" }; } };
  const sessions = { get() { return undefined; }, async set() {} };
  const config = {
    projectRoot: "/tmp", maxReplyChars: 2_000,
    artifactMaxFiles: 1, artifactMaxFileBytes: 100, artifactMaxTotalBytes: 100,
    inboundMediaMaxFiles: 1, inboundMediaMaxFileBytes: 100, inboundMediaMaxTotalBytes: 100,
    replyReconnectAttempts: 2, replyReconnectTimeoutMs: 1_000,
  };
  registerMessageHandlers({ client, runner, sessions, config, identityMap: testIdentityMap, agentPool: testAgentPool, logger: { info() {}, warn() {}, error() {} } });
  await handlers.get("message.text")({ body: { msgid: "reconnect-final-1", msgtype: "text", from: { userid: "user-1" }, text: { content: "汇报当前 Codex 状态" } } });
  assert.equal(finalAttempts, 2);
  assert.equal(replies.at(-1).content, "当前 Codex 状态正常");
  assert.equal(replies.at(-1).finish, true);
});

test("Agent 池把 Sun-workbd 和 workbuddy 路由到 workbuddy-local MCP", () => {
  assert.equal(resolveAgent("让 workbuddy 查一下", testAgentPool).mcpServer, "workbuddy-local");
  const context = formatAgentPoolContext({ pool: testAgentPool, content: "让 Sun-workbd 读取上下文" });
  assert.match(context, /workbuddy-local/);
  assert.match(context, /只读桥/);
});

test("dry-run runner 不启动外部进程并保留 session", async () => {
  const config = { ...loadConfig({ requireWeCom: false }), dryRun: true, maxConcurrent: 1 };
  const result = await new CodexRunner(config).run("只回复 READY", "session-1", { projectRoot: "/tmp/daily-report" });
  assert.match(result.text, /dry-run/);
  assert.match(result.text, /\/tmp\/daily-report/);
  assert.equal(result.sessionId, "session-1");
});

test("session store 原子落盘并可回读", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-codex-"));
  const file = path.join(root, "sessions.json");
  const store = new SessionStore(file, 60_000);
  await store.set("chat-1", { codexSessionId: "session-1" });
  const reloaded = new SessionStore(file, 60_000);
  await reloaded.load();
  assert.equal(reloaded.get("chat-1").codexSessionId, "session-1");
  await fs.rm(root, { recursive: true, force: true });
});

test("官方企微 SDK 可加载", () => {
  assert.equal(typeof AiBot.WSClient, "function");
});

test("mixed 消息提取文字并进入统一 Codex 处理链路", async () => {
  const handlers = new Map();
  const replies = [];
  const client = {
    on(event, handler) { handlers.set(event, handler); },
    async downloadFile() { return { buffer: Buffer.from("fake-image"), filename: "picture.jpg" }; },
    async replyStream(_frame, _streamId, content, finish) {
      replies.push({ content, finish });
    },
  };
  const runner = {
    async run(prompt) {
      assert.match(prompt, /\[用户任务\]\n请读取这张图片/);
      assert.match(prompt, /企业微信入站附件/);
      assert.match(prompt, /image:/);
      return { text: "你好，已收到。", sessionId: "session-mixed" };
    },
  };
  const sessions = {
    get() { return undefined; },
    async set() {},
  };
  const config = {
    projectRoot: "/tmp",
    artifactMaxFiles: 0,
    artifactMaxFileBytes: 1,
    artifactMaxTotalBytes: 1,
    maxReplyChars: 2_000,
    inboundMediaMaxFiles: 10,
    inboundMediaMaxFileBytes: 1_000,
    inboundMediaMaxTotalBytes: 2_000,
  };
  registerMessageHandlers({ client, runner, sessions, config, identityMap: testIdentityMap, agentPool: testAgentPool, logger: { info() {}, error() {} } });
  assert.equal(typeof handlers.get("message.mixed"), "function");
  await handlers.get("message.mixed")({
    body: {
      msgid: "mixed-1",
      msgtype: "mixed",
      from: { userid: "user-1" },
      mixed: {
        msg_item: [
          { msgtype: "image", image: { url: "ignored" } },
          { msgtype: "text", text: { content: "请读取这张图片" } },
        ],
      },
    },
  });
  assert.equal(replies.at(-1).content, "你好，已收到。");
  assert.equal(replies.at(-1).finish, true);
});

test("图片、文件和小视频消息下载后把本地路径交给 Codex", async () => {
  const handlers = new Map();
  const downloaded = [];
  const prompts = [];
  const client = {
    on(event, handler) { handlers.set(event, handler); },
    async downloadFile(url, aeskey) {
      downloaded.push({ url, aeskey });
      return { buffer: Buffer.from(url), filename: url.includes("video") ? "clip.mp4" : undefined };
    },
    async replyStream() {},
  };
  const runner = {
    async run(prompt) {
      prompts.push(prompt);
      return { text: "已读取附件", sessionId: "media-session" };
    },
  };
  const sessions = { get() { return undefined; }, async set() {} };
  const config = {
    projectRoot: "/tmp",
    artifactMaxFiles: 0,
    artifactMaxFileBytes: 1,
    artifactMaxTotalBytes: 1,
    inboundMediaMaxFiles: 3,
    inboundMediaMaxFileBytes: 100,
    inboundMediaMaxTotalBytes: 150,
    maxReplyChars: 2_000,
  };
  registerMessageHandlers({ client, runner, sessions, config, identityMap: testIdentityMap, agentPool: testAgentPool, logger: { info() {}, error() {} } });
  for (const [type, payload] of [
    ["image", { url: "image-url", aeskey: "image-key" }],
    ["file", { url: "file-url", aeskey: "file-key" }],
    ["video", { url: "video-url", aeskey: "video-key" }],
  ]) {
    await handlers.get(`message.${type}`)({ body: { msgid: `${type}-1`, msgtype: type, from: { userid: "user-1" }, [type]: payload } });
  }
  assert.deepEqual(downloaded, [
    { url: "image-url", aeskey: "image-key" },
    { url: "file-url", aeskey: "file-key" },
    { url: "video-url", aeskey: "video-key" },
  ]);
  assert.equal(prompts.length, 3);
  assert.match(prompts[0], /企业微信入站附件/);
  assert.match(prompts[0], /image:/);
  assert.match(prompts[1], /file:/);
  assert.match(prompts[2], /video:/);
});

test("link 消息把标题、描述和 URL 交给 Codex", async () => {
  const handlers = new Map();
  let prompt;
  const client = {
    on(event, handler) { handlers.set(event, handler); },
    async replyStream() {},
  };
  const runner = { async run(value) { prompt = value; return { text: "已读取链接" }; } };
  const sessions = { get() { return undefined; }, async set() {} };
  const config = {
    projectRoot: "/tmp",
    artifactMaxFiles: 1,
    artifactMaxFileBytes: 1,
    artifactMaxTotalBytes: 1,
    inboundMediaMaxFiles: 1,
    inboundMediaMaxFileBytes: 100,
    inboundMediaMaxTotalBytes: 100,
    maxReplyChars: 2_000,
  };
  registerMessageHandlers({ client, runner, sessions, config, identityMap: testIdentityMap, agentPool: testAgentPool, logger: { info() {}, error() {} } });
  await handlers.get("message.link")({ body: {
    msgid: "link-1",
    msgtype: "link",
    from: { userid: "user-1" },
    link: { title: "文档", description: "说明", url: "https://example.com/doc" },
  } });
  assert.match(prompt, /\[用户任务\]\n文档\n说明\nhttps:\/\/example\.com\/doc/);
});

test("普通回复中的读取依据路径不会被当作产出物发送", async () => {
  const handlers = new Map();
  const mediaUploads = [];
  const replies = [];
  const client = {
    on(event, handler) { handlers.set(event, handler); },
    async replyStream(_frame, _id, content, finish) { replies.push({ content, finish }); },
    async uploadMedia() { mediaUploads.push(true); return { media_id: "unexpected" }; },
    async replyMedia() { mediaUploads.push(true); },
  };
  const runner = {
    async run() {
      return { text: "读取依据：/Users/sunjingjun/agent-bootstrap/agents/ops-assistant.md" };
    },
  };
  const sessions = { get() { return undefined; }, async set() {} };
  const config = {
    projectRoot: "/tmp",
    artifactMaxFiles: 20,
    artifactMaxFileBytes: 1_000_000,
    artifactMaxTotalBytes: 2_000_000,
    inboundMediaMaxFiles: 1,
    inboundMediaMaxFileBytes: 1_000,
    inboundMediaMaxTotalBytes: 1_000,
    maxReplyChars: 2_000,
  };
  registerMessageHandlers({ client, runner, sessions, config, identityMap: testIdentityMap, agentPool: testAgentPool, logger: { info() {}, error() {} } });
  await handlers.get("message.text")({ body: {
    msgid: "no-artifact-1",
    msgtype: "text",
    from: { userid: "user-1" },
    text: { content: "请说明读取依据" },
  } });
  assert.equal(mediaUploads.length, 0);
  assert.match(replies.at(-1).content, /ops-assistant\.md/);
  assert.equal(replies.at(-1).finish, true);
});

test("能从企微请求和 Codex 结果识别本地产出文件", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-artifacts-"));
  const folder = path.join(root, "out");
  await fs.mkdir(folder);
  const file = path.join(folder, "result.txt");
  await fs.writeFile(file, "ok");
  assert.deepEqual(extractCandidatePaths(`请发送${file}`), [file]);
  const files = await resolveArtifacts({
    prompt: `请发送 ${folder}`,
    resultText: "已生成文件",
    limits: { maxFiles: 20, maxFileBytes: 100, maxTotalBytes: 1000 },
  });
  assert.deepEqual(files.map((item) => item.path), [file]);
  await fs.rm(root, { recursive: true, force: true });
});

test("不同常见文件格式都能被识别为候选产出物", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-format-fixtures-"));
  const formats = ["txt", "json", "csv", "md", "png", "jpg", "mp4", "xlsx", "pdf"];
  for (const extension of formats) await fs.writeFile(path.join(root, `result.${extension}`), "fixture");
  const files = await resolveArtifacts({
    prompt: `请发送 ${root}`,
    resultText: "",
    limits: { maxFiles: 20, maxFileBytes: 100, maxTotalBytes: 10_000 },
  });
  assert.deepEqual(files.map((item) => path.extname(item.path).slice(1)).sort(), [...formats].sort());
  await fs.rm(root, { recursive: true, force: true });
});

test("同一批并发会话都落盘，最后一次更新生效", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "session-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "sessions.json");
  const store = new SessionStore(file, 60_000);
  const writes = Array.from({ length: 40 }, (_, i) => store.set(String(i % 20), { piSessionId: String(i) }));
  const results = await Promise.allSettled(writes);
  assert.equal(results.filter(r => r.status === "rejected").length, 0);
  const fresh = new SessionStore(file, 60_000);
  await fresh.load();
  for (let i = 0; i < 20; i++) assert.equal(fresh.get(String(i)).piSessionId, String(i + 20));
});

test("保存失败后下次仍能保存", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "session-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, "data");
  await fs.writeFile(dir, "occupied");
  const store = new SessionStore(path.join(dir, "sessions.json"), 60_000);
  await assert.rejects(store.set("chat", { piSessionId: "first" }));
  await fs.unlink(dir);
  await store.set("chat", { piSessionId: "second" });
  assert.equal(JSON.parse(await fs.readFile(store.file, "utf8")).chat.piSessionId, "second");
});
