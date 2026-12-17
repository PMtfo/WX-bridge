import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { codexPath, executable } from "../src/config.mjs";

test("explicit path wins, including invalid overrides", () => {
  assert.equal(codexPath({ CODEX_CLI_PATH: "/missing/codex" }), "/missing/codex");
  assert.equal(executable(os.tmpdir()), false);
  assert.equal(executable(process.execPath), true);
});

test("health exit status matches JSON for a configured and a missing CLI", t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "bridge health "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "config.toml"), "");
  for (const [cli, ok] of [[process.execPath, true], [path.join(dir, "missing"), false]]) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("../bin/health.mjs", import.meta.url))], {
      env: { CODEX_HOME: dir, CODEX_PROJECT_ROOT: dir, CODEX_CLI_PATH: cli },
      encoding: "utf8",
    });
    assert.equal(result.status, ok ? 0 : 1);
    assert.equal(JSON.parse(result.stdout).ok, ok);
  }
});
