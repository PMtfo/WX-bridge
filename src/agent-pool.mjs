import fs from "node:fs/promises";

function normalize(value) {
  return String(value || "").trim().toLocaleLowerCase();
}

export async function loadAgentPool(filePath) {
  const raw = await fs.readFile(filePath, "utf8");
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed.members) || !parsed.routing?.default) {
    throw new Error(`agent 池配置格式错误：${filePath}`);
  }
  return parsed;
}

export function resolveAgent(text, pool) {
  const source = normalize(text);
  const rules = Array.isArray(pool?.routing?.rules) ? pool.routing.rules : [];
  for (const rule of rules) {
    const alias = (rule.mentions || [])
      .filter(Boolean)
      .sort((a, b) => String(b).length - String(a).length)
      .find((item) => source.includes(normalize(item)));
    if (alias) {
      const member = pool.members.find((item) => item.id === rule.target);
      return member ? { ...member, matchedAlias: alias, reason: rule.reason } : undefined;
    }
  }
  return pool.members.find((item) => item.id === pool.routing.default);
}

export function formatAgentPoolContext({ pool, content }) {
  const target = resolveAgent(content, pool);
  const lines = ["[本机 Agent 池路由]"];
  lines.push(`默认编排者：${pool.orchestrator}`);
  if (!target) {
    lines.push("未找到有效路由目标，保持默认 Sun-codex。");
    return lines.join("\n");
  }
  lines.push(`本条任务目标：${target.displayName}（id=${target.id}）`);
  lines.push(`入口：${target.transport}${target.mcpServer ? ` / ${target.mcpServer}` : ""}`);
  lines.push(`能力模式：${target.capabilityMode || "full"}`);
  if (target.matchedAlias) lines.push(`命中别名：${target.matchedAlias}`);
  if (target.reason) lines.push(`路由原因：${target.reason}`);
  if (target.status === "bound_readonly") {
    lines.push("注意：该 MCP 当前是只读桥；不要宣称已向 WorkBuddy 发送任务或完成写入。");
  }
  return lines.join("\n");
}
