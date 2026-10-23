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
    piDefaultForSingleChat: false,
    ...overrides,
  };
}

function makeHarness({ piRunner, config = makeConfig() } = {}) {
  const handlers = new Map();
  const replies = [];
  const codexCalls = [];
  const piCalls = [];
  const client = {
    on(event, handler) { handlers.set(event, handler); },
    async replyStream(_frame, _streamId, content, finish) { replies.push({ content, finish }); },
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
  const sessions = { get() { return undefined; }, async set() {} };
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

function textFrame(content, { chattype = "group", userid = OWNER } = {}) {
  return {
    body: {
      msgid: `m-${Math.random()}`,
      chattype,
      chatid: chattype === "group" ? "group-1" : undefined,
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
  assert.match(replies.at(-1).content, /pi 后面要跟具体问题/);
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

test("带附件的 pi 前缀消息不走 Pi", async () => {
  const { handlers, piCalls } = makeHarness();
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
  assert.equal(piCalls.length, 0);
});

test("没有注入 piRunner 时行为不变", async () => {
  const { handlers, replies, piCalls } = makeHarness({ piRunner: null });
  await handlers.get("message.text")(textFrame("pi 看下产物"));
  assert.equal(piCalls.length, 0);
  assert.match(replies.at(-1).content, /Codex 结果/);
});
