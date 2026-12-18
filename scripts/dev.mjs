#!/usr/bin/env node
/**
 * Development runner: build the web client and server, then start the server
 * with the compiled client. For iteration, rebuild and restart manually, or
 * use `pnpm build && pnpm start`.
 *
 * This is a convenience wrapper; production uses the Docker image or
 * `pnpm start` directly.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const webDist = join(root, "apps/web/dist");
const serverDist = join(root, "apps/server/dist/main.js");

if (!existsSync(join(webDist, "index.html")) || !existsSync(serverDist)) {
  console.log("[dev] building web + server...");
  const build = spawn("pnpm", ["build"], { stdio: "inherit", cwd: root });
  build.on("exit", (code) => {
    if (code !== 0) {
      console.error("[dev] build failed");
      process.exit(code ?? 1);
    }
    start();
  });
} else {
  start();
}

function start() {
  console.log("[dev] starting server on http://127.0.0.1:8787");
  const child = spawn(
    "node",
    ["--enable-source-maps", "apps/server/dist/main.js"],
    {
      stdio: "inherit",
      cwd: root,
      env: {
        ...process.env,
        NOESIS_WEB_ROOT: webDist,
        NOESIS_DATA_DIR: process.env["NOESIS_DATA_DIR"] ?? join(root, ".noesis"),
      },
    },
  );
  child.on("exit", (code) => process.exit(code ?? 0));
}
