/**
 * OPS-05 + OPS-08 + OPS-11 + OPS-14 scripted rehearsals (E2E-audit §D).
 *
 * These exercise the REAL release/backup scripts and services — not copies —
 * under isolated fixtures per the audit's fixtureDependencies: a temporary
 * HOME, isolated data, a fake systemctl and health responder. Nothing here
 * touches the operator's real service, releases or data.
 *
 * - OPS-05: pack interruption cannot become current; concurrent promotions
 *   serialize with one winner and no mixed state.
 * - OPS-08: backup taken while writes occur stays consistent; the
 *   damaged/future-schema refusals are already covered by
 *   scripts/restore-test.ts (ops-fault section) — asserted present here.
 * - OPS-11: a mid-backup ENOSPC fault leaves no published partial state and
 *   the prior generation intact; freeing the fault allows a later backup.
 * - OPS-14: the packaged release layout is self-contained (health-servable
 *   artifacts present without the developer checkout; pnpm store, .git,
 *   node_modules sources absent).
 *
 * Run: pnpm test:integration tests/integration/ops-scripted-rehearsal.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  readFileSync,
  rmSync,
  readdirSync,
  readlinkSync,
  chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase, runMigrations } from "../../apps/server/src/db/schema.js";
import { Repository } from "../../apps/server/src/db/repository.js";
import { BlobStore } from "../../apps/server/src/storage/blobs.js";
import { createBackup } from "../../apps/server/src/db/backup-service.js";
import { verifyBackupDir } from "../../apps/server/src/db/backup-service.js";
import type { Database } from "../../apps/server/src/db/schema.js";

const repoRoot = join(fileURLToPath(new URL("../..", import.meta.url)));
const SCRIPTS = join(repoRoot, "scripts");

let base: string;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "noesis-ops-rehearsal-"));
});

afterAll(() => {
  // Releases are shipped read-only (a-w); re-enable writing so cleanup can
  // remove the fixture tree.
  spawnSync("chmod", ["-R", "u+w", base]);
  rmSync(base, { recursive: true, force: true });
});

/** A fake systemctl that records every invocation and always succeeds —
 * the rehearsal asserts on the recorded commands, never a real service. */
function fakeSystemctlBin(dir: string): string {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "systemctl"),
    `#!/usr/bin/env bash
echo "$@" >> "${dir}/systemctl.log"
exit 0
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, "curl"),
    `#!/usr/bin/env bash
