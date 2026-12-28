/** Project bindings, reconciliations, and catalog routes (G-2).
 * Extracted verbatim from routes/aviarchy.ts. */
import { type FastifyInstance } from "fastify";
import type { ServerContext } from "../../context.js";
import type { Repository } from "../../db/repository.js";
import { sendError, requireScope, canonicalJson, receiptDigest, receiptView, CreateBinding, ReconciliationRequest, type ReceiptRow } from "./shared.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AviarchyProjectRefV4, ReasoningCapability } from "@noesis/contracts";

export function registerAviarchyBindings(app: FastifyInstance, ctx: Pick<ServerContext, "db" | "enqueueRun" | "sources" | "blobs" | "cancelRun">, _repo: Repository): void {
  const db = ctx.db;
  app.post("/api/v1/integrations/aviarchy/project-bindings", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:bindings:write");
    if (!principal) return;
    const parsed = CreateBinding.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, "invalid_request", parsed.error.message);
    const body = parsed.data;
    const now = new Date().toISOString();
    const result = db.transaction(() => {
      const active = db.prepare("SELECT * FROM project_bindings WHERE aviarchy_project_ref=? AND state='active'").get(body.aviarchyProjectRef) as Record<string, unknown> | undefined;
      if (active) {
        if (active["service_principal_id"] === principal.id) return { kind: "replay" as const, row: active };
        return { kind: "conflict" as const };
      }
      const id = "bind_" + randomUUID();
      // P0-5: the binding owns ONE deterministic project so every chat/run/
      // snapshot created under it shares one scope (catalog/sources and
      // resolveFrozenSources agree).
      const projectId = "proj_bind_" + body.aviarchyProjectRef.replace(/-/g, "").slice(0, 24);
      const existingProject = db.prepare("SELECT id FROM projects WHERE id = ?").get(projectId);
      if (!existingProject) {
        db.prepare("INSERT INTO projects (id, name, instructions, created_at, updated_at) VALUES (?, ?, '', ?, ?)")
          .run(projectId, `Aviarchy binding ${body.aviarchyProjectRef.slice(0, 12)}`, now, now);
      }
      db.prepare("INSERT INTO project_bindings (id,aviarchy_project_ref,service_principal_id,state,actor_ref,created_at,revoked_at,project_id) VALUES (?,?,?,'active',?,?,NULL,?)")
        .run(id, body.aviarchyProjectRef, principal.id, body.actorRef ?? null, now, projectId);
      return { kind: "created" as const, row: db.prepare("SELECT * FROM project_bindings WHERE id=?").get(id) as Record<string, unknown> };
    })();
    if (result.kind === "conflict") return sendError(reply, 409, "active_binding_exists", "An active binding already exists for this Aviarchy project");
    const row = result.row;
    return reply.code(result.kind === "created" ? 201 : 200).send({
      binding: {
        id: row["id"],
        aviarchyProjectRef: row["aviarchy_project_ref"],
        state: row["state"],
        createdAt: row["created_at"],
        revokedAt: row["revoked_at"],
        actorRef: row["actor_ref"],
      },
      replayed: result.kind === "replay",
    });
  });

  app.get("/api/v1/integrations/aviarchy/project-bindings/:id", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:bindings:write");
    if (!principal) return;
    const { id } = request.params as { id: string };
    const row = db.prepare("SELECT * FROM project_bindings WHERE id=? AND service_principal_id=?").get(id, principal.id) as Record<string, unknown> | undefined;
    if (!row) return sendError(reply, 404, "not_found", "Project binding not found");
    return { binding: {
      id: row["id"], aviarchyProjectRef: row["aviarchy_project_ref"], state: row["state"],
      createdAt: row["created_at"], revokedAt: row["revoked_at"], actorRef: row["actor_ref"],
    } };
  });

  app.post("/api/v1/integrations/aviarchy/project-bindings/:id/revoke", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:bindings:write");
    if (!principal) return;
    const { id } = request.params as { id: string };
    const row = db.prepare("SELECT id,state FROM project_bindings WHERE id=? AND service_principal_id=?").get(id, principal.id) as { id: string; state: string } | undefined;
    if (!row) return sendError(reply, 404, "not_found", "Project binding not found");
    const now = new Date().toISOString();
    if (row.state === "active") {
      db.prepare("UPDATE project_bindings SET state='revoked',revoked_at=? WHERE id=? AND service_principal_id=? AND state='active'").run(now, id, principal.id);
    }
    const updated = db.prepare("SELECT state,revoked_at FROM project_bindings WHERE id=?").get(id) as { state: string; revoked_at: string | null };
    return { ok: true, state: updated.state, revokedAt: updated.revoked_at };
  });

  app.post("/api/v1/integrations/aviarchy/reconciliations", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:reconciliations:write");
    if (!principal) return;
    const parsed = ReconciliationRequest.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, "invalid_request", parsed.error.message);
    const body = parsed.data;
    const payloadJson = canonicalJson(body.payload);
    if (Buffer.byteLength(payloadJson, "utf8") > 256 * 1024) {
      return sendError(reply, 413, "payload_too_large", "Reconciliation payload exceeds 256 KiB");
    }
    const identity = body.executionId + ":" + body.investigationId + ":" + body.sequence;
    const digest = receiptDigest(body);
    const id = "rec_" + randomUUID();
    const now = new Date().toISOString();

    // Idempotency is deliberately first: accepted replay remains valid after
    // the binding is revoked, while an unaccepted next receipt does not.
    const result = db.transaction(() => {
      const existing = db.prepare("SELECT * FROM reconciliation_receipts WHERE receipt_identity=?").get(identity) as ReceiptRow | undefined;
      if (existing) {
        if (existing.payload_digest === digest && existing.binding_id === body.bindingId && existing.service_principal_id === principal.id) {
          return { kind: "replay" as const, row: existing };
        }
        return { kind: "idempotency_conflict" as const };
      }
      const binding = db.prepare("SELECT id FROM project_bindings WHERE id=? AND service_principal_id=? AND state='active'").get(body.bindingId, principal.id);
      if (!binding) return { kind: "binding_inactive" as const };
      const latest = db.prepare("SELECT id,receipt_seq FROM reconciliation_receipts WHERE execution_id=? AND investigation_id=? ORDER BY receipt_seq DESC LIMIT 1")
        .get(body.executionId, body.investigationId) as { id: string; receipt_seq: number } | undefined;
      const expected = (latest?.receipt_seq ?? 0) + 1;
      // Revocation dominates sequence accounting on the error surface: a
      // new receipt against a revoked binding is a 403 regardless of
      // sequence state, because the pair is no longer authorized at all.
      if (body.sequence > expected) return { kind: "sequence_gap" as const, expected };
      if (body.sequence < expected) return { kind: "stale_sequence" as const, expected };
      // The correction-chain invariant is MANDATORY: every receipt after
      // the first in a pair must name the receipt it supersedes, and that
      // receipt must be the pair's current latest. A later receipt without
      // a supersedes reference would leave the freshness projection unable
      // to distinguish a correction from an independent second result.
      if (latest && !body.supersedesReceiptId) {
        return { kind: "missing_supersession" as const, expected };
      }
      if (body.supersedesReceiptId && body.supersedesReceiptId !== latest?.id) {
        return { kind: "invalid_supersession" as const, expected };
      }
      db.prepare("INSERT INTO reconciliation_receipts (id,receipt_identity,execution_id,investigation_id,receipt_seq,binding_id,service_principal_id,payload_digest,payload_json,supersedes_receipt_id,received_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
        .run(id, identity, body.executionId, body.investigationId, body.sequence, body.bindingId, principal.id, digest, payloadJson, body.supersedesReceiptId ?? null, now);
      const row = db.prepare("SELECT * FROM reconciliation_receipts WHERE id=?").get(id) as ReceiptRow;
      return { kind: "created" as const, row };
    })();

    if (result.kind === "replay") return reply.code(200).send({ receipt: receiptView(result.row), replayed: true });
    if (result.kind === "idempotency_conflict") return sendError(reply, 409, "idempotency_conflict", "Receipt identity already exists with different content or authority");
    if (result.kind === "binding_inactive") return sendError(reply, 403, "binding_inactive", "The project binding is inactive or not owned by this service principal");
    if (result.kind === "sequence_gap") return sendError(reply, 409, "sequence_gap", "The next reconciliation sequence has not been accepted", { expectedSequence: result.expected });
    if (result.kind === "stale_sequence") return sendError(reply, 409, "stale_sequence", "The reconciliation sequence is older than expected", { expectedSequence: result.expected });
    if (result.kind === "invalid_supersession") return sendError(reply, 409, "invalid_supersession", "The corrected receipt must supersede the latest receipt for this pair", { expectedSequence: result.expected });
    if (result.kind === "missing_supersession") return sendError(reply, 409, "missing_supersession", "A receipt after the first for this pair must supersede the latest receipt", { expectedSequence: result.expected });
    return reply.code(201).send({ receipt: receiptView(result.row), replayed: false });
  });

  // --- Binding-scoped read routes (catalog + run observation) -------------
  // Every route is pinned to the authenticated principal AND an active
  // binding owned by it; Aviarchy never reads chats outside its bindings.

  app.get("/api/v1/integrations/aviarchy/project-bindings", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:bindings:write");
    if (!principal) return;
    const query = z.object({ aviarchyProjectRef: AviarchyProjectRefV4 }).strict().safeParse(request.query);
    if (!query.success) return sendError(reply, 400, "invalid_request", query.error.message);
    const rows = db.prepare(
      "SELECT id, aviarchy_project_ref, state, created_at, revoked_at, actor_ref FROM project_bindings WHERE aviarchy_project_ref = ? AND service_principal_id = ? ORDER BY created_at DESC",
    ).all(query.data.aviarchyProjectRef, principal.id) as Array<Record<string, unknown>>;
    return {
      bindings: rows.map((row) => ({
        id: row["id"],
        aviarchyProjectRef: row["aviarchy_project_ref"],
        state: row["state"],
        createdAt: row["created_at"],
        revokedAt: row["revoked_at"],
        actorRef: row["actor_ref"],
      })),
    };
  });

  app.get("/api/v1/integrations/aviarchy/catalog/models", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:catalog:read");
    if (!principal) return;
    const rows = db.prepare(
      "SELECT m.id, m.model_id, m.display_name, m.connection_id, c.name AS connection_name, m.context_tokens, m.max_output_tokens, m.reasoning_json FROM models m JOIN connections c ON c.id = m.connection_id WHERE c.enabled = 1 ORDER BY c.name, m.model_id",
    ).all() as Array<Record<string, unknown>>;
    return {
      models: rows.map((row) => ({
        id: row["id"],
        modelId: row["model_id"],
        displayName: row["display_name"],
        connectionId: row["connection_id"],
        connectionName: row["connection_name"],
        contextTokens: row["context_tokens"],
        maxOutputTokens: row["max_output_tokens"],
        // U-2: the verified capability rides to the composer so the effort
        // selector only offers levels the model actually supports.
        reasoning: (() => {
          const raw = row["reasoning_json"];
          if (typeof raw !== "string" || raw.trim() === "") return null;
          try {
            return ReasoningCapability.parse(JSON.parse(raw));
          } catch {
            return null;
          }
        })(),
      })),
    };
  });

  app.get("/api/v1/integrations/aviarchy/catalog/sources", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:catalog:read");
    if (!principal) return;
    // P0-5: sources under any active binding's OWN project (snapshots
    // uploaded for the binding land there) — a fresh binding with a
    // snapshot but no runs yet still sees its material. Never other
    // users' sources.
    const rows = db.prepare(
      "SELECT DISTINCT s.id, s.title, s.kind, s.origin, s.access_scope, s.revision, s.updated_at FROM sources s JOIN project_bindings b ON (s.project_id = b.project_id) WHERE b.service_principal_id = ? AND b.state = 'active' AND s.project_id IS NOT NULL ORDER BY s.updated_at DESC LIMIT 500",
    ).all(principal.id) as Array<Record<string, unknown>>;
    return {
      sources: rows.map((row) => ({
        id: row["id"],
        title: row["title"],
        kind: row["kind"],
        origin: row["origin"],
        accessScope: row["access_scope"],
        revision: row["revision"],
        updatedAt: row["updated_at"],
      })),
    };
  });

}
