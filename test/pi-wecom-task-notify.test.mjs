import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// 被通知扩展是运行机上的本机文件，仓库不含副本：
// 优先读 PI_WECOM_NOTIFY_EXTENSION，其次回落到默认路径；找不到时跳过整组用例，
// 避免在没有该扩展的机器上让 npm test 直接失败。
const EXTENSION_PATH = process.env.PI_WECOM_NOTIFY_EXTENSION
  || path.join(os.homedir(), ".pi/agent/extensions/wecom-task-notify.js");
const { createWeComTaskNotifyExtension } = fs.existsSync(EXTENSION_PATH)
  ? await import(EXTENSION_PATH)
  : {};
const skipReason = createWeComTaskNotifyExtension ? false : `本机未安装 ${EXTENSION_PATH}`;
const testNotify = (name, fn) => test(name, { skip: skipReason }, fn);

function harness({ pending = false } = {}) {
  const handlers = new Map();
  const payloads = [];
  const pi = { on(name, handler) { handlers.set(name, handler); } };
  createWeComTaskNotifyExtension({
    notify(payload) { payloads.push(payload); },
    now: () => new Date("2026-09-07T12:00:00.000Z"),
    defer(callback) { callback(); },
  })(pi);
  const ctx = {
    hasPendingMessages: () => pending,
    isIdle: () => true,
    sessionManager: {
      getSessionId: () => "pi-session",
      getLeafId: () => "leaf-1",
      getSessionName: () => "Pi 企微同步",
    },
  };
  return { handlers, payloads, ctx };
}

testNotify("Pi settled 生成一次统一通知载荷", () => {
  const item = harness();
  item.handlers.get("before_agent_start")({ prompt: "接入 Pi 完成通知" });
  item.handlers.get("turn_end")({ message: {
    role: "assistant",
    id: "assistant-1",
    timestamp: "2026-09-07T12:05:00.000Z",
    content: [{ type: "text", text: "已完成。后续 todo：无" }],
  } });
  item.handlers.get("agent_settled")({}, item.ctx);
  item.handlers.get("agent_settled")({}, item.ctx);
  assert.equal(item.payloads.length, 1);
  assert.deepEqual(item.payloads[0], {
    source: "pi",
    session_id: "pi-session",
    turn_id: "assistant-1",
    prompt: "接入 Pi 完成通知",
    prompt_at: "2026-09-07T12:00:00.000Z",
    task_title: "Pi 企微同步",
    last_assistant_message: "已完成。后续 todo：无",
    completed_at: "2026-09-07T12:05:00.000Z",
  });
});

testNotify("有 pending 自动续写时等待最终 settled", () => {
  const item = harness({ pending: true });
  item.handlers.get("before_agent_start")({ prompt: "处理长任务" });
  item.handlers.get("turn_end")({ message: { role: "assistant", content: "处理中" } });
  item.handlers.get("agent_settled")({}, item.ctx);
  assert.equal(item.payloads.length, 0);
});

testNotify("pending 后进入下一轮仍会补发上一任务通知", () => {
  const handlers = new Map();
  const payloads = [];
  const deferred = [];
  let pending = true;
  createWeComTaskNotifyExtension({
    notify(payload) { payloads.push(payload); },
    now: () => new Date("2026-09-07T12:00:00.000Z"),
    defer(callback) { deferred.push(callback); },
  })({ on(name, handler) { handlers.set(name, handler); } });
  const ctx = {
    hasPendingMessages: () => pending,
    isIdle: () => true,
    sessionManager: {
      getSessionId: () => "session",
      getLeafId: () => "leaf",
      getSessionName: () => undefined,
    },
  };
  handlers.get("before_agent_start")({ prompt: "第一轮" });
  handlers.get("turn_end")({ message: { role: "assistant", id: "first", content: "第一轮完成" } });
  handlers.get("agent_settled")({}, ctx);
  deferred.shift()();
  assert.equal(payloads.length, 0);

  handlers.get("before_agent_start")({ prompt: "第二轮" });
  handlers.get("turn_end")({ message: { role: "assistant", id: "second", content: "第二轮完成" } });
  pending = false;
  handlers.get("agent_settled")({}, ctx);
  deferred.shift()();
  assert.deepEqual(payloads.map((item) => [item.prompt, item.turn_id]), [
    ["第一轮", "first"],
    ["第二轮", "second"],
  ]);
});

