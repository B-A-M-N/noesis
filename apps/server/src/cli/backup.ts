#!/usr/bin/env node
/**
 * Operator CLI: back up a populated instance to a directory.
 *
 * Usage: pnpm backup --path /path/to/backup
 *
 * Uses the same unified backup service as the HTTP API: a consistent,
 * sanitized snapshot (temporary chats and dependents removed), retained
 * blobs copied into the sharded layout, hashes and integrity verified,
 * published atomically. Credentials stay encrypted in the database; the
 * master key is NOT copied (keep it separate).
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "../db/schema.js";
import { createBackup } from "../db/backup-service.js";
import { loadConfig } from "../config.js";

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1]! : null;
}

const config = loadConfig();
const dbPath = join(config.dataDir, "noesis.db");
const backupPath = arg("path");

if (!backupPath) {
  console.error("Usage: pnpm backup --path /path/to/backup");
  process.exit(1);
}
if (!existsSync(dbPath)) {
  console.error(`No database found at ${dbPath}. Is NOESIS_DATA_DIR correct?`);
  process.exit(1);
}

const { db } = openDatabase(dbPath);
try {
  const result = await createBackup(db, config.dataDir, backupPath);
  if (!result.ok) {
    console.error(`[noesis] backup FAILED: ${result.message}`);
    process.exit(1);
  }
  console.log(`[noesis] backup written to ${backupPath}`);
  console.log(`[noesis] blobs: ${result.blobs ?? 0}, messages: ${result.messages ?? 0}`);
} finally {
  db.close();
}
