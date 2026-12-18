/**
 * Performance gate: seed 10,000 messages and measure p95 transcript load and
 * FTS search on the documented reference machine boundary (in-process SQLite
 * reads). Delegates to the actual vitest suite so the measurement lives in
 * one place.
 *
 * Part II targets: p95 local search under 500 ms, initial transcript render
 * under one second (measured separately by the e2e suite).
 */
import { spawnSync } from "node:child_process";

const result = spawnSync(
  "node_modules/.bin/vitest",
  ["run", "tests/performance/performance.test.ts", "--reporter=verbose"],
  { stdio: "inherit", shell: process.platform === "win32" },
);
process.exit(result.status ?? 1);
