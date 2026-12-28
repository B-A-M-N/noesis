import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { randomBytes } from "node:crypto";
import { hashPatToken, resolvePatToken } from "../auth/api-tokens.js";
import { timingSafeEqual } from "node:crypto";
import { BootstrapRequest, LoginRequest } from "@noesis/contracts";
import { newId } from "@noesis/sources/util";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SCHEMA_VERSION } from "../db/schema.js";
import type { ServerContext } from "../context.js";
import type { Repository } from "../db/repository.js";
import { redactSecrets } from "../storage/vault.js";
import { hashPassword, verifyPassword, hashSetupSecret } from "../auth/password.js";
import { createSession, resolveSession, revokeSession, setSessionCookie, clearSessionCookie, getSessionToken } from "../auth/sessions.js";
import { conflict, forbidden, notFound, unauthorized, validate } from "./http.js";
import { unlinkSync } from "node:fs";

/** Failed-login policy (auth hardening): persistent per-identity cooldowns.
 * Escalating windows keep a brute-force loop slow without a permanent lockout
 * of the sole operator account: N-th consecutive failure cools down for
 * 2^(N-5) seconds capped at 15 minutes, reset on success. State lives in the
 * database, so restarts do not reset an attacker's counter. */
const LOGIN_FAIL_THRESHOLD = 5;
const LOGIN_COOLDOWN_BASE_MS = 2_000;
const LOGIN_COOLDOWN_MAX_MS = 15 * 60_000;

function loginIdentity(request: FastifyRequest): string {
  return request.ip || "unknown";
}

function loginCooldownFor(failedCount: number): number {
  if (failedCount < LOGIN_FAIL_THRESHOLD) return 0;
  const exponent = failedCount - LOGIN_FAIL_THRESHOLD;
  return Math.min(LOGIN_COOLDOWN_BASE_MS * 2 ** exponent, LOGIN_COOLDOWN_MAX_MS);
}

function recordLoginFailure(db: import("better-sqlite3").Database, identity: string): void {
  const row = db.prepare("SELECT failed_count FROM login_throttle WHERE identity = ?").get(identity) as { failed_count: number } | undefined;
  const failedCount = (row?.failed_count ?? 0) + 1;
  const cooldownMs = loginCooldownFor(failedCount);
  const cooldownUntil = cooldownMs > 0 ? new Date(Date.now() + cooldownMs).toISOString() : null;
  db.prepare(
    `INSERT INTO login_throttle (identity, failed_count, cooldown_until, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(identity) DO UPDATE SET failed_count = excluded.failed_count, cooldown_until = excluded.cooldown_until, updated_at = excluded.updated_at`,
  ).run(identity, failedCount, cooldownUntil, new Date().toISOString());
}

function clearLoginFailures(db: import("better-sqlite3").Database, identity: string): void {
  db.prepare("DELETE FROM login_throttle WHERE identity = ?").run(identity);
}

/** Returns milliseconds remaining in an active cooldown, 0 when clear. */
function activeLoginCooldown(db: import("better-sqlite3").Database, identity: string): number {
  const row = db.prepare("SELECT cooldown_until FROM login_throttle WHERE identity = ?").get(identity) as { cooldown_until: string | null } | undefined;
  if (!row?.cooldown_until) return 0;
  const remaining = new Date(row.cooldown_until).getTime() - Date.now();
  return remaining > 0 ? remaining : 0;
}

