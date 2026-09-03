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
    { payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "text", text: "完成桥接测试，后续 Todo：无" }] } } },
    { payload: { type: "item_completed", item: { type: "AgentMessage", content: [{ type: "text", text: "测试已完成" }] } } },
    { payload: { type: "task_complete", thread_id: "session-fixture", turn_id: "turn-1", last_agent_message: "测试已完成", completed_at: "2026-08-31T14:00:00.000Z" } },
  ];
  await fs.writeFile(transcript, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
  return { root, transcript };
}

function run(payload, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, "--dry-run"], {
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

test("完成通知 dry-run 生成固定模板并识别无 Todo", async () => {
  const item = await fixture();
  const result = await run({ session_id: "session-fixture", transcript_path: item.transcript }, { root: item.root });
  assert.equal(result.code, 0);
  const output = JSON.parse(result.stdout);
  assert.equal(output.dryRun, true);
  assert.match(output.content, /时间：2026-08-31 22:00/);
  assert.match(output.content, /任务：完成桥接测试/);
  assert.doesNotMatch(output.content, /任务：.*后续 Todo/u);
  assert.match(output.content, /任务状态：已完成/);
  assert.match(output.content, /后续 Todo：无/);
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
  assert.match(output.content, /任务：验证 Stop Hook/);
  assert.match(output.content, /任务状态：已完成/);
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
  assert.match(output.content, /后续 Todo：无/);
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
