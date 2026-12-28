import { defineConfig, type PlaywrightTestOptions } from "@playwright/test";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
// ONE private fixture directory for the whole run, created by the launcher
// (scripts/e2e-launch.mjs) and handed to every process via the environment:
//   NOESIS_E2E_DATA_DIR      — server data dir; holds the issued setup-secret
//   NOESIS_E2E_MASTER_KEY    — master key path (outside the data volume)
//   NOESIS_E2E_PORT          — deterministic per-run port
// Workers read the secret path from use.e2eDataDir (project config), which
// IS propagated; webServer.env is not.
const e2eDataDir = process.env.NOESIS_E2E_DATA_DIR;
const masterKeyPath = process.env.NOESIS_E2E_MASTER_KEY;
// Match scripts/e2e-launch.mjs: dedicated e2e port, never 8787 (the live
// server). Direct `playwright test` runs are already refused below for
// missing fixture env; this default only matters when launched via the
// script without an explicit NOESIS_E2E_PORT.
const e2ePort = Number(process.env.NOESIS_E2E_PORT ?? "8842");
if (!e2eDataDir || !masterKeyPath) {
  throw new Error("Run e2e tests through scripts/e2e-launch.mjs so the fixture directory and port are shared across webServer and workers");
}
const serverEntry = join(repoRoot, "apps", "server", "dist", "main.js");
const webRoot = join(repoRoot, "apps", "web", "dist");

export default defineConfig({
  testDir: ".",
  timeout: 60_000,
  // Local runs are deterministic (full suite green repeatedly); GitHub
  // runners are shared and slow — a stub-provider SSE turn occasionally
  // misses its window. One CI retry absorbs that without masking real
  // regressions (a genuine break fails both attempts).
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  fullyParallel: false,
  use: {
    baseURL: `http://127.0.0.1:${e2ePort}`,
    trace: "on-first-retry",
    // Custom key: workers read it via test.info().project.use.
    e2eDataDir: e2eDataDir,
  } as unknown as PlaywrightTestOptions,
  webServer: {
    // Server stdout is the ground truth for stalled turns; redirect the
    // whole stream to a file (CI uploads it) instead of relying on the
    // runner keeping it in memory. `>` truncates per run (the file grew to
    // 70 MB across rounds); running node directly means SIGTERM hits the
    // server itself, not a /bin/sh parent that outlives it and leaks the
    // child as an orphan.
    command: `node --enable-source-maps "${serverEntry}" > "${join(repoRoot, "e2e-server.log")}" 2>&1`,
    url: `http://127.0.0.1:${e2ePort}/api/v1/health`,
    reuseExistingServer: false,
    timeout: 30_000,
    env: {
      NOESIS_DATA_DIR: e2eDataDir,
      NOESIS_MASTER_KEY: masterKeyPath,
      NOESIS_PORT: String(e2ePort),
      NOESIS_LOG_LEVEL: process.env.CI ? "info" : "error",
      NOESIS_WEB_ROOT: webRoot,
      ...(process.env.CI ? { NOESIS_WORKER_TRACE: "1" } : {}),
    },
  },
  projects: [
    {
      name: "desktop",
      use: { viewport: { width: 1280, height: 800 } },
    },
    {
      name: "mobile",
      use: {
        viewport: { width: 360, height: 740 },
        hasTouch: true,
        // §5: narrow-viewport coverage uses touch input and the tap() API.
        // Does not certify physical phones or WebKit.
      },
    },
    // Firefox/WebKit (audit Phase 5): core journeys only. The full UI
    // matrix stays Chromium desktop+mobile; these two projects certify
    // that the critical paths render and stream on the other engines.
    // Enabled when NOESIS_E2E_EXTRA_BROWSERS is set (CI nightly), not on
    // every push — the extra two engines roughly triple e2e wall time.
    ...((process.env.NOESIS_E2E_EXTRA_BROWSERS ?? "") !== "" ? [
      {
        name: "firefox-core",
        testMatch: /tests\/e2e\/(app|review-auth|webui-completions|expanded-analysis|grant-persistence)\.spec\.ts/,
        use: { viewport: { width: 1280, height: 800 } },
      },
      {
        name: "webkit-core",
        testMatch: /tests\/e2e\/(app|review-auth|webui-completions|expanded-analysis|grant-persistence)\.spec\.ts/,
        use: { viewport: { width: 1280, height: 800 } },
      },
    ] : []),
  ],
});
