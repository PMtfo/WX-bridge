import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { enqueueCodexNotification, flushCodexNotifications, notificationQueueDir } from "../src/notification-queue.mjs";

test("通知队列按 session_id + turn_id 去重并在成功发送后删除", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-queue-"));
  const payload = { dedupKey: "session-1:turn-1", content: "完成" };
  const first = await enqueueCodexNotification({ bridgeRoot: root, payload });
  const second = await enqueueCodexNotification({ bridgeRoot: root, payload });
  assert.equal(first.queued, true);
  assert.equal(second.queued, false);
  const sent = [];
  assert.equal(await flushCodexNotifications({ bridgeRoot: root, send: async (item) => sent.push(item) }), 1);
  assert.deepEqual(sent, [payload]);
  assert.deepEqual(await fs.readdir(notificationQueueDir(root)), []);
  await fs.rm(root, { recursive: true, force: true });
});

test("通知发送失败时保留队列文件等待重试", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wecom-queue-retry-"));
  await enqueueCodexNotification({ bridgeRoot: root, payload: { content: "重试" } });
  assert.equal(await flushCodexNotifications({ bridgeRoot: root, send: async () => { throw new Error("offline"); }, logger: { error() {} } }), 0);
  assert.equal((await fs.readdir(notificationQueueDir(root))).length, 1);
  await fs.rm(root, { recursive: true, force: true });
});