export function registerAuthRoutes(
  app: FastifyInstance,
  ctx: Pick<ServerContext, "db" | "dataDir">,
  repo: Repository,
  currentUser: (request: FastifyRequest) => string,
  trustProxy: boolean,
): void {
  // Release identity (OPS-02/03): the server reports the build it is
  // ACTUALLY running — resolved relative to this dist file, never from a
  // caller-supplied value — plus the live database schema version, so a
  // promotion can verify identity/schema instead of a reachable socket.
  // Dev checkouts have no release marker and report "dev".
  let buildId = "dev";
  try {
    const releaseRoot = resolve(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", ".."));
    const marker = join(releaseRoot, ".release-commit");
    if (existsSync(marker)) buildId = readFileSync(marker, "utf8").trim();
  } catch {
    /* dev checkout or unreadable path — identity stays "dev" */
  }
  let dbSchemaVersion: number | null = null;
  try {
    const row = ctx.db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number | null } | undefined;
    dbSchemaVersion = row?.v ?? null;
  } catch {
    /* before migrations — null is honest */
  }
  app.get("/api/v1/health", async () => ({
    status: "ok",
    bootstrapped: repo.owner.isBootstrapped(),
    version: "0.1.0",
    build: buildId,
    schemaVersion: dbSchemaVersion,
    expectedSchemaVersion: SCHEMA_VERSION,
  }));

  // P1 §5.1 (session transition): the ONE authenticated probe the shell
  // awaits before mounting the workspace. Health only reports installation
  // status; this distinguishes checking / signed-out / authenticated so a
  // pending protected response can never render an unauthenticated composer.
  // Session probe: pre-bootstrap reports "setup" (the route must be exempt
  // from the auth preHandler or this branch is dead code), then resolves a
  // Bearer npat_ PAT before the browser cookie — headless clients get a
  // real probe instead of a 401 signed_out.
  app.get("/api/v1/session", async (request, reply) => {
    if (!repo.owner.isBootstrapped()) return { state: "setup" as const };
    const authHeader = request.headers["authorization"];
    if (typeof authHeader === "string" && authHeader.startsWith("Bearer npat_")) {
      const userId = resolvePatToken(ctx.db, authHeader.slice("Bearer ".length));
      if (!userId) return reply.code(401).send({ state: "signed_out" as const });
      return { state: "authenticated" as const, userId };
    }
    const token = getSessionToken(request);
    const session = token ? resolveSession(ctx.db, token) : null;
    if (!session) return reply.code(401).send({ state: "signed_out" as const });
    return { state: "authenticated" as const, userId: session.userId };
  });

  app.post("/api/v1/bootstrap", async (request, reply) => {
    if (repo.owner.isBootstrapped()) return conflict(reply, "This instance is already bootstrapped");
    const body = validate(BootstrapRequest, request.body, reply);
    if (!body) return;
    // Throttle like login: an unthrottled bootstrap endpoint lets an
    // attacker brute-force the setup secret offline-speed.
    const identity = loginIdentity(request);
    const cooldownMs = activeLoginCooldown(ctx.db, identity);
    if (cooldownMs > 0) {
      reply.header("retry-after", String(Math.ceil(cooldownMs / 1000)));
      return reply.code(429).send({ error: { code: "rate_limited", message: `Too many attempts; retry in ${Math.ceil(cooldownMs / 1000)}s`, details: { retryAfterSeconds: Math.ceil(cooldownMs / 1000) } } });
    }
    const storedHash = repo.owner.getSetupSecretHash();
    const suppliedHash = hashSetupSecret(body.setupSecret);
    if (storedHash == null || suppliedHash.length !== storedHash.length || !timingSafeEqual(Buffer.from(suppliedHash, "hex"), Buffer.from(storedHash, "hex"))) {
      recordLoginFailure(ctx.db, identity);
      return forbidden(
        reply,
        "Setup secret does not match the one issued at first start (read the value from the setup-secret file in the data directory, never from service logs)",
      );
    }
    // Hash (async, off the event loop) BEFORE the transaction, then create
    // user + flip bootstrapped state atomically: two concurrent bootstraps
    // raced isBootstrapped() outside any transaction and could both create
    // users.
    const { hash, salt } = await hashPassword(body.password);
    let userId: string;
    try {
      userId = ctx.db.transaction(() => {
        if (repo.owner.isBootstrapped()) throw new Error("already-bootstrapped");
        const id = repo.owner.createUser(hash, salt);
        repo.owner.markBootstrapped(storedHash);
        return id;
      })();
    } catch (err) {
      if (err instanceof Error && err.message === "already-bootstrapped") {
        return conflict(reply, "This instance is already bootstrapped");
      }
      throw err;
    }
    // The delivered one-time secret is consumed: remove its file so the plain
    // value can never be replayed after bootstrap. Best-effort — the stored
    // hash no longer matches anything once bootstrapped, but deleting the only
    // remaining copy of the plain value is the security-relevant step.
    try {
      unlinkSync(join(ctx.dataDir, "setup-secret"));
    } catch {
      // File already absent; the hash check above still gates bootstrap.
    }
    const { token, expiresAt } = createSession(ctx.db, userId, request.headers["user-agent"] ?? null);
    setSessionCookie(reply, token, expiresAt, trustProxy);
    return reply.code(201).send({ ok: true, userId });
  });

  app.post("/api/v1/login", async (request, reply) => {
    const body = validate(LoginRequest, request.body, reply);
    if (!body) return;
    const identity = loginIdentity(request);
    const cooldownMs = activeLoginCooldown(ctx.db, identity);
    if (cooldownMs > 0) {
      reply.header("retry-after", String(Math.ceil(cooldownMs / 1000)));
      return reply.code(429).send({ error: { code: "rate_limited", message: `Too many failed logins; retry in ${Math.ceil(cooldownMs / 1000)}s`, details: { retryAfterSeconds: Math.ceil(cooldownMs / 1000) } } });
    }
    const user = repo.owner.getPrimaryUser();
    if (!user) return conflict(reply, "Instance not bootstrapped");
    if (!(await verifyPassword(body.password, { hash: user.password_hash, salt: user.password_salt }))) {
      recordLoginFailure(ctx.db, identity);
      // Re-read: a failure that crosses the threshold starts cooling down
      // immediately, so the next attempt is rejected before any hash work.
      const remaining = activeLoginCooldown(ctx.db, identity);
      return remaining > 0
        ? unauthorized(reply, `Invalid password; locked for ${Math.ceil(remaining / 1000)}s`)
        : unauthorized(reply, "Invalid password");
    }
    clearLoginFailures(ctx.db, identity);
    const { token, expiresAt } = createSession(ctx.db, user.id, request.headers["user-agent"] ?? null);
    setSessionCookie(reply, token, expiresAt, trustProxy);
    return { ok: true, userId: user.id };
  });

  app.post("/api/v1/logout", async (request, reply) => {
    const token = getSessionToken(request);
    if (token) {
      const s = resolveSession(ctx.db, token);
      if (s) revokeSession(ctx.db, s.sessionId);
    }
    clearSessionCookie(reply, trustProxy);
    return { ok: true };
  });

  app.get("/api/v1/sessions", async (request) => {
    const userId = currentUser(request);
    const rows = ctx.db
      .prepare("SELECT id, created_at, last_used_at, expires_at, user_agent, revoked_at FROM sessions WHERE user_id = ? ORDER BY created_at DESC")
      .all(userId) as Array<Record<string, unknown>>;
    return { sessions: rows.map(redactSecrets) };
  });

  // Personal access tokens (audit P2): create/list/revoke for headless
  // access. The plaintext secret is returned ONCE at creation — only its
  // SHA-256 persists.
  app.post("/api/v1/tokens", async (request, reply) => {
    const body = validate(
      z.object({
        name: z.string().min(1).max(200),
        // ISO datetime only: a bare z.string() accepted "never", which
        // sorts after every ISO timestamp in the SQL comparison and never
        // expired.
        expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
      }),
      request.body ?? {},
      reply,
    );
    if (!body) return;
    const userId = currentUser(request);
    const secret = `npat_${randomBytes(24).toString("base64url")}`;
    const id = newId("tok");
    ctx.db
      .prepare(
        "INSERT INTO api_tokens (id, user_id, name, token_hash, prefix, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        userId,
        body.name,
        hashPatToken(secret),
        secret.slice(0, 12),
        new Date().toISOString(),
        body.expiresAt ?? null,
      );
    return reply.code(201).send({ token: { id, name: body.name, createdAt: new Date().toISOString(), expiresAt: body.expiresAt ?? null }, secret });
  });

  app.get("/api/v1/tokens", async (request) => {
    const userId = currentUser(request);
    const rows = ctx.db
      .prepare("SELECT id, name, prefix, created_at, last_used_at, expires_at FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC")
      .all(userId) as Array<Record<string, unknown>>;
    return {
      tokens: rows.map((r) => ({
        id: r["id"],
        name: r["name"],
        prefix: r["prefix"],
        createdAt: r["created_at"],
        lastUsedAt: r["last_used_at"],
        expiresAt: r["expires_at"],
      })),
    };
  });

  app.delete("/api/v1/tokens/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const userId = currentUser(request);
    const res = ctx.db.prepare("DELETE FROM api_tokens WHERE id = ? AND user_id = ?").run(id, userId);
    if (res.changes === 0) return notFound(reply, "Token not found");
    return { ok: true };
  });

  app.delete("/api/v1/sessions/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const userId = currentUser(request);
    // Owner-scoped: a session of another user is as invisible as a missing
    // one. The CURRENT session is not special-cased — revoking it is a
    // valid "sign out here" and the cookie simply stops resolving.
    const row = ctx.db.prepare("SELECT id FROM sessions WHERE id = ? AND user_id = ?").get(id, userId);
    if (!row) return notFound(reply, "Session not found");
    revokeSession(ctx.db, id);
    return { ok: true };
  });
}
