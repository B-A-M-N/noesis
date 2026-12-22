import type { FastifyInstance, FastifyRequest } from "fastify";
import { BootstrapRequest, LoginRequest } from "@noesis/contracts";
import type { ServerContext } from "../context.js";
import type { Repository } from "../db/repository.js";
import { redactSecrets } from "../storage/vault.js";
import { hashPassword, verifyPassword, hashSetupSecret } from "../auth/password.js";
import { createSession, resolveSession, revokeSession, setSessionCookie, clearSessionCookie, getSessionToken } from "../auth/sessions.js";
import { conflict, forbidden, unauthorized, validate } from "./http.js";
import { unlinkSync } from "node:fs";
import { join } from "node:path";

export function registerAuthRoutes(
  app: FastifyInstance,
  ctx: Pick<ServerContext, "db" | "dataDir">,
  repo: Repository,
  currentUser: (request: FastifyRequest) => string,
): void {
  app.get("/api/v1/health", async () => ({ status: "ok", bootstrapped: repo.owner.isBootstrapped(), version: "0.1.0" }));

  // P1 §5.1 (session transition): the ONE authenticated probe the shell
  // awaits before mounting the workspace. Health only reports installation
  // status; this distinguishes checking / signed-out / authenticated so a
  // pending protected response can never render an unauthenticated composer.
  app.get("/api/v1/session", async (request, reply) => {
    if (!repo.owner.isBootstrapped()) return { state: "setup" as const };
    const token = getSessionToken(request);
    const session = token ? resolveSession(ctx.db, token) : null;
    if (!session) return reply.code(401).send({ state: "signed_out" as const });
    return { state: "authenticated" as const, userId: session.userId };
  });

  app.post("/api/v1/bootstrap", async (request, reply) => {
    if (repo.owner.isBootstrapped()) return conflict(reply, "This instance is already bootstrapped");
    const body = validate(BootstrapRequest, request.body, reply);
    if (!body) return;
    const storedHash = repo.owner.getSetupSecretHash();
    if (storedHash == null || hashSetupSecret(body.setupSecret) !== storedHash) {
      return forbidden(
        reply,
        "Setup secret does not match the one issued at first start (read the value from the setup-secret file in the data directory, never from service logs)",
      );
    }
    const { hash, salt } = hashPassword(body.password);
    const userId = repo.owner.createUser(hash, salt);
    repo.owner.markBootstrapped(storedHash);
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
    setSessionCookie(reply, token, expiresAt);
    return reply.code(201).send({ ok: true, userId });
  });

  app.post("/api/v1/login", async (request, reply) => {
    const body = validate(LoginRequest, request.body, reply);
    if (!body) return;
    const user = repo.owner.getPrimaryUser();
    if (!user) return conflict(reply, "Instance not bootstrapped");
    if (!verifyPassword(body.password, { hash: user.password_hash, salt: user.password_salt })) {
      return unauthorized(reply, "Invalid password");
    }
    const { token, expiresAt } = createSession(ctx.db, user.id, request.headers["user-agent"] ?? null);
    setSessionCookie(reply, token, expiresAt);
    return { ok: true, userId: user.id };
  });

  app.post("/api/v1/logout", async (request, reply) => {
    const token = getSessionToken(request);
    if (token) {
      const s = resolveSession(ctx.db, token);
      if (s) revokeSession(ctx.db, s.sessionId);
    }
    clearSessionCookie(reply);
    return { ok: true };
  });

  app.get("/api/v1/sessions", async (request) => {
    const userId = currentUser(request);
    const rows = ctx.db
      .prepare("SELECT id, created_at, last_used_at, expires_at, user_agent, revoked_at FROM sessions WHERE user_id = ? ORDER BY created_at DESC")
      .all(userId) as Array<Record<string, unknown>>;
    return { sessions: rows.map(redactSecrets) };
  });
}
