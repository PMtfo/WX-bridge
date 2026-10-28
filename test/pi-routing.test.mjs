import assert from "node:assert/strict";
import os from "node:os";
import test from "node:test";

import { registerMessageHandlers } from "../src/message-handler.mjs";

const OWNER = "woT4a8BgAA3Lq8aQPUWC_PX61sTG1mBg";

const testIdentityMap = {
  identities: [
    { id: "self", displayName: "我", aliases: ["孙京君"], type: "user", status: "bound", target: { kind: "current_sender" } },
  ],
};

const testAgentPool = {
  orchestrator: "sun-codex",
  members: [{ id: "sun-codex", displayName: "Sun-codex", transport: "local_codex_cli", status: "bound" }],
  routing: { default: "sun-codex", rules: [] },
};

function makeConfig(overrides = {}) {
  return {
    projectRoot: os.tmpdir(),
    maxReplyChars: 2_000,
    artifactMaxFiles: 1,
    artifactMaxFileBytes: 100,
    artifactMaxTotalBytes: 100,
    inboundMediaMaxFiles: 1,
    inboundMediaMaxFileBytes: 100,
    inboundMediaMaxTotalBytes: 100,
    piEnabled: true,
    piAllowUserIds: [OWNER],
    piTriggerPrefixes: ["pi", "#pi", "/pi"],
    codexTriggerPrefixes: ["codex", "#codex", "/codex"],
    piDefaultChatIds: [],
    piDefaultForSingleChat: false,
    piDefaultForGroup: false,
    ...overrides,
  };
}

function makeHarness({ piRunner, config = makeConfig(), sessions: sessionStore } = {}) {
  const handlers = new Map();
  const replies = [];
  const codexCalls = [];
  const piCalls = [];
  const client = {
    on(event, handler) { handlers.set(event, handler); },
    async replyStream(_frame, _streamId, content, finish) { replies.push({ content, finish }); },
    async downloadFile() { return { buffer: Buffer.from("fake-image"), filename: "shot.png" }; },
    async uploadMedia() { return { media_id: "m-1" }; },
    async replyMedia() {},
    async replyWelcome() {},
  };
  const runner = {
    async run(prompt, sessionId) {
      codexCalls.push({ prompt, sessionId });
      return { text: "Codex 结果", sessionId: "codex-session" };
    },
  };
  const effectivePiRunner = piRunner === undefined
    ? {
      async run(prompt, sessionId, options) {
        piCalls.push({ prompt, sessionId });
        options?.onProgress?.("本机 Pi 执行中（0.1s）");
        return { text: `Pi 结果：${prompt}`, sessionId };
      },
    }
    : piRunner;
  const sessions = sessionStore || { get() { return undefined; }, async set() {} };
  registerMessageHandlers({
    client,
    runner,
    piRunner: effectivePiRunner,
    sessions,
    config,
    identityMap: testIdentityMap,
    agentPool: testAgentPool,
    logger: { info() {}, warn() {}, error() {} },
  });
  return { handlers, replies, codexCalls, piCalls };
}

function textFrame(content, { chattype = "group", userid = OWNER, chatid } = {}) {
  return {
    body: {
      msgid: `m-${Math.random()}`,
      chattype,
      chatid: chatid ?? (chattype === "group" ? "group-1" : undefined),
      msgtype: "text",
      from: { userid },
      text: { content },
    },
  };
}

test("群聊 @ + pi 前缀：走本机 Pi，不走 Codex", async () => {
  const { handlers, replies, codexCalls, piCalls } = makeHarness();
  await handlers.get("message.text")(textFrame("@Sun-codex pi 看下今天产物"));

  assert.equal(piCalls.length, 1);
  assert.equal(piCalls[0].prompt, "看下今天产物");
  assert.equal(codexCalls.length, 0);
  assert.ok(replies.some((reply) => /正在调用本机 Pi/.test(reply.content) && reply.finish === false));
  assert.match(replies.at(-1).content, /Pi 结果：看下今天产物/);
  assert.equal(replies.at(-1).finish, true);
});

test("群聊不带前缀：仍然走 Codex", async () => {
  const { handlers, replies, codexCalls, piCalls } = makeHarness();
  await handlers.get("message.text")(textFrame("看下今天产物"));
  assert.equal(piCalls.length, 0);
  assert.equal(codexCalls.length, 1);
  assert.match(replies.at(-1).content, /Codex 结果/);
});

test("未授权账号发 pi 前缀会被拒绝，不启动 Pi", async () => {
  const { handlers, replies, piCalls } = makeHarness();
  await handlers.get("message.text")(textFrame("pi 删掉产物", { userid: "stranger" }));
  assert.equal(piCalls.length, 0);
  assert.match(replies.at(-1).content, /只对授权账号开放/);
  assert.equal(replies.at(-1).finish, true);
});

test("pi 后面没有问题时回用法提示", async () => {
  const { handlers, replies, piCalls } = makeHarness();
  await handlers.get("message.text")(textFrame("pi"));
  assert.equal(piCalls.length, 0);
  assert.match(replies.at(-1).content, /没读到任务内容/);
});

