/**
 * Unified backup service used by both the operator CLI and the HTTP API.
 *
 * A backup is built in a private staging directory and published atomically:
 * the destination directory only ever contains a complete, verified backup.
 * A failed operation leaves the previous good backup untouched.
 *
 * Sanitization derives from the SNAPSHOT, not the live database: temporary
 * chats and every dependent record (messages, branches, runs, attempts,
 * steps, events, drafts, attachments, sources, source_versions, excerpts,
 * questions, claims, claim_evidence, decisions, documents,
 * document_versions, pins, usage_ledger, FTS rows) are deleted from the
 * snapshot, which is then VACUUMed so deleted text does not survive in
 * unused pages. Retained blobs are computed solely from surviving records.
 */

import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";

export interface BackupResult {
  ok: boolean;
  message: string;
  blobs?: number;
  messages?: number;
}

/** VACUUM the snapshot so deleted text leaves unused pages. */
function compactSnapshot(path: string): void {
  const db = new Database(path);
  try {
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.exec("VACUUM");
  } finally {
    db.close();
  }
}

function verifySnapshot(path: string): { ok: boolean; message: string } {
  const db = new Database(path, { readonly: true });
  try {
    const integrity = db.pragma("integrity_check", { simple: true });
    if (integrity !== "ok") return { ok: false, message: `integrity_check: ${String(integrity)}` };
    const fk = db.pragma("foreign_key_check") as unknown[];
    if (fk.length > 0) return { ok: false, message: `foreign_key_check reported ${fk.length} violation(s)` };
    return { ok: true, message: "ok" };
  } finally {
    db.close();
  }
}

/**
 * Produce a sanitized, consistent snapshot of the live database at
 * `snapshotPath`. Returns the set of temporary chat IDs removed (for
 * diagnostics) and the surviving message count.
 */
