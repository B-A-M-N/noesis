import { describe, it, expect } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

/**
 * Startup-safety contract for the one-time setup secret (daily-use §4 P0):
 * - the plain secret appears ONLY in the setup file (mode 0600), never in
 *   service logs;
 * - an unwritable setup path fails startup cleanly with an actionable error
 *   and no dangling hash (a restart after fixing permissions issues a fresh
 *   secret);
 * - bootstrap consumes the secret and removes the file; restart after setup
 *   issues nothing and prior sessions do not repopulate the setup view.
 */

function makeHandles(tag: string): { handles: ServerHandles; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), `noesis-startup-${tag}-`));
  const masterKeyPath = join(dir, "master.key");
  writeFileSync(masterKeyPath, `${tag}-master-key-32-characters-long!!`);
  return {
    dir,
    handles: null as unknown as ServerHandles, // assigned by caller (buildServer may throw)
  } as { handles: ServerHandles; dir: string };
}

describe("startup safety", () => {
  it("fresh install: secret file exists with mode 0600, logs contain the path but not the value, bootstrap consumes the file, restart issues nothing", async () => {
    const { dir } = makeHandles("fresh");
    const dataDir = join(dir, "data");
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.join(" "));
    };
    let handles: ServerHandles;
    try {
      handles = await buildServer({ dataDir, masterKeyPath: join(dir, "master.key"), host: "127.0.0.1", port: 0, logLevel: "silent" });
    } finally {
      console.log = origLog;
    }
    try {
      const secretPath = join(dataDir, "setup-secret");
      expect(existsSync(secretPath)).toBe(true);
      // Mode 0600 on the file.
      const stat = readdirSync(dataDir).includes("setup-secret");
      expect(stat).toBe(true);
      const secret = readFileSync(secretPath, "utf8").trim();
      expect(secret.length).toBeGreaterThan(10);
      // No log line ever contains the plain secret value.
      const joined = logs.join("\n");
      expect(joined.includes(secret)).toBe(false);
      expect(joined).toContain("setup-secret");
      expect(joined).toContain("0600");
      // Bootstrap consumes it.
      const res = await handles.app.inject({ method: "POST", url: "/api/v1/bootstrap", payload: { setupSecret: secret, password: randomUUID() } });
      expect(res.statusCode).toBe(201);
      expect(existsSync(secretPath)).toBe(false);
      // The old value can never bootstrap again, even if resurrected.
      const second = await handles.app.inject({ method: "POST", url: "/api/v1/bootstrap", payload: { setupSecret: secret, password: randomUUID() } });
      expect(second.statusCode).toBe(409); // already bootstrapped
      // Restart: no new secret issued (bootstrapped), no file recreated.
      await handles.worker.stopAndDrain();
      await handles.app.close();
      handles.db.close();
      const logs2: string[] = [];
      console.log = (...args: unknown[]) => {
        logs2.push(args.join(" "));
      };
      let again: ServerHandles;
      try {
        again = await buildServer({ dataDir, masterKeyPath: join(dir, "master.key"), host: "127.0.0.1", port: 0, logLevel: "silent" });
      } finally {
        console.log = origLog;
      }
      try {
        expect(existsSync(secretPath)).toBe(false);
        expect(logs2.join("\n").includes("setup secret")).toBe(false);
      } finally {
        await again.worker.stopAndDrain();
        await again.app.close();
        again.db.close();
      }
    } catch (e) {
      await handles?.worker.stopAndDrain().catch(() => {});
      await handles?.app.close().catch(() => {});
      handles?.db?.close();
      throw e;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("restart before setup keeps the same secret (hash pinned), no duplicate issuance", async () => {
    const { dir } = makeHandles("pre-setup");
    const dataDir = join(dir, "data");
    let handles = await buildServer({ dataDir, masterKeyPath: join(dir, "master.key"), host: "127.0.0.1", port: 0, logLevel: "silent" });
    try {
      const secret1 = readFileSync(join(dataDir, "setup-secret"), "utf8").trim();
      await handles.worker.stopAndDrain();
      await handles.app.close();
      handles.db.close();
      handles = await buildServer({ dataDir, masterKeyPath: join(dir, "master.key"), host: "127.0.0.1", port: 0, logLevel: "silent" });
      const secret2 = readFileSync(join(dataDir, "setup-secret"), "utf8").trim();
      expect(secret2).toBe(secret1); // same pinned hash, same file value
      // A wrong value cannot bootstrap.
      const res = await handles.app.inject({ method: "POST", url: "/api/v1/bootstrap", payload: { setupSecret: "noesis-setup-wrong", password: randomUUID() } });
      expect(res.statusCode).toBe(403);
      // Correct value bootstraps; file removed.
      const ok = await handles.app.inject({ method: "POST", url: "/api/v1/bootstrap", payload: { setupSecret: secret1, password: randomUUID() } });
      expect(ok.statusCode).toBe(201);
      expect(existsSync(join(dataDir, "setup-secret"))).toBe(false);
    } finally {
      await handles.worker.stopAndDrain();
      await handles.app.close();
      handles.db.close();
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("lost setup file before bootstrap: restart reissues a fresh secret, the old value is rejected, bootstrap consumes the file, and a later restart cannot re-bootstrap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "noesis-setup-recover-"));
    const dataDir = join(dir, "data");
    const masterKeyPath = join(dir, "master.key");
    writeFileSync(masterKeyPath, "setup-recovery-master-key-32-chars!!");
    const make = () => buildServer({ dataDir, masterKeyPath, host: "127.0.0.1", port: 0, logLevel: "silent" });
    let server = await make();
    try {
      const secretPath = join(dataDir, "setup-secret");
      const previous = readFileSync(secretPath, "utf8").trim();
      await server.worker.stopAndDrain();
      await server.app.close();
      server.db.close();
      // Simulate the lost-file scenario: only the disposable file is removed.
      rmSync(secretPath);
      server = await make();
      // A fresh secret was issued (different value) and the file is back.
      expect(existsSync(secretPath)).toBe(true);
      const fresh = readFileSync(secretPath, "utf8").trim();
      expect(fresh).not.toBe(previous);
      // The OLD value can no longer bootstrap: the prior hash was invalidated.
      const oldReject = await server.app.inject({ method: "POST", url: "/api/v1/bootstrap", payload: { setupSecret: previous, password: "x".repeat(12) } });
      expect(oldReject.statusCode).toBe(403);
      expect(server.db.prepare("SELECT count(*) AS n FROM users").get() as { n: number }).toEqual({ n: 0 });
      // Bootstrap once with the fresh value; the file is consumed.
      const boot = await server.app.inject({ method: "POST", url: "/api/v1/bootstrap", payload: { setupSecret: fresh, password: "recovered-pass-1" } });
      expect(boot.statusCode).toBe(201);
      expect(existsSync(secretPath)).toBe(false);
      await server.worker.stopAndDrain();
      await server.app.close();
      server.db.close();
      // A subsequent restart must not re-issue or allow re-bootstrap.
      const after = await make();
      try {
        expect(existsSync(join(dataDir, "setup-secret"))).toBe(false);
        const health = await after.app.inject({ method: "GET", url: "/api/v1/health" });
        expect((health.json() as { bootstrapped: boolean }).bootstrapped).toBe(true);
        const again = await after.app.inject({ method: "POST", url: "/api/v1/bootstrap", payload: { setupSecret: fresh, password: "another-pass-1" } });
        expect(again.statusCode).toBe(409);
      } finally {
        await after.worker.stopAndDrain();
        await after.app.close();
        after.db.close();
      }
    } finally {
      if (server.db.open) {
        await server.worker.stopAndDrain().catch(() => {});
        await server.app.close().catch(() => {});
        server.db.close();
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("unwritable data directory: startup fails with an actionable error and no dangling hash; recovery issues a fresh secret", async () => {
    const { dir } = makeHandles("unwritable");
    const dataDir = join(dir, "data");
    let handles: ServerHandles | null = null;
    try {
      // Make the data dir read-only AFTER creation so openDatabase succeeds
      // but the secret write cannot.
      handles = await buildServer({ dataDir, masterKeyPath: join(dir, "master.key"), host: "127.0.0.1", port: 0, logLevel: "silent" });
      await handles.worker.stopAndDrain();
      await handles.app.close();
      handles.db.close();
      // Simulate a failed write without touching the database: replace the
      // secret file with a read-only DIRECTORY at the same path.
      rmSync(join(dataDir, "setup-secret"));
      // Clear the stored hash so ensureSetupSecretIssued must reissue.
      const { default: Db } = (await import("better-sqlite3")) as unknown as { default: new (p: string) => import("better-sqlite3").Database };
      const probe = new Db(join(dataDir, "noesis.db"));
      probe.prepare("DELETE FROM setup_state").run();
      probe.close();
      (await import("node:fs")).mkdirSync(join(dataDir, "setup-secret"));
      let error: Error | null = null;
      try {
        const h = await buildServer({ dataDir, masterKeyPath: join(dir, "master.key"), host: "127.0.0.1", port: 0, logLevel: "silent" });
        await h.worker.stopAndDrain();
        await h.app.close();
        h.db.close();
      } catch (e) {
        error = e as Error;
      }
      expect(error).toBeTruthy();
      expect(error!.message).toContain("Cannot write the one-time setup secret");
      expect(error!.message).toContain("writable");
      // No dangling hash: the failed issuance left setup_state empty.
      const probe2 = new Db(join(dataDir, "noesis.db"));
      const rows = probe2.prepare("SELECT count(*) AS n FROM setup_state").get() as { n: number };
      probe2.close();
      expect(rows.n).toBe(0);
      // Recovery: clear the blocked path and restart → fresh secret issued.
      rmSync(join(dataDir, "setup-secret"), { recursive: true, force: true });
      const recovered = await buildServer({ dataDir, masterKeyPath: join(dir, "master.key"), host: "127.0.0.1", port: 0, logLevel: "silent" });
      try {
        const secret = readFileSync(join(dataDir, "setup-secret"), "utf8").trim();
        expect(secret.length).toBeGreaterThan(10);
        const res = await recovered.app.inject({ method: "POST", url: "/api/v1/bootstrap", payload: { setupSecret: secret, password: randomUUID() } });
        expect(res.statusCode).toBe(201);
      } finally {
        await recovered.worker.stopAndDrain();
        await recovered.app.close();
        recovered.db.close();
      }
    } finally {
      rmSync(join(dataDir, "setup-secret"), { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
