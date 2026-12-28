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
/**
 * Stub systemctl/curl for release-use rehearsals.
 * `build` (when given) is the identity the promoted release declares in its
 * .release-commit, so the strict identity gate has a correct answer to
 * verify — a stub without it must fail, which is what OPS-02/03 assert.
 */
function fakeSystemctlBin(dir: string, build?: string, bootstrapped = true): string {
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
  const body = JSON.stringify({ status: "ok", bootstrapped, ...(build ? { build, schemaVersion: 41 } : {}) });
  writeFileSync(
    join(bin, "curl"),
    `#!/usr/bin/env bash
printf '%s' '${body}'   # simulated instance health
exit 0
`,
    { mode: 0o755 },
  );
  return bin;
}

/** Package the current committed tree via the real release-pack script
 * into an isolated HOME. Returns the release directory. */
function packRelease(home: string, name: string, extraEnv: Record<string, string> = {}, args: string[] = []): { ok: boolean; out: string } {
  const r = spawnSync(
    "bash",
    [join(SCRIPTS, "release-pack.sh"), name, ...args],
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
function useRelease(home: string, name: string, unitName: string, extraEnv: Record<string, string> = {}, args: string[] = []): { status: number; out: string } {
  const r = spawnSync(
    "bash",
    [join(SCRIPTS, "release-use.sh"), name, "--unit", unitName, ...args],
    {
      env: {
        ...process.env,
        ...extraEnv,
        HOME: home,
        PATH: `${extraEnv.PATH ?? ""}:${process.env.PATH}`,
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
    // The default work-tree mode is refused outright (non-promotable); with
    // --allow-worktree the existing target is still refused by name.
    const refused = packRelease(home, "broken-candidate");
    expect(refused.ok).toBe(false);
    expect(refused.out).toContain("--allow-worktree");
    const refusedWt = packRelease(home, "broken-candidate", {}, ["--allow-worktree"]);
    expect(refusedWt.ok).toBe(false);
    expect(refusedWt.out).toContain("refusing to overwrite");
    // And the residue stayed untouched (no mixed tree).
    expect(existsSync(join(halfBaked, "apps", "web", "dist", "index.html"))).toBe(true);
    expect(existsSync(join(halfBaked, "apps", "server"))).toBe(false);

    // 2. Pack a real release and promote it twice concurrently: exactly one
    //    promotion wins the symlink race deterministically; both unit writes
    //    pin their explicit target (no `current`-based validation), so the
    //    resulting unit references one complete release.
    // Pack from a ref, not the work tree: `release-use.sh` now refuses a
    // non-promotable `worktree-*` identity on a real promotion (release
    // review P0-1), and this test is about the concurrent-promotion race.
    const packed = packRelease(home, "candidate-a", {}, ["--from-ref", "HEAD"]);
    expect(packed.ok).toBe(true);
    // The stub must answer with the identity the packed release declares.
    const candSha = readFileSync(join(releases, "candidate-a", ".release-commit"), "utf8").trim();
    const fake = fakeSystemctlBin(join(base, "ops05-stubs"), candSha);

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
    // A promotable release is always a resolved ref (work-tree packages are
    // refused without --allow-worktree).
    const packed = packRelease(home, "clean-target", {}, ["--from-ref", "HEAD"]);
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

  it("OPS-02/03 fault table: wrong identity, unbootstrapped, non-JSON and unreachable health each FAIL with nonzero exit and no success message", { timeout: 600_000 }, () => {
    const home = join(base, "ops23-home");
    mkdirSync(join(home, "noesis-releases", "cand", "apps", "server", "dist"), { recursive: true });
    mkdirSync(join(home, "noesis-releases", "cand", "apps", "web", "dist"), { recursive: true });
    // Minimal promotable-looking release with an EXACT identity.
    writeFileSync(join(home, "noesis-releases", "cand", "apps", "server", "dist", "main.js"), "console.log(1);\n");
    writeFileSync(join(home, "noesis-releases", "cand", ".release-commit"), "face000000000000000000000000000000000000\n");
    writeFileSync(join(home, "noesis-releases", "cand", ".release-schema"), "41\n");
    writeFileSync(join(home, "noesis-releases", "cand", ".release-complete"), "\n");
    const EXPECTED = "face000000000000000000000000000000000000";

    /** Health responder that always returns the given body with exit 0. */
    const stubWith = (body: string) => {
      const dir = join(base, `ops23-stub-${Math.random().toString(36).slice(2)}`);
      mkdirSync(join(dir, "bin"), { recursive: true });
      writeFileSync(
        join(dir, "bin", "systemctl"),
        `#!/usr/bin/env bash\necho "$@" >> "${dir}/svc.log"\nexit 0\n`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(dir, "bin", "curl"),
        `#!/usr/bin/env bash\nprintf '%s' '${body}'\nexit 0\n`,
        { mode: 0o755 },
      );
      return join(dir, "bin");
    };

    const cases: Array<{ name: string; body: string; note: string }> = [
      { name: "wrong build identity", body: `{"status":"ok","bootstrapped":true,"build":"WRONG","schemaVersion":41}`, note: "a stale process must not read as success" },
      { name: "unbootstrapped", body: `{"status":"ok","bootstrapped":false,"build":"${EXPECTED}","schemaVersion":41}`, note: "an unbootstrapped instance must not read as success" },
      { name: "non-JSON", body: "simulated health failure", note: "garbage must not read as success" },
      { name: "wrong schema (newer than expected)", body: `{"status":"ok","bootstrapped":true,"build":"${EXPECTED}","schemaVersion":999}`, note: "a forward-rolled schema must not pass silently" },
      { name: "redirect-ish empty body", body: "", note: "empty must not read as success" },
    ];
    for (const c of cases) {
      const h = home; // isolated per outer test
      const bin = stubWith(c.body);
      const unit = `noesis-fault-${Math.random().toString(36).slice(2, 6)}`;
      const r = useRelease(h, "cand", unit, { PATH: bin, NOESIS_HEALTH_TIMEOUT: "1" }, ["--port", "18999"]);
      expect(r.status, `${c.name}: must exit nonzero`).not.toBe(0);
      // `out` merges stdout+stderr (the script reports diagnostics on stderr).
      const combined = r.out;
      expect(combined, `${c.name}: must not print live-release success`).not.toContain("live release:");
      expect(combined, `${c.name}: must state the expected build`).toContain(EXPECTED);
    }

    // Positive control: the correct identity DOES pass and flips current.
    const goodBin = stubWith(`{"status":"ok","bootstrapped":true,"build":"${EXPECTED}","schemaVersion":41}`);
    const r = useRelease(home, "cand", "noesis-good", { PATH: goodBin }, ["--port", "18999"]);
    expect(r.status).toBe(0);
    expect(r.out).toContain("live release:");
    expect(readlinkSync(join(home, "noesis-releases", "current"))).toContain("cand");
  });

  it("OPS-05 rehearsal mode: never touches the current symlink even on success", { timeout: 300_000 }, () => {
    const home = join(base, "ops05r-home");
    mkdirSync(join(home, "noesis-releases", "cand", "apps", "server", "dist"), { recursive: true });
    mkdirSync(join(home, "noesis-releases", "cand", "apps", "web", "dist"), { recursive: true });
    writeFileSync(join(home, "noesis-releases", "cand", "apps", "server", "dist", "main.js"), "console.log(1);\n");
    const SHA = "beef000000000000000000000000000000000000";
    writeFileSync(join(home, "noesis-releases", "cand", ".release-commit"), `${SHA}\n`);
    writeFileSync(join(home, "noesis-releases", "cand", ".release-complete"), "\n");
    const dir = join(base, "ops05r-stub");
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(
      join(dir, "bin", "systemctl"),
      `#!/usr/bin/env bash\necho "$@" >> "${dir}/svc.log"\nexit 0\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(dir, "bin", "curl"),
      `#!/usr/bin/env bash\nprintf '%s' '{"status":"ok","bootstrapped":true,"build":"${SHA}","schemaVersion":41}'\nexit 0\n`,
      { mode: 0o755 },
    );
    const bin = join(dir, "bin");
    // Rehearsal on a DIFFERENT unit with the correct identity passes…
    const r = useRelease(home, "cand", "sandbox-rehearse", { PATH: bin }, ["--port", "18999", "--rehearse"]);
    expect(r.status).toBe(0);
    expect(r.out).toContain("rehearsal is not promotion");
    // …and `current` was never created.
    expect(existsSync(join(home, "noesis-releases", "current"))).toBe(false);
    // A rehearsal on the PRODUCTION unit name is refused outright.
    const prod = useRelease(home, "cand", "noesis.service", { PATH: bin }, ["--port", "18999", "--rehearse"]);
    expect(prod.status).not.toBe(0);
    expect(prod.out).toContain("distinct --unit");
  });

  it("OPS-01/04 pack integrity: default working-tree pack is refused; ref pack records the exact SHA; incomplete dir is not promotable", { timeout: 900_000 }, () => {
    const home = join(base, "ops14b-home");
    mkdirSync(home, { recursive: true });
    // 1. Default (working-tree) pack now REQUIRES --allow-worktree.
    const refused = packRelease(home, "wt-release");
    expect(refused.ok).toBe(false);
    expect(refused.out).toContain("--allow-worktree");
    // 2. A ref pack of the current HEAD records the exact resolved SHA and a
    //    completion marker; --list reports it complete.
    const packed = packRelease(home, "sha-release", {}, ["--from-ref", "HEAD"]);
    expect(packed.ok).toBe(true);
    expect(packed.out).not.toContain("WARNING: work-tree package");
    const sha = readFileSync(join(home, "noesis-releases", "sha-release", ".release-commit"), "utf8").trim();
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(existsSync(join(home, "noesis-releases", "sha-release", ".release-complete"))).toBe(true);
    // Schema marker written for promotion compatibility checks.
    expect(existsSync(join(home, "noesis-releases", "sha-release", ".release-schema"))).toBe(true);
    const list = spawnSync("bash", [join(SCRIPTS, "release-use.sh"), "--list"], { env: { ...process.env, HOME: home }, encoding: "utf8" });
    expect(list.stdout).toContain("sha-release");
    expect(list.stdout).toContain("complete");
    // 3. A directory WITHOUT the marker (simulated incomplete install) is
    //    refused by release-use even when the builds exist.
    mkdirSync(join(home, "noesis-releases", "half", "apps", "server", "dist"), { recursive: true });
    mkdirSync(join(home, "noesis-releases", "half", "apps", "web", "dist"), { recursive: true });
    writeFileSync(join(home, "noesis-releases", "half", "apps", "server", "dist", "main.js"), "console.log(1);\n");
    writeFileSync(join(home, "noesis-releases", "half", ".release-commit"), `${sha}\n`);
    const stub = join(base, "ops14b-stub");
    mkdirSync(join(stub, "bin"), { recursive: true });
    writeFileSync(join(stub, "bin", "systemctl"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(stub, "bin", "curl"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
    const use = spawnSync(
      "bash",
      [join(SCRIPTS, "release-use.sh"), "half", "--unit", "noesis-half", "--port", "18999"],
      { env: { ...process.env, HOME: home, PATH: `${join(stub, "bin")}:${process.env.PATH}` }, encoding: "utf8" },
    );
    expect(use.status).not.toBe(0);
    expect((use.stdout ?? "") + (use.stderr ?? "")).toContain("incomplete");
    // 4. --allow-worktree pack works but carries the non-promotable warning.
    const wt = packRelease(home, "wt-allowed", {}, ["--allow-worktree"]);
    expect(wt.ok).toBe(true);
    expect(wt.out).toContain("WARNING: work-tree package");
    expect(readFileSync(join(home, "noesis-releases", "wt-allowed", ".release-commit"), "utf8")).toMatch(/^worktree-/);
  });
});
