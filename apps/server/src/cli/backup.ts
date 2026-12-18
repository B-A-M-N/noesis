#!/usr/bin/env node
/**
 * Operator CLI: back up a populated instance to a directory.
 *
 * Usage: pnpm backup --path /path/to/backup
 *
 * Captures a consistent database snapshot (via SQLite backup) and copies the
 * blob store using its content-addressed layout. Credentials are stored
 * encrypted in the database; the master key is NOT copied (keep it separate).
 */

import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "../db/schema.js";
import { BlobStore } from "../storage/blobs.js";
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

// Consistent snapshot of the database.
mkdirSync(backupPath, { recursive: true });
const { db } = openDatabase(dbPath);
await db.backup(join(backupPath, "noesis.db"));
db.close();

// Blob store in content-addressed layout (blobs/<2-char-prefix>/<hash>).
const blobs = new BlobStore(join(config.dataDir, "storage"));
let blobCount = 0;
for (const hash of blobs.list()) {
  const data = blobs.get(hash);
  if (!data) continue;
  const dir = join(backupPath, "blobs", hash.slice(0, 2));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, hash), data);
  blobCount++;
}

// Record a manifest so restore can verify.
writeFileSync(
  join(backupPath, "manifest.json"),
  JSON.stringify(
    {
      createdAt: new Date().toISOString(),
      database: "noesis.db",
      blobs: blobCount,
      note: "Master key is not included. Keep it separate to restore encrypted secrets.",
    },
    null,
    2,
  ),
);

console.log(`[noesis] backup written to ${backupPath}`);
console.log(`[noesis] blobs: ${blobCount}`);
