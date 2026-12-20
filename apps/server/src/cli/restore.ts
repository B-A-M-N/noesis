#!/usr/bin/env node
/**
 * Operator CLI: restore a backup into isolated storage (offline only).
 *
 * Usage: pnpm restore --path /path/to/backup --data-dir /path/to/new/empty/dir
 *
 * The single restore implementation (shared with the staged service path):
 * verify the backup (versioned manifest, database digest, schema range,
 * integrity, foreign keys, every retained blob shard), stage the whole data
 * tree on the target filesystem, migrate the staged copy if needed, reopen
 * and recheck, then publish into a NEW EMPTY target directory. An occupied
 * target is refused — a running server must be stopped first; a live
 * process never serves a replaced file.
 *
 * The master key is NOT restored from the backup; provide it via
 * NOESIS_MASTER_KEY so encrypted secrets can be decrypted.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renameSync, rmSync } from "node:fs";
import { stageRestore } from "../db/backup-service.js";

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1]! : null;
}

const backupPath = arg("path");
const dataDirArg = arg("data-dir");

if (!backupPath || !dataDirArg) {
  console.error("Usage: pnpm restore --path /path/to/backup --data-dir /path/to/new/empty/dir");
  process.exit(1);
}

if (!existsSync(backupPath)) {
  console.error(`Backup directory not found: ${backupPath}`);
  process.exit(1);
}

if (existsSync(dataDirArg) && existsSync(join(dataDirArg, "noesis.db"))) {
  console.error(`[noesis] REFUSING: target already contains a database: ${dataDirArg}`);
  console.error("[noesis] Stop the running server and restore into an EMPTY directory.");
  process.exit(1);
}
mkdirSync(dataDirArg, { recursive: true });

const staged = await stageRestore(backupPath, dataDirArg);
if (!staged.ok) {
  console.error(`[noesis] restore FAILED: ${staged.message}`);
  process.exit(1);
}

// Publish: the staged, migrated, rechecked tree becomes the target. The
// freshly created empty target holds no data, so the rename is safe; a
// failure keeps the last good dataset and the backup untouched.
try {
  rmSync(dataDirArg, { recursive: true, force: true });
  renameSync(staged.staged, dataDirArg);
} catch (err) {
  console.error(`[noesis] restore FAILED during publish; backup untouched: ${String(err)}`);
  rmSync(staged.staged, { recursive: true, force: true });
  process.exit(1);
}

writeFileSync(
  join(dataDirArg, "restore-manifest.json"),
  JSON.stringify(
    {
      restoredAt: new Date().toISOString(),
      from: backupPath,
      blobs: staged.blobHashes.size,
      schemaVersion: staged.schemaVersion,
    },
    null,
    2,
  ),
);

console.log(`[noesis] restored successfully into ${dataDirArg}`);
console.log(`[noesis] blobs restored: ${staged.blobHashes.size}`);
console.log("[noesis] provide NOESIS_MASTER_KEY to decrypt stored secrets.");
console.log("[noesis] Start the server against this data directory; do not reuse the old one.");
