import { spawn } from "node:child_process";

function parseJsonLines(output) {
  let lastMessage = "";
  let sessionId;
  let eventError;
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (event.type === "thread.started" && event.thread_id) sessionId = event.thread_id;
      if (event.type === "item.completed" && event.item?.type === "error") {
        eventError = event.item.message || "Codex 返回错误事件";
      }
      if (event.type === "item.completed" && event.item?.type === "agent_message") {
        lastMessage = event.item.text || event.item.content || lastMessage;
      }
      if (event.type === "turn.completed" && event.last_message) lastMessage = event.last_message;
    } catch {
      // 非 JSON 行保留到 fallback 文本，不把异常静默成成功。
    }
  }
  return { lastMessage, sessionId, eventError };
}

export class CodexRunner {
  constructor(config, logger = console) {
    this.config = config;
    this.logger = logger;
    this.active = 0;
    this.waiters = [];
  }

  async run(prompt, previousSessionId, options = {}) {
    await this.acquire();
    try {
      return await this.runOne(prompt, previousSessionId, options);
    } finally {
      this.release();
    }
  }

  async acquire() {
    if (this.active < this.config.maxConcurrent) {
      this.active += 1;
      return;
    }
    await new Promise((resolve) => this.waiters.push(resolve));
    this.active += 1;
  }

  release() {
    this.active -= 1;
    this.waiters.shift()?.();
  }

  async runOne(prompt, previousSessionId, options = {}) {
    const projectRoot = options.projectRoot || this.config.projectRoot;
    if (this.config.dryRun) {
      return { text: `[dry-run] 将在 ${projectRoot} 调用 Codex：${prompt}`, sessionId: previousSessionId };
    }
    // `resume` 的参数面与普通 `exec` 不同：工作目录和 sandbox 必须放在顶层。
    const globalArgs = [
      "--ask-for-approval", this.config.codexApproval,
      "--model", this.config.codexModel,
      "--config", `model_reasoning_effort=${this.config.codexReasoningEffort}`,
      "--config", `service_tier=${this.config.codexServiceTier}`,
      "--cd", projectRoot,
      "--sandbox", this.config.codexSandbox,
    ];
    const args = previousSessionId
      ? [...globalArgs, "exec", "resume", "--json"]
      : [...globalArgs, "exec", "--json"];
    if (this.config.skipGitRepoCheck) args.push("--skip-git-repo-check");
    if (previousSessionId) args.push(previousSessionId);
    args.push(prompt);
    const env = { ...process.env, CODEX_HOME: this.config.codexHome };
    return new Promise((resolve, reject) => {
      const child = spawn(this.config.codexCli, args, { cwd: projectRoot, env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        reject(new Error(`Codex 执行超时（${this.config.taskTimeoutMs}ms）`));
      }, this.config.taskTimeoutMs);
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("error", (error) => { clearTimeout(timer); reject(error); });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        const parsed = parseJsonLines(stdout);
        if (code !== 0) {
          const detail = stderr.trim() || parsed.lastMessage || `exit=${code} signal=${signal || "none"}`;
          reject(new Error(`Codex 执行失败：${detail.slice(0, 4_000)}`));
          return;
        }
        if (parsed.eventError && !parsed.lastMessage) {
          reject(new Error(`Codex 返回错误：${parsed.eventError}`));
          return;
        }
        if (parsed.eventError) this.logger.warn(`Codex warning：${parsed.eventError}`);
        resolve({
          text: parsed.lastMessage || stdout.trim() || "Codex 未返回文本结果。",
          sessionId: parsed.sessionId || previousSessionId,
          model: this.config.codexModel,
          reasoningEffort: this.config.codexReasoningEffort,
        });
      });
    });
  }
}
