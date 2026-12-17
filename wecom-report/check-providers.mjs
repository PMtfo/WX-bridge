#!/usr/bin/env node
/**
 * 探活 config.json 里声明的 provider 降级链。
 *
 * 每个 provider 发一次最小真实请求，确认 baseUrl + 鉴权头 + 模型名三者匹配。
 * 只读 auth.json 取 key，不打印 key。
 *
 * 用法：
 *   check-providers.mjs            # 探活 fallback 链
 *   check-providers.mjs --all      # 探活 providers 里的每一个
 *
 * 退出码：0 = 链上至少首选可用；1 = 配置错误；2 = 首选不可用。
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(HERE, "config.json");
const AUTH_PATH = join(homedir(), ".pi", "agent", "auth.json");
const TIMEOUT_MS = 60000;

function loadJson(p, label) {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch (err) {
    throw new Error(`读取 ${label} 失败 (${p}): ${err.message}`);
  }
}

function keyFor(auth, providerId) {
  const entry = auth[providerId];
  if (!entry || !entry.key) throw new Error(`auth.json 缺少 ${providerId} 的 key`);
  return entry.key;
}

function modelsOf(pcfg) {
  // 优先用实测可用的；没有就回退到声明的
  return pcfg.modelsVerified || pcfg.modelsDeclared || pcfg.models || [];
}

async function probe(providerId, pcfg, modelId, thinking, key) {
  const api = pcfg.api;
  let url, headers, body;

  if (api === "openai-responses") {
    url = `${pcfg.baseUrl.replace(/\/$/, "")}/responses`;
    headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
    body = { model: modelId, input: "reply with OK", stream: false };
    if (pcfg.supportsReasoningEffort && thinking && thinking !== "off") {
      body.reasoning = { effort: thinking };
    }
  } else if (api === "anthropic-messages") {
    url = `${pcfg.baseUrl.replace(/\/$/, "")}/v1/messages`;
    headers = {
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json",
    };
    body = { model: modelId, max_tokens: 16, messages: [{ role: "user", content: "reply with OK" }] };
  } else {
    throw new Error(`未知 api 类型: ${api}`);
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  const started = Date.now();
  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: ac.signal,
    });
    const raw = await res.text();
    const ms = Date.now() - started;
    if (!res.ok) {
      return { ok: false, detail: `HTTP ${res.status} ${raw.slice(0, 160)}`, ms };
    }
    // 备用 provider 默认走 SSE，非 JSON 也算通
    let reply = "";
    try {
      const d = JSON.parse(raw);
      if (api === "openai-responses") {
        for (const item of d.output || []) {
          for (const c of item.content || []) {
            if (c.type === "output_text") reply += c.text || "";
          }
        }
      } else {
        reply = (d.content || []).map((c) => c.text || "").join("");
      }
    } catch {
      reply = raw.startsWith("event:") ? "<SSE 流>" : "<非 JSON>";
    }
    return { ok: true, detail: `HTTP ${res.status} reply=${JSON.stringify(reply.trim().slice(0, 40))}`, ms };
  } catch (err) {
    return { ok: false, detail: `${err.name}: ${err.message}`, ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  let cfg, auth;
  try {
    cfg = loadJson(CONFIG_PATH, "config.json");
    auth = loadJson(AUTH_PATH, "auth.json");
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  const providers = cfg.providers || {};
  const all = process.argv.includes("--all");

  const targets = all
    ? Object.keys(providers).map((pid) => ({
        provider: pid,
        id: modelsOf(providers[pid])[0],
        thinking: providers[pid].supportsReasoningEffort ? "high" : undefined,
      }))
    : cfg.fallback || [];

  if (targets.length === 0) {
    console.error("config.json 里没有 fallback 链，也没有 providers");
    process.exit(1);
  }

  console.log(all ? "探活全部 provider：" : "探活降级链：");
  let firstOk = null;
  for (const [i, t] of targets.entries()) {
    const pcfg = providers[t.provider];
    if (!pcfg) {
      console.log(`  ${i + 1}. ${t.provider} — 配置缺失`);
      continue;
    }
    if (!modelsOf(pcfg).includes(t.id)) {
      console.log(`  ${i + 1}. ${t.provider} / ${t.id} — 模型不在该 provider 的可用清单里`);
      continue;
    }
    let key;
    try {
      key = keyFor(auth, t.provider);
    } catch (err) {
      console.log(`  ${i + 1}. ${t.provider} — ${err.message}`);
      continue;
    }
    const r = await probe(t.provider, pcfg, t.id, t.thinking, key);
    const mark = r.ok ? "✅" : "❌";
    const th = t.thinking ? ` thinking=${t.thinking}` : "";
    console.log(`  ${i + 1}. ${mark} ${t.provider} / ${t.id}${th} — ${r.detail} (${r.ms}ms)`);
    if (r.ok && firstOk === null) firstOk = i;
  }

  if (firstOk === null) {
    console.error("\n链上没有任何可用 provider");
    process.exit(2);
  }
  if (firstOk > 0) {
    console.log(`\n注意：首选不可用，实际会落到第 ${firstOk + 1} 项`);
    process.exit(2);
  }
  console.log("\n首选可用");
}

main();
