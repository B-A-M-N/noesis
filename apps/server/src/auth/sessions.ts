import type { FastifyReply, FastifyRequest } from "fastify";
import type Database from "better-sqlite3";
import { newToken, tokenHash } from "./password.js";
import { newId } from "@noesis/sources";

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const COOKIE_NAME = "noesis_session";

export interface SessionUser {
  userId: string;
  sessionId: string;
}

export interface AuthStore {
  db: Database.Database;
}

export function createSession(db: Database.Database, userId: string, userAgent: string | null): { token: string; sessionId: string; expiresAt: string } {
  const token = newToken();
  const sessionId = newId("sess");
  const now = new Date();
  const expires = new Date(now.getTime() + SESSION_TTL_MS);
  db.prepare(
    `INSERT INTO sessions (id, user_id, token_hash, created_at, last_used_at, expires_at, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(sessionId, userId, tokenHash(token), now.toISOString(), now.toISOString(), expires.toISOString(), userAgent);
  return { token, sessionId, expiresAt: expires.toISOString() };
}

export function resolveSession(db: Database.Database, token: string): SessionUser | null {
  const hash = tokenHash(token);
  const row = db
    .prepare(
      `SELECT id, user_id, expires_at, revoked_at FROM sessions WHERE token_hash = ?`,
    )
    .get(hash) as { id: string; user_id: string; expires_at: string; revoked_at: string | null } | undefined;
  if (!row) return null;
  if (row.revoked_at) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) return null;
  db.prepare("UPDATE sessions SET last_used_at = ? WHERE id = ?").run(new Date().toISOString(), row.id);
  return { userId: row.user_id, sessionId: row.id };
}

export function revokeSession(db: Database.Database, sessionId: string): void {
  db.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ?").run(new Date().toISOString(), sessionId);
}

export function revokeAllSessions(db: Database.Database, userId: string): void {
  db.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(new Date().toISOString(), userId);
}

/**
 * Cookie `Secure` is derived from deployment configuration, never left to a
 * second, easily-missed env var: a trust-proxy deployment serves browsers
 * through TLS-terminating infrastructure, so its cookies must be `Secure`.
 * NOESIS_SECURE_COOKIES=1 still forces it on for direct-HTTPS (no proxy)
 * deployments; an explicit NOESIS_SECURE_COOKIES=0 opts out (loopback HTTP
 * testing) — the previous implicit default is preserved only there.
 */
export function cookieSecureFlag(opts: { trustProxy?: boolean; env?: NodeJS.ProcessEnv }): boolean {
  const env = opts.env ?? process.env;
  const forced = env["NOESIS_SECURE_COOKIES"];
  if (forced === "0") return false;
  return forced === "1" || opts.trustProxy === true;
}

export function setSessionCookie(reply: FastifyReply, token: string, expiresAt: string, trustProxy: boolean): void {
  (reply as FastifyReply & { setCookie: (name: string, value: string, opts: Record<string, unknown>) => void }).setCookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: cookieSecureFlag({ trustProxy }),
    path: "/",
    expires: new Date(expiresAt),
  });
}

export function clearSessionCookie(reply: FastifyReply, trustProxy: boolean): void {
  // Mirror the set flags: some browsers treat a clearing cookie whose
  // attributes differ from the set cookie as a NEW cookie rather than a
  // deletion, leaving the session alive.
  (reply as FastifyReply & { clearCookie: (name: string, opts: Record<string, unknown>) => void }).clearCookie(COOKIE_NAME, {
    httpOnly: true,
    sameSite: "lax",
    secure: cookieSecureFlag({ trustProxy }),
    path: "/",
  });
}

/** Prune expired/revoked sessions and stale login-throttle rows (called from the 60s maintenance interval). */
export function pruneSessions(db: Database.Database): void {
  const now = new Date().toISOString();
  db.prepare("DELETE FROM sessions WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)").run(now, now);
  db.prepare("DELETE FROM login_throttle WHERE updated_at < ? AND (cooldown_until IS NULL OR cooldown_until < ?)")
    .run(new Date(Date.now() - 24 * 3600 * 1000).toISOString(), now);
}

export function getSessionToken(request: FastifyRequest): string | null {
  const cookieToken = (request as FastifyRequest & { cookies: Record<string, string | undefined> }).cookies[COOKIE_NAME];
  if (typeof cookieToken === "string" && cookieToken.length > 0) return cookieToken;
  const header = request.headers["authorization"];
  if (typeof header === "string" && header.startsWith("Bearer ")) {
    return header.slice(7).trim() || null;
  }
  return null;
}
