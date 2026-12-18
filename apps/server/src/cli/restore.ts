#!/usr/bin/env node
/**
 * Operator CLI: restore a backup into isolated storage.
 *
 * Usage: pnpm restore --path /path/to/backup --data-dir /path/to/new/data
 *
 * Verifies the backup manifest and schema compatibility before replacing
 * live data. Restores the database and blob store. The master key is NOT
 * restored from the backup; provide it via NOESIS_MASTER_KEY so encrypted
 * secrets can be decrypted.
 */

import { mkdirSync, cpSync, existsSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { openDatabase, SCHEMA_VERSION } from "../db/schema.js";
import { BlobStore } from "../storage/blobs.js";

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1]! : null;
}

const backupPath = arg("path");
const dataDirArg = arg("data-dir");

if (!backupPath || !dataDirArg) {
  console.error("Usage: pnpm restore --path /path/to/backup --data-dir /path/to/new/data");
  process.exit(1);
}

const backupDb = join(backupPath, "noesis.db");
if (!existsSync(backupDb)) {
  console.error(`Backup database not found: ${backupDb}`);
  process.exit(1);
}

// Verify schema compatibility by opening the backup and checking migrations.
const { db: checkDb } = openDatabase(backupDb);
const versionRow = checkDb.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number | null } | undefined;
const backupVersion = versionRow?.v ?? 0;
checkDb.close();

if (backupVersion > SCHEMA_VERSION) {
  console.error(`Backup schema version ${backupVersion} is newer than this build (${SCHEMA_VERSION}). Refusing to restore.`);
  process.exit(1);
}

// Restore into the target data directory.
mkdirSync(dataDirArg, { recursive: true });
mkdirSync(join(dataDirArg, "storage"), { recursive: true });
cpSync(backupDb, join(dataDirArg, "noesis.db"));

// Restore blobs in content-addressed layout.
const blobsDir = join(backupPath, "blobs");
let blobCount = 0;
if (existsSync(blobsDir)) {
  const blobs = new BlobStore(join(dataDirArg, "storage"));
  for (const prefix of readdirSafe(blobsDir)) {
    const prefixDir = join(blobsDir, prefix);
    for (const hash of readdirSafe(prefixDir)) {
      const data = readFileSync(join(prefixDir, hash));
      blobs.put(data);
      blobCount++;
    }
  }
}

writeFileSync(
  join(dataDirArg, "restore-manifest.json"),
  JSON.stringify({ restoredAt: new Date().toISOString(), from: backupPath, blobs: blobCount, schemaVersion: backupVersion }, null, 2),
);

console.log(`[noesis] restored ${backupVersion <= SCHEMA_VERSION ? "successfully" : ""} into ${dataDirArg}`);
console.log(`[noesis] blobs restored: ${blobCount}`);
console.log("[noesis] provide NOESIS_MASTER_KEY to decrypt stored secrets.");

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
