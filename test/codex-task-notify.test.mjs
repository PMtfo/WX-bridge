import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawn } from "node:child_process";

const script = path.resolve("bin/codex-task-notify.mjs");

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-notify-"));
  const transcript = path.join(root, "rollout.jsonl");
  const events = [
    { timestamp: "2026-08-31T13:45:00.000Z", payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "text", text: "完成桥接测试，后续 Todo：无" }] } } },
    { payload: { type: "item_completed", item: { type: "AgentMessage", content: [{ type: "text", text: "测试已完成" }] } } },
    { payload: { type: "task_complete", thread_id: "session-fixture", turn_id: "turn-1", last_agent_message: "测试已完成", completed_at: "2026-08-31T14:00:00.000Z" } },
  ];
  await fs.writeFile(transcript, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
  return { root, transcript };
}

function run(payload, extraEnv = {}, options = {}) {
  return new Promise((resolve, reject) => {
    const args = options.dryRun === false ? [script] : [script, "--dry-run"];
    const child = spawn(process.execPath, args, {
      env: { ...process.env, WECOM_NOTIFY_RECEIPT_DIR: path.join(extraEnv.root || os.tmpdir(), "receipts"), ...extraEnv },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

test("纯文本模板标明 Pi 来源、包含摘要数组并使用上海时区秒级时间", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-notify-plain-format-"));
  const result = await run({
    source: "pi",
    session_id: "plain-format",
    turn_id: "plain-format-turn",
    prompt: "调整企业微信通知格式",
    prompt_at: "2026-09-07T07:12:42.000Z",
    task_title: "企业微信通知改为纯文本紧凑排版",
    task_status: "部分成功",
    task_summary: ["内容改为**纯文本**", "字段之间无空行", "[说明](https://example.com)", "\\<at>\\<title>sun-main\\</title>\\</at>"],
    detail: "CLI 仍走 markdown 通道",
    task_todo: ["重启 Pi", "等待结构化 mention 能力"],
    last_assistant_message: "格式调整已完成。",
  }, { root });
  assert.equal(result.code, 0);
  assert.equal(JSON.parse(result.stdout).content, [
    "🟡 部分成功 · [pi]",
    "",
    "时间：2026/09/07 15:12:42",
    "任务：企业微信通知改为纯文本紧凑排版",
    "",
    "任务摘要",
    "・内容改为纯文本",
    "・字段之间无空行",
    "・说明（https://example.com）",
    "・CLI 仍走 markdown 通道",
    "",
    "后续 todo",
    "・重启 Pi",
    "・等待结构化 mention 能力",
  ].join("\n"));
  const content = JSON.parse(result.stdout).content;
  assert.doesNotMatch(content, /任务名称：|任务状态：|任务摘要：|后续 todo：/u);
  assert.doesNotMatch(content, /\*\*|^#{1,6}\s|\[[^\]]+\]\([^)]+\)|\\[<>]|<\/?(?:at|title)>/mu);
  await fs.rm(root, { recursive: true, force: true });
});

test("未显式提供摘要时保留最终回复的多行纯文本结构", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-notify-derived-summary-"));
  const result = await run({
    source: "pi",
    session_id: "derived-summary",
    turn_id: "derived-summary-turn",
    prompt: "调整通知格式",
    prompt_at: "2026-09-07T07:12:42.000Z",
    last_assistant_message: "已完成以下工作：\n- 修改通知格式\n- 验证发送通道\n后续 todo：无",
  }, { root });
  const content = JSON.parse(result.stdout).content;
  assert.match(content, /^✅ 成功 · \[pi\]/u);
  assert.match(content, /任务摘要\n・已完成以下工作：\n・修改通知格式\n・验证发送通道\n\n后续 todo/u);
  await fs.rm(root, { recursive: true, force: true });
});

test("完成通知 dry-run 生成固定模板并识别无 Todo", async () => {
  const item = await fixture();
  const result = await run({ session_id: "session-fixture", transcript_path: item.transcript }, { root: item.root });
  assert.equal(result.code, 0);
  const output = JSON.parse(result.stdout);
  assert.equal(output.dryRun, true);
  assert.match(output.content, /^✅ 成功 · \[codex\]/u);
  assert.match(output.content, /时间：2026\/08\/31 21:45:00/);
  assert.match(output.content, /任务：完成桥接测试/);
  assert.doesNotMatch(output.content, /任务：.*后续 Todo/u);
  assert.match(output.content, /后续 todo\n・无/);
  await fs.rm(item.root, { recursive: true, force: true });
});

test("缺少 task_complete 时安全跳过", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-notify-empty-"));
  const transcript = path.join(root, "rollout.jsonl");
  await fs.writeFile(transcript, JSON.stringify({ payload: { type: "item_completed" } }));
  const result = await run({ session_id: "session-empty", transcript_path: transcript }, { root });
  assert.equal(result.code, 0);
  assert.equal(JSON.parse(result.stdout).skipped, "未找到 task_complete");
  await fs.rm(root, { recursive: true, force: true });
});

test("Stop Hook 直接提供 last_assistant_message 时仍能发送通知", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-notify-stop-"));
  const transcript = path.join(root, "rollout.jsonl");
  await fs.writeFile(transcript, JSON.stringify({ payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "text", text: "验证 Stop Hook" }] } } }));
  const result = await run({ session_id: "session-stop", turn_id: "turn-stop", transcript_path: transcript, last_assistant_message: "已完成，后续 Todo：无" }, { root });
  assert.equal(result.code, 0);
  const output = JSON.parse(result.stdout);
  assert.equal(output.dryRun, true);
  assert.match(output.content, /^✅ 成功 · \[codex\]/u);
  assert.match(output.content, /任务：验证 Stop Hook/);
  await fs.rm(root, { recursive: true, force: true });
});

