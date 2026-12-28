#!/usr/bin/env node
/**
 * Playwright launcher: owns the single private fixture directory for one e2e
 * run and passes its exact path to every process (webServer + workers) via
 * the environment. Config modules are evaluated per process, so a directory
 * created inside playwright.config.ts would differ between them — the
 * launcher is the one place that creates it.
 *
 * Cleans up only that directory, in finally, including on assertion failure.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const dataDir = mkdtempSync(join(tmpdir(), "noesis-e2e-"));
const masterKeyPath = join(dataDir, "master.key");
writeFileSync(masterKeyPath, "e2e-master-key-32-characters-long!!", { mode: 0o600 });

// Default to a DEDICATED e2e port, NOT 8787: 8787 is the live server's
// port, and the e2e webServer (spawned by playwright with this env)
// both fights it for the bind and — worse — its teardown sweeps have
// repeatedly SIGTERM'd the live server (three exit-143s on 2026-12-27).
// Set NOESIS_E2E_PORT explicitly to override.
const port = process.env.NOESIS_E2E_PORT ?? "8799";
const env = {
  ...process.env,
  NOESIS_E2E_DATA_DIR: dataDir,
  NOESIS_E2E_MASTER_KEY: masterKeyPath,
  NOESIS_E2E_PORT: port,
};

const args = process.argv.slice(2).length > 0 ? process.argv.slice(2) : [];
let result;
try {
  result = spawnSync("npx", ["playwright", "test", "--config", "tests/e2e/playwright.config.ts", ...args], {
    stdio: "inherit",
    env,
  });
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}
process.exitCode = result?.status ?? 1;
