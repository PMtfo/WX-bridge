import fs from "node:fs/promises";
import path from "node:path";

export class SessionStore {
  constructor(file, ttlMs) {
    this.file = file;
    this.ttlMs = ttlMs;
    this.sessions = new Map();
  }

  async load() {
    try {
      const data = JSON.parse(await fs.readFile(this.file, "utf8"));
      for (const [key, value] of Object.entries(data)) {
        if ((value?.codexSessionId || value?.piSessionId) && Date.now() - value.updatedAt <= this.ttlMs) {
          this.sessions.set(key, value);
        }
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  get(key) {
    const value = this.sessions.get(key);
    if (!value || Date.now() - value.updatedAt > this.ttlMs) {
      this.sessions.delete(key);
      return undefined;
    }
    return value;
  }

  async set(key, value) {
    this.sessions.set(key, { ...value, updatedAt: Date.now() });
    await this.flush();
  }

  async flush() {
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const data = Object.fromEntries(this.sessions.entries());
    const temp = `${this.file}.tmp-${process.pid}`;
    await fs.writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temp, this.file);
  }
}
