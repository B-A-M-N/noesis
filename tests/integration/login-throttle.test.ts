import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { buildServer, type ServerHandles } from "../../apps/server/src/main.js";
import type { InjectPayload, LightMyRequestResponse } from "fastify";

/**
 * Auth hardening regressions: persistent per-identity failed-login cooldowns.
 * Guards: the threshold lock engages (429 before password verification), the
 * cooldown blocks even the CORRECT password while active, state does not leak
 * across identities, and success clears only the caller's counter. The
 * counter lives in `login_throttle` (migration 29) — database-backed, so the
 * same guarantees hold across a process restart by construction.
 */
const tmpDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterAll(async () => {
  for (const c of closers) await c();
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

interface Boot {
  handles: ServerHandles;
  post: (path: string, payload: unknown, ip: string) => Promise<LightMyRequestResponse>;
}

async function bootstrappedServer(): Promise<Boot> {
  const tmpDir = mkdtempSync(join(tmpdir(), "noesis-throttle-"));
  tmpDirs.push(tmpDir);
  writeFileSync(join(tmpDir, "key"), randomBytes(32).toString("hex"), { mode: 0o600 });
  const handles = await buildServer({ dataDir: tmpDir, masterKeyPath: join(tmpDir, "key"), port: 0 });
  closers.push(async () => { await handles.app.close(); });
  const secret = readFileSync(join(tmpDir, "setup-secret"), "utf8").trim();
  const boot = await handles.app.inject({
    method: "POST",
    url: "/api/v1/bootstrap",
    payload: { setupSecret: secret, password: "correct-horse-battery" },
    remoteAddress: "10.9.9.1",
  });
  expect(boot.statusCode).toBe(201);
  return {
    handles,
    post: (path, payload, ip) =>
      handles.app.inject({ method: "POST", url: path, payload: payload as InjectPayload, remoteAddress: ip }) as unknown as Promise<LightMyRequestResponse>,
  };
}

describe("login throttling (auth hardening)", () => {
  it("locks the identity after 5 consecutive failures and rejects before password verification", async () => {
    const { handles, post } = await bootstrappedServer();
    const bad = () => post("/api/v1/login", { password: "wrong" }, "10.9.9.7");
    for (let i = 0; i < 4; i++) {
      const res = await bad();
      expect(res.statusCode).toBe(401);
    }
    const fifth = await bad();
    // Threshold crossing starts the cooldown window immediately.
    expect(fifth.statusCode).toBe(401);
    expect(String((fifth.json() as { error?: { message?: string } }).error?.message)).toContain("locked for");
    const sixth = await bad();
    expect(sixth.statusCode).toBe(429);
    const sixthBody = sixth.json() as { error?: { code?: string; details?: { retryAfterSeconds?: number } } };
    expect(sixthBody.error?.code).toBe("rate_limited");
    expect(sixthBody.error?.details?.retryAfterSeconds).toBeGreaterThan(0);
    // Counter persisted.
    const row = handles.db.prepare("SELECT failed_count FROM login_throttle WHERE identity = ?").get("10.9.9.7") as { failed_count: number };
    expect(row.failed_count).toBeGreaterThanOrEqual(5);
  });

  it("blocks even the correct password during an active cooldown", async () => {
    const { post } = await bootstrappedServer();
    const bad = () => post("/api/v1/login", { password: "wrong" }, "10.9.9.8");
    for (let i = 0; i < 5; i++) await bad();
    const good = await post("/api/v1/login", { password: "correct-horse-battery" }, "10.9.9.8");
    expect(good.statusCode).toBe(429);
  });

  it("does not leak cooldown state across identities and clears on success", async () => {
    const { handles, post } = await bootstrappedServer();
    const bad = () => post("/api/v1/login", { password: "wrong" }, "10.9.9.9");
    for (let i = 0; i < 5; i++) await bad();
    // A different identity (the operator) is unaffected.
    const operator = await post("/api/v1/login", { password: "correct-horse-battery" }, "10.9.9.2");
    expect(operator.statusCode).toBe(200);
    // Operator success cleared only the operator's counter.
    const cleared = handles.db.prepare("SELECT failed_count FROM login_throttle WHERE identity = ?").get("10.9.9.2");
    expect(cleared).toBeUndefined();
    const attacker = handles.db.prepare("SELECT failed_count FROM login_throttle WHERE identity = ?").get("10.9.9.9") as { failed_count: number };
    expect(attacker.failed_count).toBeGreaterThanOrEqual(5);
  });
});