test("群聊默认走 Pi：@机器人 不带前缀也能建联 Pi", async () => {
  const { handlers, replies, piCalls, codexCalls } = makeHarness({
    config: makeConfig({ piDefaultForGroup: true }),
  });
  await handlers.get("message.text")(textFrame("@Sun-codexh 看下今天产物"));
  assert.equal(piCalls.length, 1);
  assert.equal(piCalls[0].prompt, "看下今天产物");
  assert.equal(codexCalls.length, 0);
  assert.match(replies.at(-1).content, /Pi 结果：看下今天产物/);
});

test("只有 PI_DEFAULT_CHAT_IDS 列出的群默认走 Pi", async () => {
  const config = makeConfig({ piDefaultChatIds: ["agenthub-chatid"] });
  const hit = makeHarness({ config });
  await hit.handlers.get("message.text")(textFrame("看下今天产物", { chatid: "agenthub-chatid" }));
  assert.equal(hit.piCalls.length, 1);
  assert.equal(hit.codexCalls.length, 0);

  const miss = makeHarness({ config });
  await miss.handlers.get("message.text")(textFrame("看下今天产物", { chatid: "other-group" }));
  assert.equal(miss.piCalls.length, 0);
  assert.equal(miss.codexCalls.length, 1);
});

test("群聊默认 Pi 时，codex 前缀仍能强制交回 Codex", async () => {
  const { handlers, replies, piCalls, codexCalls } = makeHarness({
    config: makeConfig({ piDefaultForGroup: true }),
  });
  await handlers.get("message.text")(textFrame("@Sun-codexh codex 看下今天产物"));
  assert.equal(piCalls.length, 0);
  assert.equal(codexCalls.length, 1);
  assert.match(codexCalls[0].prompt, /看下今天产物/);
  assert.doesNotMatch(codexCalls[0].prompt, /^@/);
  assert.match(replies.at(-1).content, /Codex 结果/);
});

test("单聊默认开启后，无前缀也走本机 Pi", async () => {
  const { handlers, replies, piCalls, codexCalls } = makeHarness({
    config: makeConfig({ piDefaultForSingleChat: true }),
  });
  await handlers.get("message.text")(textFrame("看下今天产物", { chattype: "single" }));
  assert.equal(piCalls.length, 1);
  assert.equal(codexCalls.length, 0);
  assert.match(replies.at(-1).content, /Pi 结果：看下今天产物/);
});

test("纯问候开新 pi 会话，不顺着上一个任务上下文回答", async () => {
  const seen = [];
  const { handlers } = makeHarness({
    config: makeConfig({ piDefaultForGroup: true }),
    piRunner: {
      async run(prompt, sessionId) {
        seen.push({ prompt, sessionId });
        return { text: "好的", sessionId };
      },
    },
    sessions: {
      get(key) { return key.endsWith(":pi") ? { piSessionId: "wecom-oldtask" } : undefined; },
      async set() {},
    },
  });
  await handlers.get("message.text")(textFrame("@Sun-PH 你好", { chatid: "group-1" }));
  assert.equal(seen.length, 1);
  assert.notEqual(seen[0].sessionId, "wecom-oldtask");
  assert.match(seen[0].sessionId, /^wecom-[0-9a-f]{12}$/);
});

test("非问候任务续接原 pi 会话", async () => {
  const seen = [];
  const { handlers } = makeHarness({
    config: makeConfig({ piDefaultForGroup: true }),
    piRunner: {
      async run(prompt, sessionId) {
        seen.push({ prompt, sessionId });
        return { text: "好的", sessionId };
      },
    },
    sessions: {
      get(key) { return key.endsWith(":pi") ? { piSessionId: "wecom-oldtask" } : undefined; },
      async set() {},
    },
  });
  await handlers.get("message.text")(textFrame("@Sun-PH 看下当前目录", { chatid: "group-1" }));
  assert.equal(seen[0].sessionId, "wecom-oldtask");
});

test("带附件的消息也走 Pi，附件本地路径写进 prompt", async () => {
  const { handlers, piCalls, codexCalls } = makeHarness({
    config: makeConfig({ piDefaultForGroup: true }),
  });
  await handlers.get("message.image")({
    body: {
      msgid: "img-1",
      chattype: "group",
      chatid: "group-1",
      msgtype: "image",
      from: { userid: OWNER },
      image: { url: "https://example.com/x", aeskey: "k" },
    },
  });
  assert.equal(codexCalls.length, 0);
  assert.equal(piCalls.length, 1);
  assert.match(piCalls[0].prompt, /请读取我发送的企微附件/);
  assert.match(piCalls[0].prompt, /\[企微入站附件\]/);
  assert.match(piCalls[0].prompt, /image: .*\.wecom-inbox\/img-1\/shot-1\.png/);
});

test("附件 + 文字：原文与附件路径一起交给 Pi", async () => {
  const { handlers, piCalls } = makeHarness({
    config: makeConfig({ piDefaultForGroup: true }),
  });
  await handlers.get("message.text")(textFrame("@Sun-codexh 这个图里有什么", { chatid: "group-1" }));
  assert.equal(piCalls[0].prompt, "这个图里有什么");
});

test("没有注入 piRunner 时行为不变", async () => {
  const { handlers, replies, piCalls } = makeHarness({ piRunner: null });
  await handlers.get("message.text")(textFrame("pi 看下产物"));
  assert.equal(piCalls.length, 0);
  assert.match(replies.at(-1).content, /Codex 结果/);
});
