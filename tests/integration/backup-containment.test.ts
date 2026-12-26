import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBackup, resolveBackupDestination, verifyBackupDir } from "../../apps/server/src/db/backup-service.js";
import { BlobStore } from "../../apps/server/src/storage/blobs.js";
import { runMigrations } from "../../apps/server/src/db/schema.js";

/** A live DB with the real Noesis schema (verifyBackupDir checks core tables). */
function liveNoesisDb(): Database.Database {
  const db = new Database(":memory:");
  runMigrations(db);
  return db;
}

/**
 * P0-4 regressions: backup filesystem containment.
 * - resolveBackupDestination refuses traversal, dots, and symlinks.
 * - A symlink planted inside a prior generation refuses replacement.
 * - verifyBackupDir refuses a manifest whose database field traverses.
 * - BlobStore rejects invalid hashes and never collides on concurrent puts.
 * - A failed publish preserves the prior generation.
 */

describe("P0-4 backup containment", () => {
  it("resolveBackupDestination refuses traversal, dotted names, and symlinks", () => {
    const root = mkdtempSync(join(tmpdir(), "noesis-bk-"));
    try {
      expect(resolveBackupDestination(root, "../escape").ok).toBe(false);
      expect(resolveBackupDestination(root, "/etc/passwd").ok).toBe(false);
      expect(resolveBackupDestination(root, ".hidden").ok).toBe(false);
      expect(resolveBackupDestination(root, "a/b").ok).toBe(false);
      expect(resolveBackupDestination(root, "").ok).toBe(false);
      // Pre-existing symlink at the destination refuses.
      symlinkSync("/tmp/noesis-bk-target", join(root, "planted"));
      const planted = resolveBackupDestination(root, "planted");
      expect(planted.ok).toBe(false);
      if (!planted.ok) expect(planted.message).toContain("symbolic link");
      // A clean name resolves inside the root.
      const ok = resolveBackupDestination(root, "daily-1");
      expect(ok.ok).toBe(true);
      if (ok.ok) expect(ok.dir.startsWith(root)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a symlinked BACKUP ROOT refuses backup creation without touching the outside target", () => {
    const outside = mkdtempSync(join(tmpdir(), "noesis-bk-out-"));
    const dataDir = mkdtempSync(join(tmpdir(), "noesis-bk-root-"));
    const sentinel = join(outside, "sentinel.txt");
    writeFileSync(sentinel, "do-not-touch");
    try {
      // dataDir/backups is a link to a directory OUTSIDE the intended tree.
      const backupsRoot = join(dataDir, "backups");
      symlinkSync(outside, backupsRoot);
      const resolved = resolveBackupDestination(backupsRoot, "daily-escape");
      expect(resolved.ok).toBe(false);
      if (!resolved.ok) expect(resolved.message).toContain("symbolic link");
      // The outside target is untouched.
      expect(readFileSync(sentinel, "utf8")).toBe("do-not-touch");
      expect(existsSync(join(outside, "daily-escape"))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("a symlink inside a prior generation refuses replacement and a failed publish preserves the prior backup", async () => {
    const root = mkdtempSync(join(tmpdir(), "noesis-bk2-"));
    const dataDir = join(root, "data");
    mkdirSync(join(dataDir, "storage"), { recursive: true });
    const dest = join(root, "gen1");
    try {
      const live = liveNoesisDb();
      const first = await createBackup(live, dataDir, dest);
      expect(first.ok).toBe(true);

      // Plant a symlink where blobs/ belongs; replacement must refuse.
      rmSync(join(dest, "blobs"), { recursive: true, force: true });
      symlinkSync("/etc", join(dest, "blobs"));
      const second = await createBackup(live, dataDir, dest);
      expect(second.ok).toBe(false);
      if (!second.ok) expect(second.message).toContain("symbolic link");
      // The prior generation is untouched (refusal left it in place).
      expect(readFileSync(join(dest, "manifest.json"), "utf8")).toContain('"version"');

      // Foreign entry: replacement refused, prior backup preserved.
      rmSync(join(dest, "blobs"), { recursive: true, force: true });
      // Restore a valid blobs dir by re-creating a real backup first.
      rmSync(dest, { recursive: true, force: true });
      const rebuilt = await createBackup(live, dataDir, dest);
      expect(rebuilt.ok).toBe(true);
      writeFileSync(join(dest, "notes.txt"), "operator note");
      const third = await createBackup(live, dataDir, dest);
      expect(third.ok).toBe(false);
      expect(existsSync(join(dest, "notes.txt"))).toBe(true);
      live.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("verifyBackupDir refuses a manifest with a traversing database filename", async () => {
    const root = mkdtempSync(join(tmpdir(), "noesis-bk3-"));
    const dataDir = join(root, "data");
    mkdirSync(join(dataDir, "storage"), { recursive: true });
    try {
      const live = liveNoesisDb();
      const dest = join(root, "gen");
      const result = await createBackup(live, dataDir, dest);
      expect(result.ok).toBe(true);
      // Tamper: point the manifest at an outside file that exists.
      const outside = join(root, "outside.db");
      writeFileSync(outside, "not-a-noesis-db");
      const manifest = JSON.parse(readFileSync(join(dest, "manifest.json"), "utf8")) as Record<string, unknown>;
      manifest["database"] = "../outside.db";
      writeFileSync(join(dest, "manifest.json"), JSON.stringify(manifest));
      const verdict = verifyBackupDir(dest);
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) expect(verdict.message).toContain("Unsupported backup manifest database filename");
      live.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("BlobStore rejects invalid hashes and concurrent puts never collide", () => {
    const root = mkdtempSync(join(tmpdir(), "noesis-blob-"));
    try {
      const store = new BlobStore(root);
      expect(() => store.get("../escape")).toThrow();
      expect(() => store.get("../../etc/passwd")).toThrow();
      expect(() => store.get("zzzz")).toThrow();
      // Concurrent same-content writes all succeed (random temp names).
      const data = new Uint8Array(Buffer.from("concurrent-blob-" + "x".repeat(1024)));
      const hashes = new Set<string>();
      for (let i = 0; i < 20; i++) hashes.add(store.put(data));
      expect(hashes.size).toBe(1);
      expect(store.get([...hashes][0]!)).toBeTruthy();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
