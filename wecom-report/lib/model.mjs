/**
 * 模型调用：按 config.json 的 fallback 链依次尝试，第一个成功即返回。
 *
 * 支持两种 API 形态：
 *   openai-responses     POST {baseUrl}/responses      Authorization: Bearer <key>
 *   anthropic-messages   POST {baseUrl}/v1/messages    x-api-key + anthropic-version
 *
 * 非流式（stream:false）——群聊回复一次性发出，不做打字机效果。
 */
import { loadProviderKey } from "./credentials.mjs";

const ANTHROPIC_VERSION = "2023-06-01";
/** 单跳超时。整条 fallback 链最坏 = 该值 × 链长，所以别设太大。 */
const REQUEST_TIMEOUT_MS = 45_000;
const MAX_OUTPUT_TOKENS = 2048;

/** 把 anthropic 的 thinking 档位映射为 budget_tokens */
const THINKING_BUDGET = { off: 0, minimal: 1024, low: 2048, medium: 4096, high: 8192, xhigh: 16384, max: 24576 };

/** 从 responses API 的 JSON 对象里抽文本 */
function extractOpenAiText(d) {
  if (typeof d?.output_text === "string" && d.output_text) return d.output_text;
  let text = "";
  if (Array.isArray(d?.output)) {
    for (const item of d.output) {
      if (item?.type !== "message") continue;
      for (const c of item.content || []) {
        if (typeof c?.text === "string") text += c.text;
      }
    }
  }
  return text;
}

/**
 * 解析 SSE 响应体。
 * 部分 provider（zhenguanyu-openai-backup）无视 stream:false，照样回 text/event-stream，
 * 直接 JSON.parse 会失败。优先取 response.completed 的完整对象，退化到累加 delta。
 */
function parseOpenAiSse(raw) {
  let delta = "";
  let finalText = "";
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    let ev;
    try {
      ev = JSON.parse(payload);
    } catch {
      continue;
    }
    if (ev.type === "response.output_text.delta" && typeof ev.delta === "string") {
      delta += ev.delta;
    } else if (ev.type === "response.completed" || ev.type === "response.incomplete") {
      const t = extractOpenAiText(ev.response);
      if (t) finalText = t;
    } else if (ev.type === "error" || ev.error) {
      throw new Error(`SSE 错误事件: ${JSON.stringify(ev.error ?? ev).slice(0, 200)}`);
    }
  }
  return (finalText || delta).trim();
}

async function callOpenAiResponses({ baseUrl, key, model, thinking, system, messages }) {
  const input = [];
  if (system) input.push({ role: "system", content: system });
  for (const m of messages) input.push({ role: m.role, content: m.content });

  const body = { model, input, stream: false, max_output_tokens: MAX_OUTPUT_TOKENS };
  if (thinking && thinking !== "off") body.reasoning = { effort: thinking };

  const res = await fetch(`${baseUrl}/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${raw.slice(0, 300)}`);

  const ctype = res.headers.get("content-type") || "";
  const looksSse = ctype.includes("text/event-stream") || /^\s*(event|data):/.test(raw);

  let text;
  if (looksSse) {
    text = parseOpenAiSse(raw);
  } else {
    let d;
    try {
      d = JSON.parse(raw);
    } catch {
      throw new Error(`响应既不是 JSON 也不是 SSE: ${raw.slice(0, 200)}`);
    }
    text = extractOpenAiText(d).trim();
  }

  if (!text) throw new Error(`响应里没有文本内容: ${raw.slice(0, 200)}`);
  return text;
}

async function callAnthropicMessages({ baseUrl, key, model, thinking, system, messages }) {
  const budget = THINKING_BUDGET[thinking] ?? 0;
  const body = {
    model,
    max_tokens: MAX_OUTPUT_TOKENS + (budget || 0),
    stream: false,
    messages: messages.map((m) => ({ role: m.role, content: m.content })),
  };
  if (system) body.system = system;
  if (budget > 0) body.thinking = { type: "enabled", budget_tokens: budget };

  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": key,
      "anthropic-version": ANTHROPIC_VERSION,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${raw.slice(0, 300)}`);

  let d;
  try {
    d = JSON.parse(raw);
  } catch {
    throw new Error(`响应非 JSON: ${raw.slice(0, 200)}`);
  }
  const text = (d.content || [])
    .filter((c) => c?.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("");
  if (!text.trim()) throw new Error(`响应里没有文本内容: ${raw.slice(0, 200)}`);
  return text.trim();
}

/**
 * 按 fallback 链调用模型。
 * @returns {Promise<{text: string, provider: string, model: string, attempts: Array}>}
 */
export async function askModel({ config, system, messages, logger }) {
  const chain = config.fallback?.length
    ? config.fallback
    : [{ provider: config.model?.provider, id: config.model?.id, thinking: config.model?.thinking }];

  const attempts = [];
  for (const link of chain) {
    const pcfg = config.providers?.[link.provider];
    if (!pcfg) {
      attempts.push({ provider: link.provider, ok: false, error: "config.providers 里没有这个 provider" });
      continue;
    }
    try {
      const key = loadProviderKey(link.provider);
      const args = {
        baseUrl: pcfg.baseUrl.replace(/\/+$/, ""),
        key,
        model: link.id,
        thinking: pcfg.supportsReasoningEffort ? link.thinking : undefined,
        system,
        messages,
      };
      const t0 = Date.now();
      const text =
        pcfg.api === "anthropic-messages" ? await callAnthropicMessages(args) : await callOpenAiResponses(args);
      const ms = Date.now() - t0;
      attempts.push({ provider: link.provider, model: link.id, ok: true, ms });
      logger?.info?.(`模型调用成功 ${link.provider}/${link.id} 耗时=${ms}ms`);
      return { text, provider: link.provider, model: link.id, attempts };
    } catch (err) {
      const msg = String(err?.message || err);
      attempts.push({ provider: link.provider, model: link.id, ok: false, error: msg });
      logger?.warn?.(`模型调用失败 ${link.provider}/${link.id}：${msg}`);
    }
  }
  const detail = attempts.map((a) => `${a.provider}/${a.model || "-"}: ${a.error}`).join(" | ");
  throw new Error(`fallback 链全部失败 → ${detail}`);
}
