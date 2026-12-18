import { defineConfig } from "@playwright/test";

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
  // Master key + data dir are created by the webServer command below.
  webServer: {
    command: "sh -c 'rm -rf /tmp/noesis-e2e-data && mkdir -p /tmp/noesis-e2e-data && printf e2e-master-key-32-characters-long!! > /tmp/noesis-e2e-master.key && node --enable-source-maps /home/bamn/Noesis/apps/server/dist/main.js'",
    url: "http://127.0.0.1:8787/api/v1/health",
    reuseExistingServer: false,
    timeout: 30_000,
    env: {
      NOESIS_DATA_DIR: "/tmp/noesis-e2e-data",
      NOESIS_MASTER_KEY: "/tmp/noesis-e2e-master.key",
      NOESIS_PORT: "8787",
      NOESIS_LOG_LEVEL: "error",
      NOESIS_WEB_ROOT: "/home/bamn/Noesis/apps/web/dist",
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
