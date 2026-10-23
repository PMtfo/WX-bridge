import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  buildPiArgs,
  parsePiTrigger,
  piRequested,
  piSessionIdFor,
  PiRunner,
  stripMentionPrefix,
} from "../src/pi-runner.mjs";

const OWNER = "woT4a8BgAA3Lq8aQPUWC_PX61sTG1mBg";

function piConfig(overrides = {}) {
  return {
    piEnabled: true,
    piAllowUserIds: [OWNER],
    piTriggerPrefixes: ["pi", "#pi", "/pi"],
    piDefaultForSingleChat: false,
    piModel: "X/model-deepseek-v4.1-flash",
    piThinking: "high",
    piSessionDir: path.join(os.tmpdir(), "pi-sessions"),
    piProjectRoot: os.tmpdir(),
    piTaskTimeoutMs: 10_000,
    piKillGraceMs: 100,
    maxConcurrent: 1,
    dryRun: false,
    ...overrides,
  };
}

test("触发词只认独立前缀", () => {
  assert.deepEqual(parsePiTrigger("pi 看一下日报"), { hit: true, prefix: "pi", question: "看一下日报" });
  assert.deepEqual(parsePiTrigger("#pi：查日志"), { hit: true, prefix: "#pi", question: "查日志" });
  assert.deepEqual(parsePiTrigger("pi看一下日报"), { hit: true, prefix: "pi", question: "看一下日报" });
  assert.equal(parsePiTrigger("pick 一下").hit, false);
  assert.equal(parsePiTrigger("api 说明").hit, false);
  assert.equal(parsePiTrigger("pipeline 挂了").hit, false);
  assert.equal(parsePiTrigger("看一下 pi 日志").hit, false);
});

test("群消息里的 @机器人 前缀会被剥离", () => {
  assert.equal(stripMentionPrefix("@Sun-codex pi 看日报"), "pi 看日报");
  assert.equal(stripMentionPrefix('<at userid="x">@Sun-codex</at> pi 看日报'), "pi 看日报");
  assert.equal(stripMentionPrefix("普通消息"), "普通消息");
});

test("路由：群聊需要前缀，单聊默认关闭", () => {
  const config = piConfig();
  assert.equal(piRequested({ text: "@Sun-codex pi 看日报", chattype: "group", userId: OWNER, config }).question, "看日报");
  assert.equal(piRequested({ text: "看日报", chattype: "group", userId: OWNER, config }).hit, false);
  assert.equal(piRequested({ text: "看日报", chattype: "single", userId: OWNER, config }).hit, false);
  assert.equal(
    piRequested({ text: "看日报", chattype: "single", userId: OWNER, config: piConfig({ piDefaultForSingleChat: true }) }).via,
    "single",
  );
});

test("路由：带附件不走 Pi，授权 fail-closed", () => {
  const config = piConfig();
  assert.equal(piRequested({ text: "pi 看这个文件", hasMedia: true, chattype: "group", userId: OWNER, config }).hit, false);

  assert.equal(piRequested({ text: "pi 看日报", chattype: "group", userId: OWNER, config }).authorized, true);
  assert.equal(piRequested({ text: "pi 看日报", chattype: "group", userId: "stranger", config }).authorized, false);
  assert.equal(
    piRequested({ text: "pi 看日报", chattype: "group", userId: OWNER, config: piConfig({ piAllowUserIds: [] }) }).authorized,
    false,
  );
  assert.equal(piRequested({ text: "pi 看日报", chattype: "group", userId: OWNER, config: piConfig({ piEnabled: false }) }).hit, false);
});

test("会话 id 稳定且按会话隔离", () => {
  assert.equal(piSessionIdFor("group:a:pi"), piSessionIdFor("group:a:pi"));
  assert.notEqual(piSessionIdFor("group:a:pi"), piSessionIdFor("single:b:pi"));
  assert.match(piSessionIdFor("group:a:pi"), /^wecom-[0-9a-f]{12}$/);
});

test("参数把问题放在 -- 之后", () => {
  const args = buildPiArgs({ prompt: "--help", sessionId: "wecom-x", config: piConfig() });
  const separator = args.indexOf("--");
  assert.ok(separator > 0);
  assert.equal(args[separator + 1], "--help");
  assert.equal(args[args.indexOf("--session-id") + 1], "wecom-x");
  assert.equal(args[args.indexOf("--mode") + 1], "json");
  assert.equal(args[args.indexOf("--model") + 1], "X/model-deepseek-v4.1-flash");
  assert.ok(args.includes("-p"));
});

async function makeFakeCli() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fake-pi-"));
  const file = path.join(dir, "cli.js");
  await fs.writeFile(
    file,
    `#!/usr/bin/env node
const prompt = process.argv[process.argv.length - 1];
const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
out({ type: "session", id: "fake" });
if (prompt.includes("fail")) {
  process.stderr.write("boom: provider 401\\n");
  process.exit(3);
}
if (prompt.includes("hang")) {
  setInterval(() => {}, 1000);
} else {
  out({ type: "turn_start" });
  out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "你" } });
  out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "好" } });
  out({ type: "tool_execution_start", toolName: "bash", args: { command: "date +%H:%M" } });
  out({ type: "tool_execution_end", toolName: "bash", isError: false, result: { content: [{ type: "text", text: "13:08" }] } });
  out({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "你好，13:08" }] }] });
  process.exit(0);
}
`,
  );
  return file;
}

test("PiRunner 解析事件流并回传进度", async () => {
  const cli = await makeFakeCli();
  const progress = [];
  const runner = new PiRunner(piConfig({ piCliPath: cli }), { info() {}, warn() {}, error() {} });
  const result = await runner.run("正常跑", "wecom-test", { onProgress: (text) => progress.push(text) });
  assert.equal(result.text, "你好，13:08");
  assert.equal(result.sessionId, "wecom-test");
  assert.ok(progress.length >= 1);
  // 进度帧按 1.5s 节流，这里只断言首帧结构，不依赖事件到达顺序
  assert.match(progress[0], /本机 Pi 执行中（[\d.]+s）/);
});

test("PiRunner 失败时携带 stderr 摘要", async () => {
  const cli = await makeFakeCli();
  const runner = new PiRunner(piConfig({ piCliPath: cli }), { info() {}, warn() {}, error() {} });
  await assert.rejects(runner.run("fail 一下", "wecom-test"), /退出码 3.*boom: provider 401/s);
});

test("PiRunner 超时会终止进程", async () => {
  const cli = await makeFakeCli();
  const runner = new PiRunner(piConfig({ piCliPath: cli, piTaskTimeoutMs: 300, piKillGraceMs: 50 }), {
    info() {},
    warn() {},
    error() {},
  });
  await assert.rejects(runner.run("hang 住", "wecom-test"), /超时/);
});

test("PiRunner dry-run 不启动进程", async () => {
  const runner = new PiRunner(piConfig({ dryRun: true }), { info() {}, warn() {}, error() {} });
  const result = await runner.run("看一下", "wecom-test");
  assert.match(result.text, /\[dry-run\]/);
  assert.match(result.text, /调用本机 Pi/);
});