test("现行 Codex transcript 从最后一条真实用户消息提取任务名", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-notify-current-codex-transcript-"));
  const transcript = path.join(root, "rollout.jsonl");
  const events = [
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions\n整段注入规则" }] } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "主流的 agent 工具有哪些" }] } },
  ];
  await fs.writeFile(transcript, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
  const result = await run({
    session_id: "current-codex-session",
    turn_id: "current-codex-turn",
    transcript_path: transcript,
    last_assistant_message: "已完成工具清单整理。后续 todo：无",
  }, { root });
  assert.equal(result.code, 0);
  const content = JSON.parse(result.stdout).content;
  assert.match(content, /任务：主流的 agent 工具有哪些/u);
  assert.doesNotMatch(content, /本机 Codex 任务|AGENTS\.md instructions|注入规则/u);
  await fs.rm(root, { recursive: true, force: true });
});

test("当前 Stop 载荷优先于 transcript 中上一轮 completion", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-notify-current-stop-"));
  const transcript = path.join(root, "rollout.jsonl");
  const events = [
    { timestamp: "2026-09-07T11:00:00.000Z", payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "text", text: "第一轮任务" }] } } },
    { payload: { type: "task_complete", thread_id: "same-session", turn_id: "old-turn", last_agent_message: "上一轮失败，后续 todo：重试", completed_at: "2026-09-07T11:05:00.000Z" } },
    { timestamp: "2026-09-07T12:00:00.000Z", payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "text", text: "第二轮任务，后续 todo：无" }] } } },
  ];
  await fs.writeFile(transcript, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
  const result = await run({
    session_id: "same-session",
    turn_id: "current-turn",
    transcript_path: transcript,
    last_assistant_message: "第二轮已完成。后续 todo：无",
  }, { root });
  assert.equal(result.code, 0);
  const content = JSON.parse(result.stdout).content;
  assert.match(content, /^✅ 成功 · \[codex\]/u);
  assert.match(content, /任务：第二轮任务/);
  assert.doesNotMatch(content, /上一轮失败|重试/u);
  await fs.rm(root, { recursive: true, force: true });
});

test("当前 turn 缺少 completion 时不回退上一轮 transcript completion", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-notify-turn-correlation-"));
  const transcript = path.join(root, "rollout.jsonl");
  await fs.writeFile(transcript, JSON.stringify({ payload: {
    type: "task_complete", thread_id: "same-session", turn_id: "old-turn",
    last_agent_message: "上一轮已完成。后续 todo：无",
  } }));
  const result = await run({
    session_id: "same-session", turn_id: "current-turn", transcript_path: transcript,
    prompt: "当前轮次",
  }, { root });
  assert.equal(JSON.parse(result.stdout).skipped, "未找到 task_complete");
  await fs.rm(root, { recursive: true, force: true });
});

