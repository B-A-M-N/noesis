import { defineConfig } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
// Private per-run fixture directory: no shared /tmp state between runs.
const e2eDataDir = mkdtempSync(join(tmpdir(), "noesis-e2e-"));
const masterKeyPath = join(e2eDataDir, "master.key");
writeFileSync(masterKeyPath, "e2e-master-key-32-characters-long!!", { mode: 0o600 });
const serverEntry = join(repoRoot, "apps", "server", "dist", "main.js");
const webRoot = join(repoRoot, "apps", "web", "dist");

export default defineConfig({
  testDir: ".",
  timeout: 60_000,
  retries: 0,
  workers: 1,
  fullyParallel: false,
  use: {
    baseURL: "http://127.0.0.1:8787",
    trace: "on-first-retry",
  },
  // Master key + data dir are created fresh per run above.
  webServer: {
    command: `node --enable-source-maps "${serverEntry}"`,
    url: "http://127.0.0.1:8787/api/v1/health",
    reuseExistingServer: false,
    timeout: 30_000,
    env: {
      NOESIS_DATA_DIR: e2eDataDir,
      NOESIS_MASTER_KEY: masterKeyPath,
      NOESIS_PORT: "8787",
      NOESIS_LOG_LEVEL: "error",
      NOESIS_WEB_ROOT: webRoot,
    },
  },
  projects: [
    {
      name: "desktop",
      use: { viewport: { width: 1280, height: 800 } },
    },
    {
      name: "mobile",
      use: { viewport: { width: 360, height: 740 } },
    },
  ],
});
