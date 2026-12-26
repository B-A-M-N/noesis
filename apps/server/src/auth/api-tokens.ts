/**
 * Personal access token (PAT) authentication helper (audit P2).
 *
 * The shared preHandler in routes.ts stays SQL-free (arch boundary §2.3):
 * this module owns the lookup. Tokens are stored as SHA-256 hashes; the
 * `npat_` prefix identifies them without a DB hit.
 */
import { createHash } from "node:crypto";
import type DatabaseType from "better-sqlite3";

export const PAT_PREFIX = "npat_";

export function hashPatToken(presented: string): string {
  return createHash("sha256").update(presented).digest("hex");
}

/** Resolve a Bearer npat_… token to its owning user, or null. Touches
 * last_used_at on success. Expired tokens do not resolve. */
export function resolvePatToken(db: DatabaseType.Database, presented: string): string | null {
  const hashed = hashPatToken(presented);
  const row = db
    .prepare("SELECT user_id FROM api_tokens WHERE token_hash = ? AND (expires_at IS NULL OR expires_at > ?)")
    .get(hashed, new Date().toISOString()) as { user_id: string } | undefined;
  if (!row) return null;
  db.prepare("UPDATE api_tokens SET last_used_at = ? WHERE token_hash = ?").run(new Date().toISOString(), hashed);
  return row.user_id;
}