testNotify("新用户轮次启动即冲刷上一轮 settled 候选", () => {
  const handlers = new Map();
  const payloads = [];
  const deferred = [];
  createWeComTaskNotifyExtension({
    notify(payload) { payloads.push(payload); },
    now: () => new Date("2026-09-07T12:00:00.000Z"),
    defer(callback) { deferred.push(callback); },
  })({ on(name, handler) { handlers.set(name, handler); } });
  const ctx = {
    hasPendingMessages: () => true,
    isIdle: () => true,
    sessionManager: {
      getSessionId: () => "session",
      getLeafId: () => "leaf",
      getSessionName: () => undefined,
    },
  };
  handlers.get("before_agent_start")({ prompt: "第一轮" });
  handlers.get("turn_end")({ message: { role: "assistant", id: "first", content: "第一轮完成" } });
  handlers.get("agent_settled")({}, ctx);
  deferred.shift()();
  assert.equal(payloads.length, 0);

  handlers.get("before_agent_start")({ prompt: "第二轮" });
  assert.deepEqual(payloads.map((item) => [item.prompt, item.turn_id]), [["第一轮", "first"]]);
});

testNotify("自动续写提示不覆盖原始提问和时间", () => {
  const item = harness();
  item.handlers.get("before_agent_start")({ prompt: "原始用户问题" });
  item.handlers.get("before_agent_start")({ prompt: "上一轮回复没有正常结束（原因：length）。\n请继续" });
  item.handlers.get("turn_end")({ message: { role: "assistant", content: "最终完成" } });
  item.handlers.get("agent_settled")({}, item.ctx);
  assert.equal(item.payloads[0].prompt, "原始用户问题");
  assert.equal(item.payloads[0].prompt_at, "2026-09-07T12:00:00.000Z");
});

testNotify("延迟回调遇到下一真实轮次时最终不丢失任一通知", () => {
  const handlers = new Map();
  const payloads = [];
  const deferred = [];
  createWeComTaskNotifyExtension({
    notify(payload) { payloads.push(payload); },
    now: () => new Date("2026-09-07T12:00:00.000Z"),
    defer(callback) { deferred.push(callback); },
  })({ on(name, handler) { handlers.set(name, handler); } });
  const ctx = {
    hasPendingMessages: () => false,
    isIdle: () => true,
    sessionManager: {
      getSessionId: () => "session",
      getLeafId: () => "leaf",
      getSessionName: () => undefined,
    },
  };
  handlers.get("before_agent_start")({ prompt: "第一轮" });
  handlers.get("turn_end")({ message: { role: "assistant", id: "first", content: "第一轮完成" } });
  handlers.get("agent_settled")({}, ctx);
  handlers.get("before_agent_start")({ prompt: "第二轮" });
  deferred[0]();
  assert.deepEqual(payloads.map((item) => [item.prompt, item.turn_id]), [["第一轮", "first"]]);

  handlers.get("turn_end")({ message: { role: "assistant", id: "second", content: "第二轮完成" } });
  handlers.get("agent_settled")({}, ctx);
  deferred[1]();
  assert.deepEqual(payloads.map((item) => [item.prompt, item.turn_id]), [
    ["第一轮", "first"],
    ["第二轮", "second"],
  ]);
});

testNotify("非交互模式关闭 session 后 ctx stale 仍发送 settled 通知且不抛错", () => {
  const handlers = new Map();
  const payloads = [];
  const deferred = [];
  createWeComTaskNotifyExtension({
    notify(payload) { payloads.push(payload); },
    now: () => new Date("2026-09-07T12:00:00.000Z"),
    defer(callback) { deferred.push(callback); },
  })({ on(name, handler) { handlers.set(name, handler); } });
  const stale = new Error("This extension ctx is stale after session replacement or reload.");
  const ctx = {
    hasPendingMessages() { throw stale; },
    isIdle() { throw stale; },
    sessionManager: {
      getSessionId: () => "print-session",
      getLeafId: () => "print-leaf",
      getSessionName: () => "Pi 非交互验收",
    },
  };

  handlers.get("before_agent_start")({ prompt: "非交互任务" });
  handlers.get("turn_end")({ message: {
    role: "assistant",
    id: "print-final",
    content: "非交互任务已完成。后续 todo：无",
  } });
  handlers.get("agent_settled")({}, ctx);

  assert.doesNotThrow(() => deferred.shift()());
  assert.deepEqual(payloads.map((item) => [item.prompt, item.turn_id]), [
    ["非交互任务", "print-final"],
  ]);
});
