#!/usr/bin/env node
/**
 * Operator CLI: VACUUM the Noesis database to reclaim disk space after
 * large deletes (e.g. `pnpm events:purge`).
 *
 * Usage: pnpm db:vacuum
 *
 * VACUUM rewrites the database file to defragment free pages. It needs
 * exclusive access: stop the Noesis server first (or accept a busy error).
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "../db/schema.js";
import { loadConfig } from "../config.js";

const config = loadConfig();
const dbPath = join(config.dataDir, "noesis.db");
if (!existsSync(dbPath)) {
  console.error(`No database found at ${dbPath}. Is NOESIS_DATA_DIR correct?`);
  process.exit(1);
}

const { db } = openDatabase(dbPath);
try {
  const before = (db.pragma("page_count", { simple: true }) as number) * (db.pragma("page_size", { simple: true }) as number);
  db.exec("VACUUM");
  const after = (db.pragma("page_count", { simple: true }) as number) * (db.pragma("page_size", { simple: true }) as number);
  const kb = Math.max(0, before - after) / 1024;
  console.log(`[noesis] vacuum complete: ${(before / 1024).toFixed(0)}KB -> ${(after / 1024).toFixed(0)}KB (reclaimed ${kb.toFixed(0)}KB)`);
} catch (err) {
  console.error(`[noesis] vacuum FAILED: ${(err as Error).message}`);
  console.error("[noesis] VACUUM needs exclusive access — stop the Noesis server and retry.");
  process.exit(1);
} finally {
  db.close();
}
