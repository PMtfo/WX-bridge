/**
 * 读取 wecom-cli 的加密凭据（~/.config/wecom/credentials.enc）。
 *
 * 格式（实测 wecom-cli 1.x）：
 *   .encryption_key  base64 的 32 字节 AES-256 密钥
 *   credentials.enc  nonce(12B) || ciphertext || tag(16B)，AES-256-GCM
 *   明文 JSON：{ bot: { id, secret, create_time }, token }
 *
 * 只读，不写回。凭据值不打印。
 */
import { readFileSync } from "node:fs";
import { createDecipheriv } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

const WECOM_DIR = join(homedir(), ".config", "wecom");
const NONCE_LEN = 12;
const TAG_LEN = 16;

export function loadBotCredentials() {
  let key, blob;
  try {
    key = Buffer.from(readFileSync(join(WECOM_DIR, ".encryption_key"), "utf8").trim(), "base64");
    blob = readFileSync(join(WECOM_DIR, "credentials.enc"));
  } catch (err) {
    throw new Error(`读取 wecom 凭据失败（${WECOM_DIR}）：${err.message}`);
  }
  if (key.length !== 32) throw new Error(`加密密钥长度异常：${key.length}，期望 32`);
  if (blob.length < NONCE_LEN + TAG_LEN + 2) throw new Error("credentials.enc 过短，可能已损坏");

  const nonce = blob.subarray(0, NONCE_LEN);
  const ct = blob.subarray(NONCE_LEN, blob.length - TAG_LEN);
  const tag = blob.subarray(blob.length - TAG_LEN);

  let plain;
  try {
    const d = createDecipheriv("aes-256-gcm", key, nonce);
    d.setAuthTag(tag);
    plain = Buffer.concat([d.update(ct), d.final()]).toString("utf8");
  } catch (err) {
    throw new Error(`凭据解密失败（密钥不匹配或文件损坏）：${err.message}`);
  }

  let obj;
  try {
    obj = JSON.parse(plain);
  } catch {
    throw new Error("凭据明文不是合法 JSON");
  }
  const id = obj?.bot?.id;
  const secret = obj?.bot?.secret;
  if (!id || !secret) throw new Error("凭据里缺少 bot.id 或 bot.secret");
  return { botId: String(id), botSecret: String(secret) };
}

/** 读取 pi 的 provider api key（~/.pi/agent/auth.json） */
export function loadProviderKey(providerId) {
  const p = join(homedir(), ".pi", "agent", "auth.json");
  let d;
  try {
    d = JSON.parse(readFileSync(p, "utf8"));
  } catch (err) {
    throw new Error(`读取 ${p} 失败：${err.message}`);
  }
  const key = d?.[providerId]?.key;
  if (!key) throw new Error(`auth.json 里没有 ${providerId}.key`);
  return String(key);
}
