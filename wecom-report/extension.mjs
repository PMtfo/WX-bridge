/**
 * pi 扩展：任务结束后把工作情况同步到企业微信群。
 *
 * 做两件事：
 *   1. 注册 `wecom_report` 工具，模型用它按固定格式发报告。
 *   2. 订阅 `agent_settled`，如果这一轮没调用过该工具，只在终端提示，不代替模型判断状态。
 *
 * 不自动生成报告内容：任务状态（成功/部分成功/失败/部分失败）和后续 todo
 * 需要模型判断，脚本猜出来的必然是错的。所以这里只提供通道和提醒。
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SENDER = join(HERE, "send-report.mjs");
const CONFIG_PATH = join(HERE, "config.json");

const STATUS_ENUM = ["success", "partial_success", "failed", "partial_failed"];

export default function wecomReport(pi) {
  let reportedThisRun = false;
  let sawUserTurn = false;

  pi.on("agent_start", () => {
    reportedThisRun = false;
    sawUserTurn = true;
  });

  pi.registerTool({
    name: "wecom_report",
    description:
      "任务结束后把工作情况同步到企业微信群「Sun Agenthub」。每个任务收尾时调用一次。" +
      "status 取值：success=完全完成；partial_success=当前任务完成但有后续 todo；" +
      "failed=完全没完成；partial_failed=有阻塞点需要解决。" +
      "若某个 todo 需要用户授权，把该项的 needs_auth 设为 true 并在 auth_hint 写明要授权什么。",
    parameters: {
      type: "object",
      properties: {
        asked_at: {
          type: "string",
          description: "用户提问的时间。ISO 8601 或可读文本；不确定就留空，会用当前时间。",
        },
        task: {
          type: "string",
          description: "任务名称，引用 codex 或 pi 的问题标题（用户原话的概括，不要自己改写主题）。",
        },
        status: {
          type: "string",
          enum: STATUS_ENUM,
          description: "任务状态。",
        },
        source: {
          type: "string",
          enum: ["pi", "codex"],
          description: "汇报来源：在 pi 里跑就填 pi，在 codex 里跑就填 codex。缺省 pi。",
        },
        summary: {
          type: "array",
          description:
            "任务摘要，每条一行，说清实际做了什么、确认了什么。直陈事实，不写套话。",
          items: { type: "string" },
        },
        todos: {
          type: "array",
          description: "后续 todo，下一步做什么。没有就传空数组。",
          items: {
            type: "object",
            properties: {
              text: { type: "string", description: "todo 内容" },
              needs_auth: { type: "boolean", description: "是否需要用户额外授权" },
              auth_hint: { type: "string", description: "需要授权时，说明要授权什么" },
            },
            required: ["text"],
          },
        },
      },
      required: ["task", "status"],
    },
    async execute(params) {
      try {
        const out = execFileSync(process.execPath, [SENDER, "--json", JSON.stringify(params)], {
          encoding: "utf8",
          timeout: 40000,
        });
        reportedThisRun = true;
        return { output: out.trim() || "已同步到企业微信群" };
      } catch (err) {
        const stderr = (err.stderr || "").toString().trim();
        return {
          output: `同步失败：${stderr || err.message}`,
          isError: true,
        };
      }
    },
  });

  pi.on("agent_settled", () => {
    if (!sawUserTurn || reportedThisRun) return;
    let enabled = true;
    try {
      enabled = JSON.parse(readFileSync(CONFIG_PATH, "utf8")).enabled !== false;
    } catch {
      return;
    }
    if (!enabled) return;
    // 只提示，不自动发。状态判断必须来自模型。
    try {
      pi.log?.(
        "[wecom-report] 本轮未调用 wecom_report，群里没有同步。若这是一个完整任务，请补一次。",
      );
    } catch {
      /* 提示失败不影响主流程 */
    }
    sawUserTurn = false;
  });
}
