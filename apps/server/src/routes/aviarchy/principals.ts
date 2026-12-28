/** Service-principal lifecycle routes (G-2): mint, list, revoke.
 * Extracted verbatim from routes/aviarchy.ts (owner-session guarded). */
import { type FastifyInstance } from "fastify";
import type { ServerContext } from "../../context.js";
import type { Repository } from "../../db/repository.js";
import { sendError } from "./shared.js";
import { CreatePrincipal } from "./shared.js";
import { randomUUID, randomBytes } from "node:crypto";
import { hashServicePrincipalToken } from "../../auth/service-principals.js";
import { assertOwnerSession } from "./shared.js";

export function registerAviarchyPrincipals(app: FastifyInstance, ctx: Pick<ServerContext, "db" | "enqueueRun" | "sources" | "blobs" | "cancelRun">, _repo: Repository): void {
  const db = ctx.db;
  app.get("/api/v1/service-principals", async (request, reply) => {
    if (!assertOwnerSession(request, reply)) return;
    const rows = db.prepare(
      "SELECT id,name,token_prefix,scopes_json,created_at,last_used_at,expires_at,revoked_at FROM service_principals ORDER BY created_at DESC",
    ).all() as Array<Record<string, unknown>>;
    return {
      servicePrincipals: rows.map((row) => ({
        id: row["id"],
        name: row["name"],
        tokenPrefix: row["token_prefix"],
        scopes: JSON.parse(String(row["scopes_json"])) as string[],
        createdAt: row["created_at"],
        lastUsedAt: row["last_used_at"],
        expiresAt: row["expires_at"],
        revokedAt: row["revoked_at"],
      })),
    };
  });

  app.post("/api/v1/service-principals", async (request, reply) => {
    const userId = assertOwnerSession(request, reply);
    if (!userId) return;
    const parsed = CreatePrincipal.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, "invalid_request", parsed.error.message);
    const body = parsed.data;
    if (body.expiresAt && Date.parse(body.expiresAt) <= Date.now()) {
      return sendError(reply, 422, "invalid_expiry", "expiresAt must be in the future");
    }
    const id = "sp_" + randomUUID();
    const token = "nsp_" + randomBytes(32).toString("base64url");
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO service_principals (id,name,token_hash,token_prefix,scopes_json,created_by_user_id,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)",
    ).run(id, body.name, hashServicePrincipalToken(token), token.slice(0, 14), JSON.stringify(body.scopes), userId, now, body.expiresAt ?? null);
    return reply.code(201).send({
      servicePrincipal: { id, name: body.name, scopes: body.scopes, createdAt: now, expiresAt: body.expiresAt ?? null },
      token,
      tokenDelivery: "shown-once",
    });
  });

  app.post("/api/v1/service-principals/:id/revoke", async (request, reply) => {
    if (!assertOwnerSession(request, reply)) return;
    const { id } = request.params as { id: string };
    const now = new Date().toISOString();
    const revoke = db.transaction(() => {
      const exists = db.prepare("SELECT id FROM service_principals WHERE id = ?").get(id);
      if (!exists) return false;
      db.prepare("UPDATE service_principals SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?").run(now, id);
      db.prepare("UPDATE project_bindings SET state='revoked', revoked_at=COALESCE(revoked_at, ?) WHERE service_principal_id=? AND state='active'").run(now, id);
      return true;
    });
    if (!revoke()) return sendError(reply, 404, "not_found", "Service principal not found");
    return { ok: true, revokedAt: now };
  });

}
