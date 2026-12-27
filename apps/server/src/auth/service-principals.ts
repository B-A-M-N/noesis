import { createHash } from "node:crypto";
import type DatabaseType from "better-sqlite3";

export const SERVICE_PRINCIPAL_PREFIX = "nsp_";
export const AVIARCHY_SERVICE_SCOPES = [
  "aviarchy:bindings:write",
  "aviarchy:runs:submit",
  "aviarchy:reconciliations:write",
  "aviarchy:catalog:read",
  "aviarchy:runs:read",
] as const;
export type AviarchyServiceScope = (typeof AVIARCHY_SERVICE_SCOPES)[number];

export interface AuthenticatedServicePrincipal {
  readonly id: string;
  readonly name: string;
  readonly scopes: readonly AviarchyServiceScope[];
}

export function hashServicePrincipalToken(presented: string): string {
  return createHash("sha256").update(presented).digest("hex");
}

export function isLoopbackAddress(address: string | null | undefined): boolean {
  if (!address) return false;
  const normalized = address.startsWith("::ffff:") ? address.slice(7) : address;
  return normalized === "127.0.0.1" || normalized === "::1";
}

/**
 * Contract v1.1 §1.1(2): the service-principal boundary is loopback-pinned
 * by default. socket.remoteAddress alone is not sufficient — behind a
 * trusted local reverse proxy (NOESIS_TRUST_PROXY=1) it is 127.0.0.1 even
 * for external traffic, and a dual-stack listener reports IPv4-mapped IPv6.
 * The pin therefore requires BOTH the socket peer and Fastify's resolved
 * request.ip to be loopback, and REFUSES any request advertising forwarded
 * headers (x-forwarded-for / forwarded / x-real-ip): forwarded headers do
 * not establish locality, they only prove a proxy in the path.
 */
export interface ServicePrincipalLocality {
  readonly remoteAddress: string | null | undefined;
  readonly resolvedIp: string | null | undefined;
  readonly forwardedHeaders: readonly string[];
}

export function isLocalServicePrincipalRequest(
  locality: ServicePrincipalLocality,
  allowRemote: boolean,
): boolean {
  if (allowRemote) return true;
  if (locality.forwardedHeaders.some((value) => value !== undefined)) return false;
  return isLoopbackAddress(locality.remoteAddress) && isLoopbackAddress(locality.resolvedIp);
}

/** Resolve machine authority independently of session/PAT user identity. */
export function resolveServicePrincipal(
  db: DatabaseType.Database,
  presented: string,
  locality: ServicePrincipalLocality,
  allowRemote: boolean,
): AuthenticatedServicePrincipal | null {
  if (!presented.startsWith(SERVICE_PRINCIPAL_PREFIX)) return null;
  if (!isLocalServicePrincipalRequest(locality, allowRemote)) return null;
  const now = new Date().toISOString();
  const row = db.prepare(
    "SELECT id, name, scopes_json FROM service_principals WHERE token_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)",
  ).get(hashServicePrincipalToken(presented), now) as
    | { id: string; name: string; scopes_json: string }
    | undefined;
  if (!row) return null;
  let scopes: unknown;
  try { scopes = JSON.parse(row.scopes_json); } catch { return null; }
  if (!Array.isArray(scopes) || scopes.some((scope) =>
    typeof scope !== "string" || !(AVIARCHY_SERVICE_SCOPES as readonly string[]).includes(scope)
  )) return null;
  db.prepare("UPDATE service_principals SET last_used_at = ? WHERE id = ?").run(now, row.id);
  return { id: row.id, name: row.name, scopes: scopes as AviarchyServiceScope[] };
}

/** The bootstrap owner account (first created user). Machine principals
 * attribute management/submit actions to it — a principal has no user row
 * of its own. Empty string when no user exists yet (fail-soft; callers
 * that require an owner check it). */
export function resolveBootstrapOwnerId(db: DatabaseType.Database): string {
  const row = db.prepare("SELECT id FROM users ORDER BY created_at ASC LIMIT 1").get() as { id: string } | undefined;
  return row?.id ?? "";
}

export function servicePrincipalHasScope(
  principal: AuthenticatedServicePrincipal,
  required: AviarchyServiceScope,
): boolean {
  return principal.scopes.includes(required);
}
