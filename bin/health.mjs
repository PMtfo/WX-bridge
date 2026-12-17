#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { executable, loadConfig } from "../src/config.mjs";

const config = loadConfig({ requireWeCom: false });
const checks = {
  bridge_root: fs.existsSync(config.bridgeRoot),
  codex_cli: executable(config.codexCli),
  project_root: fs.existsSync(config.projectRoot),
  codex_config: fs.existsSync(path.join(config.codexHome, "config.toml")),
  dry_run: config.dryRun,
};
const ok = checks.bridge_root && checks.codex_cli && checks.project_root && checks.codex_config;
console.log(JSON.stringify({ ok, checks }, null, 2));
if (!ok) process.exitCode = 1;