test("当前 Stop prompt 优先于 stale transcript 用户消息", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-notify-prompt-precedence-"));
  const transcript = path.join(root, "rollout.jsonl");
  await fs.writeFile(transcript, JSON.stringify({ payload: {
    type: "item_completed", item: { type: "UserMessage", content: [{ type: "text", text: "上一轮任务" }] },
  } }));
  const result = await run({
    session_id: "same-session", turn_id: "current-turn", transcript_path: transcript,
    prompt: "当前轮任务", last_assistant_message: "当前轮已完成。后续 todo：无",
  }, { root });
  const content = JSON.parse(result.stdout).content;
  assert.match(content, /任务：当前轮任务/u);
  assert.doesNotMatch(content, /上一轮任务/u);
  await fs.rm(root, { recursive: true, force: true });
});

test("任务名称提炼实际请求，不包含附件声明和临时路径", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-notify-title-"));
  const transcript = path.join(root, "rollout.jsonl");
  const prompt = `Automation: 项目数据周报-结课补齐\n后续 Todo：仅回查 queryId=24441881\n\n# Files mentioned by the user:\n\n## codex-clipboard.png: /var/folders/example/codex-clipboard.png\n\n<app-context>附件元数据</app-context>\n\n## My request:\n还是不太对不是@，还是文本`;
  const events = [
    { payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "text", text: prompt }] } } },
    { payload: { type: "task_complete", thread_id: "session-title", turn_id: "turn-title", last_agent_message: "已修复企微 @大圣 仍显示为普通文本的问题。", completed_at: "2026-08-31T11:27:00.000Z" } },
  ];
  await fs.writeFile(transcript, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
  const result = await run({ session_id: "session-title", transcript_path: transcript }, { root });
  assert.equal(result.code, 0);
  const output = JSON.parse(result.stdout);
  assert.match(output.content, /任务：修复企微 @大圣 显示为普通文本的问题/);
  assert.doesNotMatch(output.content, /Files mentioned|codex-clipboard|\/var\/folders|My request/u);
  assert.match(output.content, /后续 todo\n・无/);
  assert.doesNotMatch(output.content, /24441881/u);
  await fs.rm(root, { recursive: true, force: true });
});

test("用户粘贴旧通知纠错时，任务名称只总结最后的修正请求", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-notify-correction-"));
  const transcript = path.join(root, "rollout.jsonl");
  const prompt = `时间：2026-08-31 19:27\n任务：# Files mentioned by the user: ## codex-clipboard.png: /var/folders/example.png\n任务状态：失败/已阻塞\n后续 Todo：仅回查 queryId=24441881\n\n你这个任务名称不能这么乱写，需要总结`;
  const events = [
    { payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "text", text: prompt }] } } },
    { payload: { type: "task_complete", thread_id: "session-correction", turn_id: "turn-correction", last_agent_message: "已优化任务名称生成规则。", completed_at: "2026-08-31T11:27:00.000Z" } },
  ];
  await fs.writeFile(transcript, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
  const result = await run({ session_id: "session-correction", transcript_path: transcript }, { root });
  assert.equal(result.code, 0);
  const output = JSON.parse(result.stdout);
  assert.match(output.content, /任务：优化企微任务通知名称总结/);
  assert.doesNotMatch(output.content, /codex-clipboard|\/var\/folders|24441881/u);
  await fs.rm(root, { recursive: true, force: true });
});

test("Pi 直接载荷引用提问时间和会话标题", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-notify-pi-"));
  const result = await run({
    source: "pi",
    session_id: "pi-session",
    turn_id: "pi-turn-1",
    prompt: "安装并验证企业微信 CLI",
    prompt_at: "2026-09-07T11:20:00.000Z",
    task_title: "企业微信 CLI 安装",
    last_assistant_message: "已安装并完成验证。后续 todo：无",
    completed_at: "2026-09-07T11:25:00.000Z",
  }, { root });
  assert.equal(result.code, 0);
  const output = JSON.parse(result.stdout);
  assert.match(output.content, /^✅ 成功 · \[pi\]/u);
  assert.match(output.content, /时间：2026\/09\/07 19:20:00/);
  assert.match(output.content, /任务：企业微信 CLI 安装/);
  assert.match(output.content, /后续 todo\n・无/);
  await fs.rm(root, { recursive: true, force: true });
});

