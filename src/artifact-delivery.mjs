import fs from "node:fs/promises";
import path from "node:path";

// 路径可能紧贴中文，例如“把/Users/...发给我”，不能要求前面必须是空格。
const ABSOLUTE_PATH = /((?:\/Users|\/private|\/tmp|\/var|\/Volumes)\/[^\s`"'<>）),。；;]+)/g;

function cleanPath(value) {
  return value.replace(/[。；;),）]+$/g, "");
}

export function extractCandidatePaths(...texts) {
  const paths = new Set();
  for (const text of texts) {
    const source = String(text || "");
    for (const match of source.matchAll(ABSOLUTE_PATH)) paths.add(cleanPath(match[1]));
  }
  return [...paths];
}

async function resolveExistingPath(candidate) {
  // 路径可能紧接中文描述；从右向左裁剪，取实际存在的最长路径。
  for (let end = candidate.length; end > 0; end -= 1) {
    const prefix = candidate.slice(0, end);
    try {
      await fs.stat(prefix);
      return prefix;
    } catch {
      // 继续裁剪尾部描述。
    }
  }
  return undefined;
}

async function collectFiles(candidate, limits, files, seen) {
  let stat;
  try {
    stat = await fs.stat(candidate);
  } catch {
    return;
  }
  if (stat.isFile()) {
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) return;
    if (stat.size > limits.maxFileBytes) throw new Error(`文件超过企业微信上传上限：${resolved}`);
    if (files.length >= limits.maxFiles) throw new Error(`文件数量超过单次发送上限：${limits.maxFiles}`);
    files.push({ path: resolved, size: stat.size });
    seen.add(resolved);
    return;
  }
  if (!stat.isDirectory()) return;
  const entries = (await fs.readdir(candidate, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    await collectFiles(path.join(candidate, entry.name), limits, files, seen);
  }
}

export async function resolveArtifacts({ prompt, resultText, limits }) {
  const files = [];
  const seen = new Set();
  for (const candidate of extractCandidatePaths(prompt, resultText)) {
    const existing = await resolveExistingPath(candidate);
    if (existing) await collectFiles(existing, limits, files, seen);
  }
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  if (totalBytes > limits.maxTotalBytes) {
    throw new Error(`本次文件总大小超过发送上限：${limits.maxTotalBytes} bytes`);
  }
  return files;
}

export async function deliverArtifacts({ client, frame, files, logger = console }) {
  const delivered = [];
  for (const file of files) {
    const buffer = await fs.readFile(file.path);
    const filename = path.basename(file.path);
    const uploaded = await client.uploadMedia(buffer, { type: "file", filename });
    await client.replyMedia(frame, "file", uploaded.media_id);
    delivered.push({ path: file.path, filename, mediaId: uploaded.media_id });
    logger.info(`文件已发送：${file.path}`);
  }
  return delivered;
}