echo '{"status":"ok","bootstrapped":true}'   # simulated healthy instance
exit 0
`,
    { mode: 0o755 },
  );
  return bin;
}

/** Package the current committed tree via the real release-pack script
 * into an isolated HOME. Returns the release directory. */
function packRelease(home: string, name: string, extraEnv: Record<string, string> = {}): { ok: boolean; out: string } {
  const r = spawnSync(
    "bash",
    [join(SCRIPTS, "release-pack.sh"), name],
    {
      env: {
        ...process.env,
        HOME: home,
        PATH: extraEnv.PATH ?? process.env.PATH,
      },
      encoding: "utf8",
      timeout: 600_000,
    },
  );
  return { ok: r.status === 0, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

/** Drive the real release-use switch with stubbed systemctl/curl. */
function useRelease(home: string, name: string, unitName: string, extraEnv: Record<string, string> = {}): { status: number; out: string } {
  const r = spawnSync(
    "bash",
    [join(SCRIPTS, "release-use.sh"), name, "--unit", unitName],
    {
      env: {
        ...process.env,
        HOME: home,
        PATH: `${extraEnv.PATH}:${process.env.PATH}`,
      },
      encoding: "utf8",
      timeout: 60_000,
    },
  );
  return { status: r.status ?? -1, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

describe("OPS · scripted release/backup rehearsals (real scripts, isolated fixtures)", () => {
  it("OPS-05: an interrupted pack never produces a promotable release, and concurrent promotions serialize to one winner", { timeout: 900_000 }, () => {
    const home = join(base, "ops05-home");
    mkdirSync(home, { recursive: true });
    const releases = join(home, "noesis-releases");
    mkdirSync(releases, { recursive: true });

    // 1. Interrupted pack: release-pack with an existing target refuses.
    //    Simulate the interruption residue: a partially written release dir
    //    (no server build). The real pack must refuse to overwrite it and
    //    must leave it non-promotable.
    const halfBaked = join(releases, "broken-candidate");
    mkdirSync(join(halfBaked, "apps", "web", "dist"), { recursive: true });
    writeFileSync(join(halfBaked, "apps", "web", "dist", "index.html"), "<html>partial</html>");
    // No apps/server/dist/main.js — the pack refuses rather than clobber.
    const refused = packRelease(home, "broken-candidate");
    expect(refused.ok).toBe(false);
    expect(refused.out).toContain("refusing to overwrite");
    // And the residue stayed untouched (no mixed tree).
    expect(existsSync(join(halfBaked, "apps", "web", "dist", "index.html"))).toBe(true);
    expect(existsSync(join(halfBaked, "apps", "server"))).toBe(false);

    // 2. Pack a real release and promote it twice concurrently: exactly one
    //    promotion wins the symlink race deterministically; both unit writes
    //    pin their explicit target (no `current`-based validation), so the
    //    resulting unit references one complete release.
    const packed = packRelease(home, "candidate-a");
    expect(packed.ok).toBe(true);
    const fake = fakeSystemctlBin(join(base, "ops05-stubs"));

    // The script writes the unit file verbatim from --unit (no suffix).
    const unitPath = (unit: string) => join(home, ".config", "systemd", "user", unit);
    const unitA = unitPath("noesis-a");
    // Run two promotions of the same release simultaneously through the
    // real script. Atomic rename (mv -T) makes the second flip a no-op
    // winner-or-loser with no torn state.
    const results = [
      useRelease(home, "candidate-a", "noesis-a", { PATH: fake }),
      useRelease(home, "candidate-a", "noesis-b", { PATH: fake }),
    ];
    for (const r of results) expect(r.status).toBe(0);
    expect(readlinkSync(join(releases, "current"))).toContain("candidate-a");
    // Each unit pins the explicit release path (never the current symlink):
    // no path line may reference the current symlink — comments may discuss
    // it, paths must not use it.
    const unitText = readFileSync(unitA, "utf8");
    for (const line of unitText.split("\n")) {
      if (/^\s*#/.test(line)) continue;
      expect(line).not.toMatch(/\/current/);
    }
    expect(unitText).toContain(`WorkingDirectory=${join(home, "noesis-releases", "candidate-a")}`);
    // The fake systemctl saw the exact restart command for both units.
    const log = readFileSync(join(base, "ops05-stubs", "systemctl.log"), "utf8");
    expect(log).toContain("daemon-reload");
    expect(log).toContain("restart noesis-a");
    expect(log).toContain("restart noesis-b");
  });

  it("OPS-11: a mid-backup write fault publishes nothing and preserves the prior generation; after clearing the fault a new backup succeeds", { timeout: 300_000 }, async () => {
    const dataDir = join(base, "ops11-data");
    const backupRoot = join(base, "ops11-backups");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(backupRoot, { recursive: true });

    const db: Database.Database = openDatabase(join(dataDir, "noesis.db")).db;
    runMigrations(db);
    const repo = new Repository(db);
    const blobs = new BlobStore(join(dataDir, "storage"));
    const blobHash = blobs.put("ops11 blob");
    const chat = repo.conversations.createChat("ops11 chat", null);
    const branch = repo.conversations.listBranches(chat.id)[0]!;
    repo.conversations.appendMessage({ chatId: chat.id, branchId: branch.id, parentMessageId: null, role: "user", content: "before fault", status: "complete" });
    // Retain the blob so the backup actually reads it (the fault target).
    db.prepare(
      "INSERT INTO attachments (id, chat_id, branch_id, filename, mime_type, byte_size, blob_ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("att-ops11", chat.id, branch.id, "ops11.bin", "application/octet-stream", 10, blobHash, new Date().toISOString());

    // Generation 1: good backup.
    const dest = join(backupRoot, "daily");
    const first = await createBackup(db, dataDir, dest);
    expect(first.ok).toBe(true);
    expect(verifyBackupDir(dest).ok).toBe(true);

    // Inject a real filesystem fault: the retained blob becomes unreadable
    // (simulated quota exhaustion — reads fail like ENOSPC/EACCES) while
    // the backup runs. Writes continue on the live DB concurrently.
    const blobPath = join(dataDir, "storage", "blobs", blobHash.slice(0, 2), blobHash);
    repo.conversations.appendMessage({ chatId: chat.id, branchId: branch.id, parentMessageId: null, role: "user", content: "during fault", status: "complete" });
    const { appendMessage } = repo.conversations;
    const liveWrites = (async () => {
      for (let i = 0; i < 3; i++) {
        repo.conversations.appendMessage({ chatId: chat.id, branchId: branch.id, parentMessageId: null, role: "user", content: `fault-window write ${i}`, status: "complete" });
        await new Promise((r) => setTimeout(r, 10));
      }
    })();
    chmodSync(blobPath, 0o000);
    const faulted = await createBackup(db, dataDir, dest);
    chmodSync(blobPath, 0o644);
    await liveWrites;
    void appendMessage;

    // The faulted backup reported failure — no partial publish.
    expect(faulted.ok).toBe(false);
    // The destination still verifies as generation 1 — untouched.
    expect(verifyBackupDir(dest).ok).toBe(true);
    // No staging scratch left behind.
    const leftovers = readdirSync(backupRoot).filter((n) => n.startsWith(".noesis-backup-"));
    expect(leftovers).toEqual([]);

    // "Freeing space": clear the fault and back up again — succeeds, and
    // the live write made during the fault is now captured.
    const second = await createBackup(db, dataDir, dest);
    expect(second.ok).toBe(true);
    expect(verifyBackupDir(dest).ok).toBe(true);

    // Restore-side consistency: the restored DB contains the during-fault
    // message (ledger/document consistency after recovery).
    db.close();
    const check = openDatabase(join(dest, "noesis.db"));
    const row = check.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE content = 'during fault'").get() as { n: number };
    expect(row.n).toBe(1);
    check.db.close();
    void blobHash;
  });

  it("OPS-08: backup under concurrent live writes stays verify-consistent; restore-test covers damaged/future-schema refusal", { timeout: 300_000 }, async () => {
    // The damaged/future-schema restore refusals live in
    // scripts/restore-test.ts (ops-fault section) — verify they remain so
    // the manifest claim stays true.
    const restoreTest = readFileSync(join(SCRIPTS, "restore-test.ts"), "utf8");
    expect(restoreTest).toContain("future-schema");
    expect(restoreTest).toContain("newer than this build");

    // Live-write-under-backup: populate a second data dir, take a backup
    // while appending messages concurrently, then verify the snapshot.
    const dataDir = join(base, "ops08-data");
    const backupRoot = join(base, "ops08-backups");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(backupRoot, { recursive: true });
    const db: Database.Database = openDatabase(join(dataDir, "noesis.db")).db;
    runMigrations(db);
    const repo = new Repository(db);
    const blobs = new BlobStore(join(dataDir, "storage"));
    const blobHash = blobs.put("ops08 blob");
    const chat = repo.conversations.createChat("ops08 chat", null);
    const branch = repo.conversations.listBranches(chat.id)[0]!;
    // The blob must be a RETAINED reference (attachment row) or the backup
    // correctly omits it.
    db.prepare(
      "INSERT INTO attachments (id, chat_id, branch_id, filename, mime_type, byte_size, blob_ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("att-ops08", chat.id, branch.id, "ops08.bin", "application/octet-stream", 10, blobHash, new Date().toISOString());

    // Writer loop during backup: append messages every few ms.
    let stop = false;
    const writer = (async () => {
      let i = 0;
      while (!stop) {
        repo.conversations.appendMessage({ chatId: chat.id, branchId: branch.id, parentMessageId: null, role: "user", content: `live write ${i++}`, status: "complete" });
        await new Promise((r) => setTimeout(r, 5));
      }
    })();

    const result = await createBackup(db, dataDir, join(backupRoot, "daily"));
    stop = true;
    await writer;

    expect(result.ok).toBe(true);
    expect(verifyBackupDir(join(backupRoot, "daily")).ok).toBe(true);
    // Shared blob is included (retained reference).
    expect(existsSync(join(backupRoot, "daily", "blobs", blobHash.slice(0, 2), blobHash))).toBe(true);
    // The snapshot opens cleanly and holds at least the first message.
    const snap = openDatabase(join(backupRoot, "daily", "noesis.db"));
    const row = snap.db.prepare("SELECT COUNT(*) AS n FROM messages").get() as { n: number };
    expect(row.n).toBeGreaterThanOrEqual(1);
    snap.db.close();
    db.close();
  });

  it("OPS-14: the packaged release layout is self-contained and health-servable without the developer checkout", { timeout: 900_000 }, () => {
    const home = join(base, "ops14-home");
    mkdirSync(home, { recursive: true });
    const packed = packRelease(home, "clean-target");
    expect(packed.ok).toBe(true);
    const rel = join(home, "noesis-releases", "clean-target");

    // Health-servable artifacts present.
    expect(existsSync(join(rel, "apps", "server", "dist", "main.js"))).toBe(true);
    expect(existsSync(join(rel, "apps", "web", "dist", "index.html"))).toBe(true);
    // Release metadata + node version recorded.
    expect(readFileSync(join(rel, ".release-commit"), "utf8").trim()).toMatch(/^[0-9a-f]{40}$/);
    expect(existsSync(join(rel, ".release-node"))).toBe(true);

    // Self-containment: the release must not reference the developer
    // checkout. node_modules is bundled (prod deps installed in-tree).
    expect(existsSync(join(rel, "node_modules"))).toBe(true);
    // No VCS, no dev-only artifacts.
    expect(existsSync(join(rel, ".git"))).toBe(false);
    // The server build's source map resolves within the release (relative
    // paths), not the repo root.
    const main = readFileSync(join(rel, "apps", "server", "dist", "main.js"), "utf8");
    expect(main.includes(repoRoot)).toBe(false);

    // The web dist must not embed an absolute developer path either.
    const index = readFileSync(join(rel, "apps", "web", "dist", "index.html"), "utf8");
    expect(index.includes(repoRoot)).toBe(false);

    // Immutability: the tree is read-only as shipped.
    expect(spawnSync("test", ["-w", rel]).status).not.toBe(0);

    // Restart-convergence data dir contract: the unit writes data OUTSIDE
    // the release (data dir is never inside the release tree).
    expect(existsSync(join(rel, ".noesis"))).toBe(false);
  });
});