test("四种任务状态按完成度、后续工作和阻塞分类", async () => {
  const cases = [
    ["成功", "任务已完全完成。", "无"],
    ["部分成功", "当前任务已完成，后续还要配置定时运行。", "配置定时运行"],
    ["失败", "任务完全没完成。", "重新执行任务"],
    ["部分失败", "已完成安装，但有权限阻塞，需要管理员授权。", "请管理员授权后继续验证"],
  ];
  for (const [expected, message, todo] of cases) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-notify-status-"));
    const result = await run({
      source: "pi",
      session_id: `pi-${expected}`,
      turn_id: `turn-${expected}`,
      prompt: "执行状态分类测试",
      prompt_at: "2026-09-07T12:00:00.000Z",
      last_assistant_message: `${message}\n后续 todo：${todo}`,
    }, { root });
    assert.equal(result.code, 0);
    assert.match(JSON.parse(result.stdout).content, new RegExp(`^.+ ${expected} · \\[pi\\]`));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("动态匹配目标群且相同 turn 只发送一次", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-notify-send-"));
  const cli = path.join(root, "fake-wecom-cli.mjs");
  const calls = path.join(root, "calls.jsonl");
  await fs.writeFile(cli, `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_WECOM_CALLS, JSON.stringify(args) + "\\n");
if (args.join(" ").includes("sessions list")) {
  process.stdout.write(JSON.stringify({ sessions: [
    { chat_name: "其他群", chat_id: "internal-other" },
    { chat_name: "Sun Agenthub", chat_id: "internal-target" }
  ] }));
} else {
  process.stdout.write(JSON.stringify({ ok: true }));
}
`);
  await fs.chmod(cli, 0o700);
  const payload = {
    source: "pi",
    session_id: "pi-dedupe",
    turn_id: "turn-dedupe",
    prompt: "发送动态群通知",
    prompt_at: "2026-09-07T12:00:00.000Z",
    last_assistant_message: "任务已完全完成。后续 todo：无",
  };
  const env = {
    root,
    WECOM_CLI_PATH: cli,
    FAKE_WECOM_CALLS: calls,
    WECOM_NOTIFY_VERBOSE: "1",
  };
  const first = await run(payload, env, { dryRun: false });
  const second = await run(payload, env, { dryRun: false });
  assert.equal(first.code, 0);
  assert.equal(JSON.parse(first.stdout).sent, true);
  assert.equal(JSON.parse(second.stdout).skipped, "已通知");

  const invocations = (await fs.readFile(calls, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(invocations.length, 2);
  assert.deepEqual(invocations[0], ["message", "aibot", "sessions", "list"]);
  const sendPayload = JSON.parse(invocations[1].at(-1));
  assert.equal(sendPayload.chat_id, "internal-target");
  assert.equal(sendPayload.msg_type, "markdown");
  assert.equal(sendPayload.markdown.content.includes("*"), false);
  const receipts = await fs.readdir(path.join(root, "receipts"));
  const receipt = await fs.readFile(path.join(root, "receipts", receipts[0]), "utf8");
  assert.doesNotMatch(receipt, /internal-target|chat_id/u);
  await fs.rm(root, { recursive: true, force: true });
});

test("并发 notifier 对同一 turn 只发送一次", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-notify-concurrent-"));
  const cli = path.join(root, "fake-wecom-cli.mjs");
  const calls = path.join(root, "calls.jsonl");
  await fs.writeFile(cli, `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_WECOM_CALLS, JSON.stringify(args) + "\\n");
if (args.join(" ").includes("sessions list")) {
  process.stdout.write(JSON.stringify({ sessions: [{ chat_name: "Sun Agenthub", chat_id: "internal-target" }] }));
} else {
  await new Promise((resolve) => setTimeout(resolve, 200));
  process.stdout.write(JSON.stringify({ ok: true }));
}
`);
  await fs.chmod(cli, 0o700);
  const payload = {
    source: "pi", session_id: "pi-concurrent", turn_id: "turn-concurrent",
    prompt: "并发去重", prompt_at: "2026-09-07T12:00:00.000Z",
    last_assistant_message: "任务已完成。后续 todo：无",
  };
  const env = { root, WECOM_CLI_PATH: cli, FAKE_WECOM_CALLS: calls, WECOM_NOTIFY_VERBOSE: "1" };
  const results = await Promise.all([
    run(payload, env, { dryRun: false }),
    run(payload, env, { dryRun: false }),
  ]);
  assert.deepEqual(results.map((item) => item.code), [0, 0]);
  const outputs = results.map((item) => JSON.parse(item.stdout));
  assert.equal(outputs.filter((item) => item.sent).length, 1);
  assert.equal(outputs.filter((item) => item.skipped === "已通知" || item.skipped === "通知处理中").length, 1);
  const invocations = (await fs.readFile(calls, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(invocations.filter((args) => args.includes("send")).length, 1);
  await fs.rm(root, { recursive: true, force: true });
});

test("并发持锁者明确失败时等待者接管发送", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-notify-takeover-"));
  const cli = path.join(root, "fake-wecom-cli.mjs");
  const calls = path.join(root, "calls.jsonl");
  await fs.writeFile(cli, `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_WECOM_CALLS, JSON.stringify(args) + "\\n");
if (args.join(" ").includes("sessions list")) {
  process.stdout.write(JSON.stringify({ sessions: [{ chat_name: "Sun Agenthub", chat_id: "internal-target" }] }));
} else {
  const sends = fs.readFileSync(process.env.FAKE_WECOM_CALLS, "utf8").split("\\n")
    .filter((line) => line.includes('"send"')).length;
  if (sends === 1) process.exit(9);
  process.stdout.write(JSON.stringify({ ok: true }));
}
`);
  await fs.chmod(cli, 0o700);
  const payload = {
    source: "pi", session_id: "pi-takeover", turn_id: "turn-takeover",
    prompt: "并发失败接管", last_assistant_message: "任务已完成。后续 todo：无",
  };
  const errorLog = path.join(root, "errors.jsonl");
  const env = {
    root, WECOM_CLI_PATH: cli, FAKE_WECOM_CALLS: calls,
    WECOM_NOTIFY_VERBOSE: "1", WECOM_NOTIFY_LOCK_WAIT_MS: "3000",
    WECOM_NOTIFY_ERROR_LOG: errorLog,
  };
  const results = await Promise.all([
    run(payload, env, { dryRun: false }),
    run(payload, env, { dryRun: false }),
  ]);
  assert.deepEqual(results.map((item) => item.code), [0, 0]);
  assert.equal(results.filter((item) => item.stdout && JSON.parse(item.stdout).sent).length, 1);
  const invocations = (await fs.readFile(calls, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(invocations.filter((args) => args.includes("send")).length, 2);
  await fs.rm(root, { recursive: true, force: true });
});

test("发送成功但回执提交失败时保留锁避免重复发送", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-notify-receipt-fail-"));
  const cli = path.join(root, "fake-wecom-cli.mjs");
  const calls = path.join(root, "calls.jsonl");
  await fs.writeFile(cli, `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_WECOM_CALLS, JSON.stringify(args) + "\\n");
if (args.join(" ").includes("sessions list")) {
  process.stdout.write(JSON.stringify({ sessions: [{ chat_name: "Sun Agenthub", chat_id: "internal-target" }] }));
} else {
  const lock = fs.readdirSync(process.env.WECOM_NOTIFY_RECEIPT_DIR).find((name) => name.endsWith(".lock"));
  fs.mkdirSync(path.join(process.env.WECOM_NOTIFY_RECEIPT_DIR, lock.replace(/\\.lock$/, ".json")));
  process.stdout.write(JSON.stringify({ ok: true }));
}
`);
  await fs.chmod(cli, 0o700);
  const payload = {
    source: "pi", session_id: "pi-receipt-fail", turn_id: "turn-receipt-fail",
    prompt: "回执提交失败", last_assistant_message: "任务已完成。后续 todo：无",
  };
  const env = {
    root, WECOM_CLI_PATH: cli, FAKE_WECOM_CALLS: calls,
    WECOM_NOTIFY_VERBOSE: "1", WECOM_NOTIFY_LOCK_WAIT_MS: "100",
    WECOM_NOTIFY_ERROR_LOG: path.join(root, "notify-errors.jsonl"),
  };
  const first = await run(payload, env, { dryRun: false });
  const second = await run(payload, env, { dryRun: false });
  assert.equal(first.code, 0);
  assert.equal(JSON.parse(second.stdout).skipped, "通知处理中");
  const invocations = (await fs.readFile(calls, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(invocations.filter((args) => args.includes("send")).length, 1);
  const names = await fs.readdir(path.join(root, "receipts"));
  assert.equal(names.filter((name) => name.endsWith(".lock")).length, 1);
  await fs.rm(root, { recursive: true, force: true });
});

test("发送失败只写错误日志且不改变主任务退出码", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-notify-fail-open-"));
  const cli = path.join(root, "fake-wecom-cli.mjs");
  const errorLog = path.join(root, "notify-errors.jsonl");
  await fs.writeFile(cli, `#!/usr/bin/env node
process.stderr.write("simulated CLI failure");
process.exit(9);
`);
  await fs.chmod(cli, 0o700);
  const result = await run({
    source: "pi",
    session_id: "pi-fail-open",
    turn_id: "turn-fail-open",
    prompt: "验证通知失败不影响任务",
    prompt_at: "2026-09-07T12:00:00.000Z",
    last_assistant_message: "主任务已完成。后续 todo：无",
  }, {
    root,
    WECOM_CLI_PATH: cli,
    WECOM_NOTIFY_ERROR_LOG: errorLog,
    WECOM_NOTIFY_VERBOSE: "1",
  }, { dryRun: false });
  assert.equal(result.code, 0);
  assert.match(result.stderr, /通知失败，已记录/u);
  const logged = await fs.readFile(errorLog, "utf8");
  assert.match(logged, /simulated CLI failure/u);
  assert.doesNotMatch(logged, /chat_id|internal-target/u);
  await fs.rm(root, { recursive: true, force: true });
});

test("send 阶段回显内部会话标识时错误日志仍脱敏", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-notify-redaction-"));
  const cli = path.join(root, "fake-wecom-cli.mjs");
  const errorLog = path.join(root, "notify-errors.jsonl");
  await fs.writeFile(cli, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.join(" ").includes("sessions list")) {
  process.stdout.write(JSON.stringify({ sessions: [{ chat_name: "Sun Agenthub", chat_id: "secret-chat-id" }] }));
} else {
  process.stderr.write(args.at(-1));
  process.exit(7);
}
`);
  await fs.chmod(cli, 0o700);
  const result = await run({
    source: "pi", session_id: "pi-redact", turn_id: "turn-redact",
    prompt: "验证日志脱敏", last_assistant_message: "已完成。后续 todo：无",
  }, {
    root, WECOM_CLI_PATH: cli, WECOM_NOTIFY_ERROR_LOG: errorLog, WECOM_NOTIFY_VERBOSE: "1",
  }, { dryRun: false });
  assert.equal(result.code, 0);
  const logged = await fs.readFile(errorLog, "utf8");
  assert.doesNotMatch(logged, /secret-chat-id|chat_id/u);
  await fs.rm(root, { recursive: true, force: true });
});

test("CLI 超时被终止并保持 fail-open", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-notify-timeout-"));
  const cli = path.join(root, "fake-wecom-cli.mjs");
  const errorLog = path.join(root, "notify-errors.jsonl");
  await fs.writeFile(cli, `#!/usr/bin/env node
setInterval(() => {}, 1000);
`);
  await fs.chmod(cli, 0o700);
  const started = Date.now();
  const result = await run({
    source: "pi", session_id: "pi-timeout", turn_id: "turn-timeout",
    prompt: "验证 CLI 超时", last_assistant_message: "已完成。后续 todo：无",
  }, {
    root, WECOM_CLI_PATH: cli, WECOM_NOTIFY_ERROR_LOG: errorLog,
    WECOM_NOTIFY_CLI_TIMEOUT_MS: "100", WECOM_NOTIFY_VERBOSE: "1",
  }, { dryRun: false });
  assert.equal(result.code, 0);
  assert.ok(Date.now() - started < 3000);
  assert.match(await fs.readFile(errorLog, "utf8"), /超时/u);
  await fs.rm(root, { recursive: true, force: true });
});

test("消息发送超时视为结果不确定并保留锁", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-notify-send-timeout-"));
  const cli = path.join(root, "fake-wecom-cli.mjs");
  const calls = path.join(root, "calls.jsonl");
  await fs.writeFile(cli, `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_WECOM_CALLS, JSON.stringify(args) + "\\n");
if (args.join(" ").includes("sessions list")) {
  process.stdout.write(JSON.stringify({ sessions: [{ chat_name: "Sun Agenthub", chat_id: "internal-target" }] }));
} else {
  setInterval(() => {}, 1000);
}
`);
  await fs.chmod(cli, 0o700);
  const payload = {
    source: "pi", session_id: "pi-send-timeout", turn_id: "turn-send-timeout",
    prompt: "验证发送结果不确定", last_assistant_message: "已完成。后续 todo：无",
  };
  const errorLog = path.join(root, "errors.jsonl");
  const env = {
    root, WECOM_CLI_PATH: cli, FAKE_WECOM_CALLS: calls,
    WECOM_NOTIFY_CLI_TIMEOUT_MS: "1500", WECOM_NOTIFY_LOCK_WAIT_MS: "100",
    WECOM_NOTIFY_VERBOSE: "1", WECOM_NOTIFY_ERROR_LOG: errorLog,
  };
  const first = await run(payload, env, { dryRun: false });
  const afterFirst = await fs.readdir(path.join(root, "receipts"));
  assert.equal(afterFirst.filter((name) => name.endsWith(".lock")).length, 1, `after first: ${afterFirst.join(",")}; ${first.stderr}`);
  const second = await run(payload, env, { dryRun: false });
  assert.equal(first.code, 0);
  assert.equal(second.code, 0, second.stderr || first.stderr);
  assert.ok(second.stdout, `second stdout empty; first stderr=${first.stderr}; second stderr=${second.stderr}`);
  assert.equal(JSON.parse(second.stdout).skipped, "通知处理中");
  const invocations = (await fs.readFile(calls, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(invocations.filter((args) => args.includes("send")).length, 1);
  await fs.rm(root, { recursive: true, force: true });
});

test("状态推断识别已解决和否定错误语义", async () => {
  for (const message of [
    "权限问题已解决，任务已完成。",
    "没有错误，测试通过。",
    "未报错，验证通过。",
    "并非失败，任务已完成。",
    "权限不足已修复，任务已完成。",
  ]) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-notify-negation-"));
    const result = await run({
      source: "pi", session_id: `pi-${message}`, turn_id: `turn-${message}`,
      prompt: "验证状态推断", last_assistant_message: `${message} 后续 todo：无`,
    }, { root });
    assert.equal(result.code, 0);
    assert.match(JSON.parse(result.stdout).content, /^✅ 成功 · \[pi\]/u);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("坏 transcript 不阻止当前 Stop 载荷生成通知", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-notify-missing-transcript-"));
  const result = await run({
    source: "codex", session_id: "missing-transcript", turn_id: "current-turn",
    transcript_path: path.join(root, "does-not-exist.jsonl"),
    prompt: "直接使用当前 Stop 载荷",
    prompt_at: "2026-09-07T12:00:00.000Z",
    last_assistant_message: "任务已完成。后续 todo：无",
  }, { root });
  assert.equal(result.code, 0);
  const content = JSON.parse(result.stdout).content;
  assert.match(content, /^✅ 成功 · \[codex\]/u);
  assert.match(content, /任务：直接使用当前 Stop 载荷/u);
  await fs.rm(root, { recursive: true, force: true });
});

test("显式状态和授权 TODO 优先于文本推断", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-notify-explicit-"));
  const result = await run({
    source: "pi",
    session_id: "pi-explicit",
    turn_id: "turn-explicit",
    prompt: "连接受保护服务",
    prompt_at: "2026-09-07T12:00:00.000Z",
    task_status: "部分失败",
    task_todo: "需要管理员授予服务访问权限后重试",
    last_assistant_message: "连接配置已写入。",
  }, { root });
  assert.equal(result.code, 0);
  const content = JSON.parse(result.stdout).content;
  assert.match(content, /^🟠 部分失败 · \[pi\]/u);
  assert.match(content, /后续 todo\n・需要管理员授予服务访问权限后重试/);
  await fs.rm(root, { recursive: true, force: true });
});