export async function sanitizeSnapshot(
  live: Database.Database,
  snapshotPath: string,
): Promise<{ tempChatIds: string[]; messages: number }> {
  rmSync(snapshotPath, { force: true });
  rmSync(`${snapshotPath}-wal`, { force: true });
  rmSync(`${snapshotPath}-shm`, { force: true });
  // Consistent online snapshot; safe while writers are active.
  await live.backup(snapshotPath);

  const snap = new Database(snapshotPath);
  try {
    snap.pragma("journal_mode = DELETE");
    // Enable foreign keys BEFORE deleting temporary chats so ON DELETE CASCADE
    // removes all temporary branches, messages, runs, attachments, image_assets,
    // image_revisions, and image_selections atomically.
    snap.pragma("foreign_keys = ON");
    const tempChatIds = (snap.prepare("SELECT id FROM chats WHERE temporary = 1").all() as Array<{ id: string }>).map(
      (r) => r.id,
    );
    let messages = 0;
    if (tempChatIds.length > 0) {
      const ph = tempChatIds.map(() => "?").join(",");
      const tx = snap.transaction(() => {
        // usage_ledger.run_id is a plain reference (no FK), so its rows must
        // be removed explicitly before the chats go. drafts.key is branch_id.
        snap
          .prepare(`DELETE FROM usage_ledger WHERE run_id IN (SELECT id FROM runs WHERE chat_id IN (${ph}))`)
          .run(...tempChatIds);
        snap
          .prepare(`DELETE FROM drafts WHERE branch_id IN (SELECT id FROM branches WHERE chat_id IN (${ph}))`)
          .run(...tempChatIds);
        // Deleting chats cascades branches, messages, runs (with attempts,
        // steps, events), attachments, documents, sources, questions, claims
        // and decisions through their FK chains.
        snap.prepare(`DELETE FROM chats WHERE id IN (${ph})`).run(...tempChatIds);
        // FTS rows must match surviving messages exactly.
        snap.prepare("DELETE FROM message_fts WHERE message_id NOT IN (SELECT id FROM messages)").run();
      });
      tx();
    } else {
      // Even without temporary chats, FTS and messages must be consistent.
      snap.prepare("DELETE FROM message_fts WHERE message_id NOT IN (SELECT id FROM messages)").run();
    }
    messages = (snap.prepare("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n;
    snap.pragma("foreign_keys = ON");
    snap.close();
    compactSnapshot(snapshotPath);
    const verdict = verifySnapshot(snapshotPath);
    if (!verdict.ok) throw new Error(`Snapshot verification failed: ${verdict.message}`);
    return { tempChatIds, messages };
  } catch (err) {
    try {
      snap.close();
    } catch {
      // already closed
    }
    rmSync(snapshotPath, { force: true });
    throw err;
  }
}

/** Blobs referenced by surviving authorized records in the snapshot. */
export function retainedBlobHashes(snapshotPath: string): Set<string> {
  const snap = new Database(snapshotPath, { readonly: true });
  try {
    const hashes = new Set<string>();
    const hasTable = (name: string): boolean =>
      Boolean(snap.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
    const hasColumn = (table: string, col: string): boolean =>
      (snap.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === col);

    // 1. Source version JSON snapshots.
    for (const row of snap
      .prepare("SELECT blob_ref AS h FROM source_versions WHERE blob_ref IS NOT NULL")
      .all() as Array<{ h: string }>) {
      hashes.add(row.h);
    }
    // 2. Attachments backed by source versions.
    for (const row of snap
      .prepare(
        `SELECT sv.blob_ref AS h FROM attachments a
         JOIN source_versions sv ON sv.source_id = a.source_id
         WHERE a.source_id IS NOT NULL AND sv.blob_ref IS NOT NULL`,
      )
      .all() as Array<{ h: string }>) {
      hashes.add(row.h);
    }
    // 3. Standalone binary attachments (e.g. PNG/JPEG images with source_id IS NULL)
    //    whose blob_ref (and optional normalized_blob_ref) are direct blob-store keys.
    for (const row of snap
      .prepare("SELECT blob_ref AS h FROM attachments WHERE source_id IS NULL AND blob_ref IS NOT NULL")
      .all() as Array<{ h: string }>) {
      hashes.add(row.h);
    }
    if (hasColumn("attachments", "normalized_blob_ref")) {
      for (const row of snap
        .prepare("SELECT normalized_blob_ref AS h FROM attachments WHERE normalized_blob_ref IS NOT NULL")
        .all() as Array<{ h: string }>) {
        hashes.add(row.h);
      }
    }
    // 4. Image revisions (originals, generated outputs, edit candidates, masks).
    if (hasTable("image_revisions")) {
      for (const row of snap
        .prepare("SELECT blob_ref AS h FROM image_revisions WHERE blob_ref IS NOT NULL")
        .all() as Array<{ h: string }>) {
        hashes.add(row.h);
      }
      for (const row of snap
        .prepare("SELECT mask_blob_ref AS h FROM image_revisions WHERE mask_blob_ref IS NOT NULL")
        .all() as Array<{ h: string }>) {
        hashes.add(row.h);
      }
    }
    // 5. Image selection masks.
    if (hasTable("image_selections")) {
      for (const row of snap
        .prepare("SELECT mask_blob_ref AS h FROM image_selections WHERE mask_blob_ref IS NOT NULL")
        .all() as Array<{ h: string }>) {
        hashes.add(row.h);
      }
    }
    return hashes;
  } finally {
    snap.close();
  }
}

/** Copy the retained blobs into the sharded layout restore consumes. */
export function copyRetainedBlobs(
  blobRoot: string,
  hashes: Set<string>,
  destRoot: string,
): { copied: number; missing: string[] } {
  const dest = join(destRoot, "blobs");
  mkdirSync(dest, { recursive: true });
  let copied = 0;
  const missing: string[] = [];
  for (const hash of hashes) {
    const src = join(blobRoot, "blobs", hash.slice(0, 2), hash);
    if (!existsSync(src)) {
      missing.push(hash);
      continue;
    }
    const dir = join(dest, hash.slice(0, 2));
    mkdirSync(dir, { recursive: true });
    copyFileSync(src, join(dir, hash));
    copied += 1;
  }
  return { copied, missing };
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * Write a complete backup into `destination` atomically. Builds in a private
 * sibling staging directory, verifies hashes, integrity and foreign keys,
 * then renames it into place. A failure preserves the previous backup.
 */
export async function createBackup(
  live: Database.Database,
  dataDir: string,
  destination: string,
): Promise<BackupResult> {
  // Build in a private sibling directory so publish is a same-filesystem
  // rename and a crashed build never touches the destination.
  const parent = join(destination, "..");
  mkdirSync(parent, { recursive: true });
  const staging = mkdtempSync(join(parent, ".noesis-backup-"));
  try {
    const snapshotPath = join(staging, "noesis.db");
    const { tempChatIds, messages } = await sanitizeSnapshot(live, snapshotPath);

    // Verify the snapshot hash before blob copy, and again at the end.
    const dbHashBefore = sha256File(snapshotPath);
    const hashes = retainedBlobHashes(snapshotPath);
    const blobs = copyRetainedBlobs(join(dataDir, "storage"), hashes, staging);
    if (blobs.missing.length > 0) {
      throw new Error(`Missing blob content for ${blobs.missing.length} retained reference(s)`);
    }

    // Verify every copied blob hashes to its content address.
    for (const hash of hashes) {
      const p = join(staging, "blobs", hash.slice(0, 2), hash);
      if (!existsSync(p) || sha256File(p) !== hash) {
        throw new Error(`Blob verification failed for ${hash}`);
      }
    }

    // Manifest records the snapshot digest so restore can detect corruption.
    writeFileSync(
      join(staging, "manifest.json"),
      JSON.stringify(
        {
          createdAt: new Date().toISOString(),
          database: "noesis.db",
          databaseSha256: dbHashBefore,
          blobs: hashes.size,
          excludedTemporaryChats: tempChatIds.length,
          messages,
          note: "Master key is not included. Keep it separate to restore encrypted secrets.",
        },
        null,
        2,
      ),
    );

    const finalDbHash = sha256File(snapshotPath);
    if (finalDbHash !== dbHashBefore) throw new Error("Snapshot changed during backup");

    // Publish atomically: previous good backup stays until this rename.
    if (existsSync(destination)) {
      const retired = `${destination}.retired-${process.pid}-${Date.now()}`;
      renameSync(destination, retired);
      try {
        renameSync(staging, destination);
      } catch (err) {
        renameSync(retired, destination);
        throw err;
      } finally {
        rmSync(retired, { recursive: true, force: true });
      }
    } else {
      renameSync(staging, destination);
    }
    return { ok: true, message: `Backup completed to ${destination}`, blobs: hashes.size, messages };
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    return { ok: false, message: String(err) };
  }
}

/** List every file under a directory tree, relative paths included. */
export function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const p = join(dir, entry);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(p);
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}

export interface RestoreResult {
  ok: boolean;
  message: string;
}

/**
 * Restore a verified backup into the live database, transactionally on the
 * filesystem: the previous database is copied to a verified rollback path
 * first; if any step fails, the original stays in place. Blobs are staged
 * completely before activation. The caller (server) quiesces writers by
 * closing/reopening; the swap itself is the shortest possible window.
 */
export async function restoreBackup(
  live: Database.Database,
  dbPath: string,
  blobRoot: string,
  sourceDir: string,
): Promise<RestoreResult> {
  try {
    const sourceDb = join(sourceDir, "noesis.db");
    if (!existsSync(sourceDb)) return { ok: false, message: "Backup file not found" };

    // 1. Verify the backup offline BEFORE touching live data.
    const verify = new Database(sourceDb, { readonly: true, fileMustExist: true });
    try {
      const integrity = verify.pragma("integrity_check", { simple: true });
      if (integrity !== "ok") return { ok: false, message: `Backup failed integrity check: ${String(integrity)}` };
      const fk = verify.pragma("foreign_key_check") as unknown[];
      if (fk.length > 0) return { ok: false, message: `Backup failed foreign_key_check (${fk.length} violations)` };
      const hasCore = verify
        .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('chats','messages','users','runs')")
        .get() as { n: number };
      if (hasCore.n < 4) return { ok: false, message: "Backup schema is not a Noesis database (core tables missing)" };
      // Manifest digest, when present, proves the copied DB matches what was published.
      const manifestPath = join(sourceDir, "manifest.json");
      if (existsSync(manifestPath)) {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { databaseSha256?: string };
        if (manifest.databaseSha256 && manifest.databaseSha256 !== sha256File(sourceDb)) {
          return { ok: false, message: "Backup database hash does not match its manifest" };
        }
      }
    } finally {
      verify.close();
    }

    // 2. Stage the replacement database and blobs completely.
    const parent = join(dbPath, "..");
    const stagedDb = join(parent, `.noesis-restore-${process.pid}-${Date.now()}.db`);
    const stagedBlobs = mkdtempSync(join(parent, ".noesis-restore-blobs-"));
    try {
      copyFileSync(sourceDb, stagedDb);
      const stagedCheck = new Database(stagedDb, { readonly: true });
      try {
        if ((stagedCheck.pragma("integrity_check", { simple: true })) !== "ok") {
          return { ok: false, message: "Staged copy failed integrity check" };
        }
      } finally {
        stagedCheck.close();
      }

      // Stage every blob the backup references; missing content aborts
      // before the live store changes.
      const hashes = retainedBlobHashes(sourceDb);
      for (const hash of hashes) {
        const src = join(sourceDir, "blobs", hash.slice(0, 2), hash);
        if (!existsSync(src)) return { ok: false, message: `Backup blob missing: ${hash}` };
        const dir = join(stagedBlobs, hash.slice(0, 2));
        mkdirSync(dir, { recursive: true });
        copyFileSync(src, join(dir, hash));
        if (sha256File(join(dir, hash)) !== hash) return { ok: false, message: `Backup blob corrupt: ${hash}` };
      }

      // 3. Verified rollback copy of the live state. Never touch the live
      // DB unless this succeeds.
      const rollbackPath = `${dbPath}.pre-restore`;
      rmSync(rollbackPath, { force: true });
      live.pragma("wal_checkpoint(TRUNCATE)");
      copyFileSync(dbPath, rollbackPath);
      const rbCheck = new Database(rollbackPath, { readonly: true });
      try {
        if ((rbCheck.pragma("integrity_check", { simple: true })) !== "ok") {
          return { ok: false, message: "Rollback copy failed verification; live database untouched" };
        }
      } finally {
        rbCheck.close();
      }

      // 4. Quiesce, swap, activate. If the swap fails, the verified rollback
      // copy goes back.
      try {
        live.pragma("wal_checkpoint(TRUNCATE)");
        rmSync(dbPath, { force: true });
        rmSync(`${dbPath}-wal`, { force: true });
        rmSync(`${dbPath}-shm`, { force: true });
        renameSync(stagedDb, dbPath);
      } catch (swapErr) {
        try {
          copyFileSync(rollbackPath, dbPath);
        } catch {
          // rollback copy remains on disk for manual recovery
        }
        return { ok: false, message: `Restore failed during swap; original preserved: ${String(swapErr)}` };
      }

      // 5. Activate staged blobs: copy into the live store (content-addressed,
      // idempotent).
      const liveBlobs = join(blobRoot, "blobs");
      mkdirSync(liveBlobs, { recursive: true });
      for (const hash of hashes) {
        const dest = join(liveBlobs, hash.slice(0, 2), hash);
        mkdirSync(join(liveBlobs, hash.slice(0, 2)), { recursive: true });
        copyFileSync(join(stagedBlobs, hash.slice(0, 2), hash), dest);
      }

      rmSync(stagedBlobs, { recursive: true, force: true });
      rmSync(rollbackPath, { force: true });
      return { ok: true, message: "Restore completed. Restart required." };
    } catch (err) {
      rmSync(stagedDb, { force: true });
      rmSync(stagedBlobs, { recursive: true, force: true });
      return { ok: false, message: `Restore failed; live data untouched: ${String(err)}` };
    }
  } catch (err) {
    return { ok: false, message: String(err) };
  }
}
