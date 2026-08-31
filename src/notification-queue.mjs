import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export function notificationQueueDir(bridgeRoot) {
  return path.join(bridgeRoot, "data", "codex-notifications");
}

export async function enqueueCodexNotification({ bridgeRoot, payload }) {
  const dir = notificationQueueDir(bridgeRoot);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const dedupKey = String(payload?.dedupKey || "").trim();
  const suffix = dedupKey
    ? crypto.createHash("sha256").update(dedupKey).digest("hex").slice(0, 24)
    : crypto.randomUUID();
  const filename = dedupKey ? `dedup-${suffix}.json` : `${Date.now()}-${process.pid}-${suffix}.json`;
  const destination = path.join(dir, filename);
  if (dedupKey) {
    try {
      await fs.access(destination);
      return { queued: false, destination };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const temporary = `${destination}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
  await fs.rename(temporary, destination);
  return { queued: true, destination };
}

export async function flushCodexNotifications({ bridgeRoot, send, logger = console }) {
  const dir = notificationQueueDir(bridgeRoot);
  let entries;
  try {
    entries = (await fs.readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }

  let delivered = 0;
  for (const entry of entries) {
    const filePath = path.join(dir, entry.name);
    try {
      const payload = JSON.parse(await fs.readFile(filePath, "utf8"));
      await send(payload);
      await fs.unlink(filePath);
      delivered += 1;
    } catch (error) {
      // 保留失败队列文件，下一轮继续重试，避免企微短暂断线造成通知丢失。
      logger.error(`Codex 通知队列发送失败：${entry.name}`, error);
    }
  }
  return delivered;
}
