import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { ServerContext } from "../context.js";
import type { Repository } from "../db/repository.js";
import {
  AVIARCHY_SERVICE_SCOPES,
  hashServicePrincipalToken,
  servicePrincipalHasScope,
  type AuthenticatedServicePrincipal,
  type AviarchyServiceScope,
} from "../auth/service-principals.js";
import type { ConnectionKind } from "@noesis/contracts";
import { INVESTIGATION_STAGES } from "@noesis/runtime";
import { resolveBehavioralPolicy } from "../behavioral/resolve.js";
import { buildAcceptedInput, decodeAcceptedInput } from "../runs/accepted-input.js";
import { resolveFrozenSources } from "../conversations/submit-turn.js";
import { projectRunBehavioralPolicy } from "../runs/behavioral-view.js";
import { assembleTurnContext } from "../context/assemble-turn.js";
import { resolveModelEffort } from "../conversations/resolve-model-settings.js";
import { ReasoningCapability } from "@noesis/contracts";
import { defaultBudgetFor } from "@noesis/runtime";
import type { WorkScope } from "@noesis/contracts";
import {
  AviarchyCreateBindingRequest as CreateBinding,
  AviarchyReconciliationRequest as ReconciliationRequest,
  AviarchyRunSubmissionRequest as RunSubmissionRequest,
  AviarchyProjectRefV4,
  AviarchySourceSnapshotRequest as SourceSnapshotRequest,
  AviarchyDocumentRevisionRequest as AviarchyDocumentRevisionRequestContract,
  AviarchyDecisionReverseRequest as AviarchyDecisionReverseRequestContract,
  AviarchyContextPreviewRequest as AviarchyContextPreviewRequestContract,
} from "@noesis/contracts";
import { persistSource, persistSnapshot } from "../db/source-store.js";
import { createHash as nodeCreateHash } from "node:crypto";
import { writeSseFrame, MAX_SSE_TICKS } from "./sse-write.js";


function currentServicePrincipal(request: FastifyRequest): AuthenticatedServicePrincipal | null {
  return (request as FastifyRequest & { servicePrincipal?: AuthenticatedServicePrincipal }).servicePrincipal ?? null;
}

function sendError(reply: FastifyReply, status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
  return reply.code(status).send({ error: { code, message, ...extra } });
}

const Scope = z.enum(AVIARCHY_SERVICE_SCOPES);
const CreatePrincipal = z.object({
  name: z.string().trim().min(1).max(120),
  scopes: z.array(Scope).min(1).max(AVIARCHY_SERVICE_SCOPES.length)
    .refine((scopes) => new Set(scopes).size === scopes.length, "scopes must be unique"),
  expiresAt: z.string().datetime().nullable().optional(),
}).strict();


function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().map((key) => JSON.stringify(key) + ":" + canonicalJson(record[key])).join(",") + "}";
}

function receiptDigest(body: z.infer<typeof ReconciliationRequest>): string {
  return createHash("sha256").update(canonicalJson({
    bindingId: body.bindingId,
    executionId: body.executionId,
    investigationId: body.investigationId,
    sequence: body.sequence,
    payload: body.payload,
    supersedesReceiptId: body.supersedesReceiptId ?? null,
  })).digest("hex");
}

function requireScope(request: FastifyRequest, reply: FastifyReply, scope: AviarchyServiceScope): AuthenticatedServicePrincipal | null {
  const principal = currentServicePrincipal(request);
  if (!principal) {
    sendError(reply, 401, "service_principal_required", "A service-principal bearer token is required");
    return null;
  }
  if (!servicePrincipalHasScope(principal, scope)) {
    sendError(reply, 403, "insufficient_scope", "The service principal lacks " + scope);
    return null;
  }
  return principal;
}

type ReceiptRow = {
  id: string;
  receipt_identity: string;
  execution_id: string;
  investigation_id: string;
  receipt_seq: number;
  binding_id: string;
  service_principal_id: string;
  payload_digest: string;
  payload_json: string;
  supersedes_receipt_id: string | null;
  received_at: string;
};

function receiptView(row: ReceiptRow): Record<string, unknown> {
  return {
    id: row.id,
    identity: row.receipt_identity,
    executionId: row.execution_id,
    investigationId: row.investigation_id,
    sequence: row.receipt_seq,
    bindingId: row.binding_id,
    payloadDigest: row.payload_digest,
    payload: JSON.parse(row.payload_json) as unknown,
    supersedesReceiptId: row.supersedes_receipt_id,
    receivedAt: row.received_at,
  };
}

/** Service-side run submission (C5b): Aviarchy submits an investigation run
 * under an EXISTING, ACTIVE binding it does not mint. The endpoint rejects
 * a workScope that is not artifact-producing, an unbound or unknown binding,
 * and a stale connection revision — the same frozen-input discipline the
 * user-facing acceptance path enforces. The run is durable and claimed by
 * the same worker; authority never exceeds the binding. */

export function registerAviarchyRoutes(
  app: FastifyInstance,
  ctx: Pick<ServerContext, "db" | "enqueueRun" | "sources" | "blobs" | "cancelRun">,
  repo: Repository,
): void {
  const db = ctx.db;

  // Owner/session-authenticated service-principal management. The credential
  // is returned once; the database stores only its SHA-256 digest.
  // Defense in depth (audit F-2): these routes mint and revoke long-lived
  // machine credentials, so each asserts human-owner identity EXPLICITLY
  // rather than relying on the global preHandler hook. A future refactor of
  // that hook cannot silently expose principal lifecycle operations. Machine
  // principals (nsp_ bearers) are already excluded globally — this also pins
  // that no machine principal can mint or revoke its own kind.
  const assertOwnerSession = (request: FastifyRequest, reply: FastifyReply): string | null => {
    // request.user is populated only by the global auth hook (session or
    // PAT). Tolerate its absence defensively: this guard's whole purpose is
    // to stay correct even if that hook's coverage drifts (audit F-2).
    const user = (request as FastifyRequest & { user?: { id?: string } }).user;
    const userId = typeof user?.id === "string" && user.id.length > 0 ? user.id : null;
    if (!userId) {
      sendError(reply, 401, "unauthorized", "An authenticated owner session is required");
      return null;
    }
    return userId;
  };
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

  app.get("/api/v1/integrations/aviarchy/bindings/:bindingId/runs", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:runs:read");
    if (!principal) return;
    const { bindingId } = request.params as { bindingId: string };
    const binding = db.prepare("SELECT id FROM project_bindings WHERE id = ? AND service_principal_id = ?").get(bindingId, principal.id) as { id: string } | undefined;
    if (!binding) return sendError(reply, 404, "binding_not_found", "The referenced binding does not exist for this service principal");
    const rows = db.prepare(
      "SELECT id, chat_id, state, work_scope, model_id, created_at, finished_at, error FROM runs WHERE binding_id = ? ORDER BY created_at DESC LIMIT 200",
    ).all(bindingId) as Array<Record<string, unknown>>;
    return {
      runs: rows.map((row) => ({
        runId: row["id"],
        chatId: row["chat_id"],
        state: row["state"],
        workScope: row["work_scope"],
        modelId: row["model_id"],
        createdAt: row["created_at"],
        finishedAt: row["finished_at"],
        error: row["error"],
      })),
    };
  });

  app.get("/api/v1/integrations/aviarchy/bindings/:bindingId/runs/:runId", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:runs:read");
    if (!principal) return;
    const { bindingId, runId } = request.params as { bindingId: string; runId: string };
    const run = db.prepare(
      "SELECT r.id, r.chat_id, r.state, r.work_scope, r.model_id, r.created_at, r.finished_at, r.error, r.assistant_message_id, r.frozen_input_json FROM runs r JOIN project_bindings b ON (r.binding_id = b.id) WHERE r.id = ? AND r.binding_id = ? AND b.service_principal_id = ?",
    ).get(runId, bindingId, principal.id) as Record<string, unknown> | undefined;
    if (!run) return sendError(reply, 404, "run_not_found", "The referenced run does not exist for this binding");
    let assistantMessage: Record<string, unknown> | null = null;
    const assistantMessageId = run["assistant_message_id"];
    if (typeof assistantMessageId === "string") {
      const row = db.prepare("SELECT id, content, status, created_at FROM messages WHERE id = ?").get(assistantMessageId) as Record<string, unknown> | undefined;
      // Contract shape (AviarchyRunDetailView.assistantMessage): the view
      // is camelCase; the raw SQLite row must not leak `created_at`.
      if (row) assistantMessage = { id: row["id"], content: row["content"], status: row["status"], createdAt: row["created_at"] };
    }
    return {
      run: {
        runId: run["id"],
        chatId: run["chat_id"],
        state: run["state"],
        workScope: run["work_scope"],
        modelId: run["model_id"],
        createdAt: run["created_at"],
        finishedAt: run["finished_at"],
        error: run["error"],
        // §behavioral: same accepted-snapshot + integrity/drift verdicts the
        // in-app run detail exposes — Aviarchy Research mode must be able to
        // audit the governing policy, not discover it silently.
        ...projectRunBehavioralPolicy(run),
      },
      assistantMessage,
    };
  });

  app.get("/api/v1/integrations/aviarchy/bindings/:bindingId/runs/:runId/artifacts", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:runs:read");
    if (!principal) return;
    const { bindingId, runId } = request.params as { bindingId: string; runId: string };
    const authorized = db.prepare(
      "SELECT r.id FROM runs r JOIN project_bindings b ON (r.binding_id = b.id) WHERE r.id = ? AND r.binding_id = ? AND b.service_principal_id = ?",
    ).get(runId, bindingId, principal.id);
    if (!authorized) return sendError(reply, 404, "run_not_found", "The referenced run does not exist for this binding");
    // Artifact-producing runs publish document versions with origin_run_id.
    const rows = db.prepare(
      "SELECT dv.document_id, dv.revision, dv.change_summary, dv.sections_json, dv.created_at, d.title FROM document_versions dv JOIN documents d ON (d.id = dv.document_id) WHERE dv.origin_run_id = ? ORDER BY dv.revision DESC",
    ).all(runId) as Array<Record<string, unknown>>;
    // U-2: citations come from the run's VALIDATED evidence (the events the
    // evidence store appended after verbatim matching) — never fabricated.
    type EvidenceCitation = { evidenceId: string; locator: string; excerptDigest: string };
    const citations: EvidenceCitation[] = [];
    for (const event of repo.runs.listEvents(runId, 0)) {
      if (event.type !== "evidence.added") continue;
      try {
        const payload = JSON.parse(event.payload_json) as { evidenceId?: string; locator?: string; excerptDigest?: string };
        if (payload.evidenceId && payload.locator) {
          citations.push({
            evidenceId: payload.evidenceId,
            locator: payload.locator,
            excerptDigest: payload.excerptDigest ?? "",
          });
        }
      } catch {
        // A malformed event frame is skipped, not fatal.
      }
    }
    return {
      artifacts: rows.map((row) => ({
        documentId: row["document_id"],
        title: row["title"],
        revision: row["revision"],
        changeSummary: row["change_summary"],
        sections: JSON.parse(String(row["sections_json"] ?? "null")),
        citations,
        createdAt: row["created_at"],
      })),
    };
  });

  // P0-5: workspace snapshot ingest — Aviarchy pushes project files under
  // its binding BEFORE submitting a run, so the run's sourceScopeIds
  // resolve under the binding's deterministic project scope. Digest
  // dedupe: re-uploading identical content replays the same version.
  app.post("/api/v1/integrations/aviarchy/bindings/:bindingId/sources/snapshot", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:runs:submit");
    if (!principal) return;
    const { bindingId } = request.params as { bindingId: string };
    const binding = db.prepare(
      "SELECT id, project_id FROM project_bindings WHERE id = ? AND service_principal_id = ? AND state = 'active'",
    ).get(bindingId, principal.id) as { id: string; project_id: string | null } | undefined;
    if (!binding) return sendError(reply, 404, "binding_not_found", "The referenced binding does not exist for this service principal");
    const parsed = SourceSnapshotRequest.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, "invalid_request", parsed.error.message);
    const body = parsed.data;
    // Path-traversal and size bounds: a snapshot is workspace material,
    // never an archive-slip write primitive.
    for (const file of body.files) {
      if (file.path.includes("..") || file.path.startsWith("/") || file.path.includes("\\")) {
        return sendError(reply, 400, "invalid_request", `path escapes the snapshot root: ${file.path}`);
      }
    }
    // Digest matches the snapshot composite the ingest builds
    // (sha256 of "path:fileSha256" lines) so a re-upload of IDENTICAL
    // content replays the same version — dedupe by construction.
    const digest = body.contentDigest ?? nodeCreateHash("sha256")
      .update(
        body.files
          .map((f) => `${f.path}:${nodeCreateHash("sha256").update(f.content, "utf8").digest("hex")}`)
          .join("\n"),
      )
      .digest("hex");
    const existing = db.prepare(
      "SELECT v.id AS version_id, v.source_id FROM source_versions v JOIN sources s ON (v.source_id = s.id) WHERE s.project_id = ? AND s.title = ? AND v.content_hash = ? ORDER BY v.observed_at DESC LIMIT 1",
    ).get(binding.project_id, body.title, digest) as { version_id: string; source_id: string } | undefined;
    if (existing) {
      return reply.code(200).send({ sourceId: existing.source_id, versionId: existing.version_id, replayed: true });
    }
    const record = ctx.sources.createSource({
      chatId: null,
      projectId: binding.project_id,
      title: body.title,
      kind: "text",
      origin: "aviarchy",
      locator: `aviarchy://${bindingId}/${body.title}`,
      accessScope: "project",
    });
    persistSource(db, record);
    const snapshot = await ctx.sources.ingest({
      sourceId: record.id,
      pages: body.files.map((f) => ({ path: f.path, text: f.content })),
    });
    persistSnapshot(db, ctx.blobs, snapshot);
    return reply.code(201).send({ sourceId: record.id, versionId: snapshot.versionId, replayed: false });
  });

  // U-1: binding-scoped live observation — the same SSE frames the
  // in-app run view streams (status, deltas, tool/evidence/usage,
  // terminal), replayable from a cursor so a reconnect never misses.
  app.get("/api/v1/integrations/aviarchy/bindings/:bindingId/runs/:runId/events", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:runs:read");
    if (!principal) return;
    const { bindingId, runId } = request.params as { bindingId: string; runId: string };
    const run = db.prepare(
      "SELECT r.id, r.state, r.state_version FROM runs r JOIN project_bindings b ON (r.binding_id = b.id) WHERE r.id = ? AND r.binding_id = ? AND b.service_principal_id = ?",
    ).get(runId, bindingId, principal.id) as { id: string; state: string; state_version: number } | undefined;
    if (!run) return sendError(reply, 404, "run_not_found", "The referenced run does not exist for this binding");
    const lastEventIdHeader = request.headers["last-event-id"];
    const afterSeqRaw = (request.query as { afterSeq?: string }).afterSeq;
    const raw = typeof lastEventIdHeader === "string" ? lastEventIdHeader : afterSeqRaw;
    const afterSeq = Number.parseInt(raw ?? "0", 10) || 0;

    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const TERMINAL_STATES = new Set(["completed", "partial", "failed", "cancelled"]);
    let cursor = afterSeq;
    let closed = false;
    let finish: (() => void) | null = null;
    // H-2: ONE close handler; it ends the stream through finish() so the
    // keepalive interval and bus subscription are always released.
    request.raw.on("close", () => {
      closed = true;
      finish?.();
    });
    // PERF-2 + H-2: backpressure-safe frame writes via the shared helper —
    // awaits drain without leaking close/drain/error listeners per frame.
    const sendFrame = (seq: number, type: string, at: string, payload: unknown): Promise<void> =>
      writeSseFrame(reply.raw, request.raw, () => closed, seq, type, at, payload);
    const flush = async (): Promise<void> => {
      for (;;) {
        if (closed) return;
        const events = repo.runs.listEvents(runId, cursor);
        if (events.length === 0) return;
        for (const e of events) await sendFrame(e.seq, e.type, e.at, JSON.parse(e.payload_json));
        cursor = events[events.length - 1]!.seq;
        if (events.length >= 500) await new Promise((r) => setImmediate(r));
      }
    };
    await flush();
    let current = db.prepare("SELECT state FROM runs WHERE id = ?").get(runId) as { state: string } | undefined;
    if (!current || TERMINAL_STATES.has(current.state)) {
      reply.raw.end();
      return reply;
    }
    // Event-driven streaming (audit Perf-4, same design as the in-app
    // route): bus notifications flush after each commit; the 5s timer is
    // only a keepalive/safety net. Replaces the 250 ms SQLite poll.
    let ended = false;
    let ticks = 0;
    let keepalive: NodeJS.Timeout | null = null;
    let unsub: (() => void) | null = null;
    // H-2: bounded stream lifetime — a paused run must not hold the socket
    // and timer forever. At the cap we end the stream; SSE clients
    // reconnect with Last-Event-ID and resume from the cursor.
    const MAX_SSE_TICKS_LOCAL = MAX_SSE_TICKS;
    finish = (): void => {
      if (ended) return;
      ended = true;
      unsub?.();
      if (keepalive != null) {
        clearInterval(keepalive);
        keepalive = null;
      }
      reply.raw.end();
    };
    let flushing = false;
    let pending = false;
    const terminal = async (): Promise<boolean> => {
      current = db.prepare("SELECT state FROM runs WHERE id = ?").get(runId) as { state: string } | undefined;
      if (!current || TERMINAL_STATES.has(current.state)) {
        await flush();
        return true;
      }
      return false;
    };
    const onWake = (): void => {
      if (closed || ended || flushing) {
        pending = flushing;
        return;
      }
      flushing = true;
      void (async () => {
        try {
          await flush();
          if (await terminal()) {
            finish();
            return;
          }
        } catch {
          finish();
          return;
        }
        flushing = false;
        if (pending && !closed && !ended) {
          pending = false;
          onWake();
        }
      })();
    };
    unsub = repo.runs.eventBus.subscribe(runId, onWake);
    // Recurring fallback (audit round-3, same rationale as the in-app
    // route): re-check state every 5 s and emit a real SSE keepalive so a
    // missed wake or a proxy idle timeout cannot strand the stream.
    keepalive = setInterval(() => {
      // Fix 4 (audit): a destroyed/ended socket ends the stream instead of
      // letting the write throw on every tick.
      if (closed || ended || reply.raw.destroyed || reply.raw.writableEnded) {
        finish();
        return;
      }
      ticks += 1;
      if (ticks >= MAX_SSE_TICKS_LOCAL) {
        finish();
        return;
      }
      try {
        reply.raw.write(": keepalive\n\n");
      } catch {
        finish();
        return;
      }
      onWake();
    }, 5000);
    keepalive.unref?.();
    if (await terminal()) {
      finish();
      return reply;
    }
    return reply;
  });

  // U-1: binding-scoped run control — pause | resume | steer | cancel on
  // a run this principal's binding owns, delegating to the same durable
  // control path as the in-app actions.
  app.post("/api/v1/integrations/aviarchy/bindings/:bindingId/runs/:runId/actions", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:runs:submit");
    if (!principal) return;
    const { bindingId, runId } = request.params as { bindingId: string; runId: string };
    const body = request.body as { action?: string; text?: string; commandId?: string } | null;
    const action = body?.action;
    if (action !== "pause" && action !== "resume" && action !== "steer" && action !== "cancel") {
      return sendError(reply, 400, "invalid_request", "action must be one of pause | resume | steer | cancel");
    }
    const run = db.prepare(
      "SELECT r.id, r.state, r.state_version FROM runs r JOIN project_bindings b ON (r.binding_id = b.id) WHERE r.id = ? AND r.binding_id = ? AND b.service_principal_id = ?",
    ).get(runId, bindingId, principal.id) as { id: string; state: string; state_version: number } | undefined;
    if (!run) return sendError(reply, 404, "run_not_found", "The referenced run does not exist for this binding");
    // Revocation policy: resume/steer are new work on existing runs — a
    // revoked binding cannot drive the run forward. Cancel remains the only
    // emergency stop; pause is a control action a revoked binding must not
    // exercise on a run it can no longer resume (runControlAllowed contract
    // at the predicate definition is authoritative — no per-route exceptions).
    if (!runControlAllowed(bindingId, principal.id, action)) {
      return sendError(reply, 403, "binding_revoked", "The referenced binding is revoked; only cancel is available");
    }
    if (action === "pause") {
      if (run.state !== "running" && run.state !== "queued") {
        return sendError(reply, 422, "invalid_state", `Run is ${run.state}; only a running or queued run can pause`);
      }
      db.prepare(
        "INSERT INTO run_control (run_id, paused, next_stage_index, active_elapsed_ms, command_seq, updated_at) VALUES (?, 1, 0, 0, 0, ?) ON CONFLICT(run_id) DO UPDATE SET paused = 1, updated_at = excluded.updated_at",
      ).run(runId, new Date().toISOString());
      return { ok: true, action };
    }
    if (action === "resume") {
      const ctrl = db.prepare("SELECT paused FROM run_control WHERE run_id = ?").get(runId) as { paused: number } | undefined;
      if (!ctrl?.paused || run.state !== "paused") return sendError(reply, 422, "invalid_state", `Run is ${run.state}; only a paused run can resume`);
      db.prepare("UPDATE run_control SET paused = 0, updated_at = ? WHERE run_id = ?").run(new Date().toISOString(), runId);
      db.prepare("UPDATE runs SET state = 'queued', state_version = state_version + 1 WHERE id = ? AND state = 'paused'").run(runId);
      // P0-E: a queued run nobody enqueues is a zombie — wake the worker.
      ctx.enqueueRun?.(runId);
      return { ok: true, action };
    }
    if (action === "steer") {
      if (run.state !== "running" && run.state !== "paused") {
        return sendError(reply, 422, "invalid_state", `Run is ${run.state}; steering applies to running or paused runs`);
      }
      const text = body?.text;
      const commandId = body?.commandId;
      if (!text || typeof text !== "string" || !commandId || typeof commandId !== "string") {
        return sendError(reply, 422, "invalid_request", "steer requires text and commandId");
      }
      const seqRow = db.prepare("SELECT COALESCE(MAX(seq),0) AS n FROM run_commands WHERE run_id = ?").get(runId) as { n: number };
      const scopedId = `${runId}:${commandId}`;
      try {
        db.prepare("INSERT INTO run_commands (id, run_id, seq, action, payload_json, applied, created_at) VALUES (?, ?, ?, 'steer', ?, 0, ?)")
          .run(scopedId, runId, seqRow.n + 1, JSON.stringify({ text }), new Date().toISOString());
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        if (msg.includes("UNIQUE") || msg.includes("PRIMARY KEY")) return { ok: true, action };
        throw err;
      }
      return { ok: true, action };
    }
    // cancel
    const res = repo.runs.cancelRunAtomic(runId, run.state_version, "cancelled by Aviarchy");
    if (!res.ok) {
      return sendError(reply, res.reason === "already_terminal" ? 409 : 409, "invalid_state", `Run is ${run.state}`);
    }
    ctx.cancelRun(runId);
    for (const child of db.prepare("SELECT id, state_version FROM runs WHERE parent_run_id = ? OR root_run_id = ?").all(runId, runId) as Array<{ id: string; state_version: number }>) {
      repo.runs.cancelRunAtomic(child.id, child.state_version, "cancelled by Aviarchy (child)");
      ctx.cancelRun(child.id);
    }
    return { ok: true, action: "cancel" };
  });

  app.post("/api/v1/integrations/aviarchy/runs", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:runs:submit");
    if (!principal) return;
    const parsed = RunSubmissionRequest.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, "invalid_request", parsed.error.message);
    const body = parsed.data;

    // Idempotency-first (mirrors the turn path): an accepted submission
    // replays even if the binding was revoked since — the acceptance facts
    // are durable; a mismatched key is a conflict, never a new run.
    // Machine principals are not user rows: the run attributes to the
    // server's owner account (the bootstrap user), with the principal
    // recorded in the frozen input and message settings for audit.
    const ownerRow = db.prepare("SELECT id FROM users ORDER BY created_at ASC LIMIT 1").get() as { id: string } | undefined;
    const userId: string | undefined = ownerRow?.id;
    if (!userId) return sendError(reply, 503, "no_owner", "No owner user exists to attribute the submitted run");
    // The idempotency key is namespaced by principal: two service principals
    // (or a human turn) sharing a raw key must never collide or leak runs
    // across principals. The digest includes the principal id for the same
    // reason.
    const scopedKey = `sp:${principal.id}:run:${body.idempotencyKey}`;
    const requestDigest = createHash("sha256").update(JSON.stringify({ op: "aviarchy_run_submit", principalId: principal.id, body })).digest("hex");
    // The WHOLE acceptance path runs inside ONE transaction: replay/conflict
    // reads, binding authority, catalog resolution, chat/branch creation,
    // source freezing, decode validation, and every insert commit or roll
    // back together. A validation failure can never leave an orphaned chat,
    // and concurrent duplicate submissions serialize on the idempotency key
    // (UNIQUE) instead of racing to a 500.
    const submit = db.transaction((): { status: number; kind: string; payload?: Record<string, unknown>; errorPayload?: { code: string; message: string; details?: Record<string, unknown> } } => {
      // Idempotency-first (mirrors the turn path): an accepted submission
      // replays even if the binding was revoked since — the acceptance facts
      // are durable; a mismatched key is a conflict, never a new run.
      const prior = db.prepare("SELECT request_digest, response_json FROM idempotency WHERE user_id = ? AND key = ?").get(userId, scopedKey) as { request_digest: string; response_json: string } | undefined;
      if (prior) {
        if (prior.request_digest === requestDigest) return { status: 202, kind: "replay", payload: { ...JSON.parse(prior.response_json), replayed: true } };
        return { status: 409, kind: "idempotency_conflict", errorPayload: { code: "idempotency_conflict", message: "Idempotency key reused with a different payload" } };
      }

      // Authority: the binding must exist, be ACTIVE, and belong to THIS
      // principal. The project ref is derived from the binding — a client
      // never asserts one.
      const binding = db.prepare("SELECT id, state FROM project_bindings WHERE id = ? AND service_principal_id = ?").get(body.bindingId, principal.id) as { id: string; state: string } | undefined;
      if (!binding) return { status: 404, kind: "binding_not_found", errorPayload: { code: "binding_not_found", message: "The referenced binding does not exist for this service principal" } };
      if (binding.state !== "active") return { status: 403, kind: "binding_inactive", errorPayload: { code: "binding_inactive", message: "The referenced binding is revoked; new runs are refused" } };

      // The model must resolve in the catalog with a live connection; the
      // frozen revision pins the transport the same way turn acceptance does.
      const catalogRow = db.prepare("SELECT connection_id, model_id FROM models WHERE id = ?").get(body.modelRefId) as { connection_id: string; model_id: string } | undefined;
      if (!catalogRow) return { status: 422, kind: "unknown_model", errorPayload: { code: "unknown_model", message: "modelRefId does not resolve in the catalog", details: { modelRefId: body.modelRefId } } };
      // R-5: the connection is resolved BEFORE the effort selection so the
      // frozen wire field matches submit-turn.ts (reasoning_effort for
      // chat_completions) instead of relying on adapter-side normalization.
      const connection = db.prepare("SELECT kind, enabled FROM connections WHERE id = ?").get(catalogRow.connection_id) as { kind: string; enabled: number } | undefined;
      if (!connection || connection.enabled === 0) return { status: 422, kind: "connection_unavailable", errorPayload: { code: "connection_unavailable", message: "The model's connection is missing or disabled" } };
      // U-2: the effort selection resolves AT ACCEPTANCE and freezes into
      // the job — an explicit effort the model cannot honour is a 422
      // here, never a silent degradation at claim time.
      const effortRes = resolveModelEffort({
        db,
        connectionId: catalogRow.connection_id,
        modelId: catalogRow.model_id,
        connectionKind: connection.kind as ConnectionKind,
        requestedEffort: body.effort,
        detail: body.detail,
        workScope: body.workScope,
        text: body.objective,
      });
      if (!effortRes.ok) {
        return { status: 422, kind: "incompatible_effort", errorPayload: { code: "incompatible_effort", message: effortRes.message } };
      }
      // The revision is the connection's OWN monotonic config_revision column —
      // exactly what getConnectionRevision() reads for turn acceptance.
      const revision = db.prepare("SELECT config_revision AS revision FROM connections WHERE id = ?").get(catalogRow.connection_id) as { revision: number } | undefined;
      if (!revision) return { status: 422, kind: "connection_unavailable", errorPayload: { code: "connection_unavailable", message: "The model's connection has no frozen configuration revision" } };

      // Target chat: an existing chat owned by the integration, or a new one
      // (projected under the binding's project ref for traceability).
      let chatId = body.chatId;
      if (chatId) {
        const chat = db.prepare("SELECT id FROM chats WHERE id = ?").get(chatId);
        if (!chat) return { status: 404, kind: "chat_not_found", errorPayload: { code: "chat_not_found", message: "The referenced chat does not exist" } };
      } else {
        const newChatId = "chat_" + randomUUID();
        // P0-5: the chat is projected under the binding's deterministic
        // project so binding-scoped sources resolve for every run.
        const bindingProject = db.prepare("SELECT project_id FROM project_bindings WHERE id = ?").get(body.bindingId) as { project_id: string | null } | undefined;
        db.prepare("INSERT INTO chats (id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
          .run(newChatId, bindingProject?.project_id ?? null, "Aviarchy: " + body.objective.slice(0, 50), new Date().toISOString(), new Date().toISOString());
        chatId = newChatId;
      }
      const branch = db.prepare("SELECT id, head_message_id FROM branches WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1").get(chatId) as { id: string; head_message_id: string | null } | undefined
        ?? (() => {
          const id = "branch_" + randomUUID();
          db.prepare("INSERT INTO branches (id, chat_id, parent_id, head_message_id, created_at) VALUES (?, ?, NULL, NULL, ?)").run(id, chatId, new Date().toISOString());
          return { id, head_message_id: null as string | null };
        })();

      // Sources must exist, be in scope for the target chat, and have an
      // indexed snapshot version BEFORE any mutation — same discipline as
      // turn acceptance (§1 F).
      const chatProject = db.prepare("SELECT project_id FROM chats WHERE id = ?").get(chatId) as { project_id: string | null } | undefined;
      const sourceRes = resolveFrozenSources(ctx, { chatId, projectId: chatProject?.project_id ?? null, sourceScopeIds: body.sourceScopeIds });
      if (!sourceRes.ok) return { status: sourceRes.outcome === "not_found" ? 404 : 422, kind: "invalid_sources", errorPayload: { code: "invalid_sources", message: sourceRes.message } };
      const sourceVersionIds = sourceRes.refs.map((r) => r.versionId);

    const now = new Date().toISOString();
    const userMessageId = "msg_" + randomUUID();
    const assistantMessageId = "msg_" + randomUUID();
    const runId = "run_" + randomUUID();
    const frozen = buildAcceptedInput({
      operation: "turn",
      payload: {
        text: body.objective,
        workScope: body.workScope,
        detail: body.detail,
        connectionId: catalogRow.connection_id,
        modelId: catalogRow.model_id,
        connectionConfigRevision: revision.revision,
        sourceScopeIds: body.sourceScopeIds,
        sourceVersionIds,
        sourceRefs: sourceRes.refs,
        liveTools: false,
        acceptedTools: [],
        acceptedToolBindings: [],
        // U-2: the resolved selection freezes — the worker re-resolves
        // nothing, so what Aviarchy accepted is exactly what runs.
        effortSelection: effortRes.selection,
        // §behavioral: integration-created runs carry the owner default
        // (review P1-A). Machine principals do not choose methodology; the
        // resolved snapshot freezes here inside the acceptance transaction.
        behavioralPolicy: resolveBehavioralPolicy(
          db,
          userId,
          null,
          INVESTIGATION_STAGES,
        ).accepted,
        ...(body.writeFormat && body.workScope === "write" ? { writeFormat: body.writeFormat } : {}),
        ...(body.subagents ? { subagents: body.subagents } : {}),
        aviarchy: { bindingId: binding.id, principalId: principal.id },
      },
    });
      // Acceptance contract: the frozen job MUST decode as executable before
      // any row is written — a job the worker would fail at claim time is
      // rejected here instead (fail-closed at the boundary).
      const decodeCheck = decodeAcceptedInput(JSON.stringify(frozen));
      if (!decodeCheck.executable) return { status: 422, kind: "unacceptable_input", errorPayload: { code: "unacceptable_input", message: "The constructed job failed acceptance validation", details: { reason: decodeCheck.reason, message: decodeCheck.message } } };

      {
      const head = (db.prepare("SELECT head_message_id FROM branches WHERE id = ?").get(branch.id) as { head_message_id: string | null }).head_message_id;
      db.prepare("INSERT INTO messages (id, chat_id, branch_id, parent_message_id, role, content, status, settings_json, usage_json, context_excluded, created_at) VALUES (?, ?, ?, ?, 'user', ?, 'complete', ?, NULL, 0, ?)")
        .run(userMessageId, chatId, branch.id, head, body.objective, JSON.stringify({ aviarchy: { principalId: principal.id, bindingId: binding.id } }), now);
      // Full-text index mirrors the conversations repo contract (search
      // parity for integration-created turns).
      db.prepare("INSERT INTO message_fts (message_id, content) VALUES (?, ?)").run(userMessageId, body.objective);
      db.prepare("UPDATE branches SET head_message_id = ? WHERE id = ?").run(userMessageId, branch.id);
      db.prepare("INSERT INTO messages (id, chat_id, branch_id, parent_message_id, role, content, status, settings_json, usage_json, context_excluded, created_at) VALUES (?, ?, ?, ?, 'assistant', '', 'streaming', ?, NULL, 0, ?)")
        .run(assistantMessageId, chatId, branch.id, userMessageId, JSON.stringify({ aviarchy: { principalId: principal.id }, workScope: body.workScope }), now);
      db.prepare("UPDATE branches SET head_message_id = ? WHERE id = ?").run(assistantMessageId, branch.id);
      db.prepare("UPDATE chats SET active_branch_id = ?, updated_at = ? WHERE id = ?").run(branch.id, now, chatId);
      // `frozen` is the buildAcceptedInput OBJECT; the column stores its
      // JSON form. Passing the raw object made better-sqlite3 treat the
      // argument list as object-binding form — "Too few parameter values".
      db.prepare(
        "INSERT INTO runs (id, chat_id, branch_id, parent_message_id, state, state_version, work_scope, connection_id, model_id, binding_id, budget_json, frozen_input_json, consumed_json, lease_owner, lease_expires_at, fencing_generation, error, created_at, started_at, finished_at) VALUES (?, ?, ?, ?, 'queued', 1, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL, ?, NULL, NULL)",
      ).run(
        runId, chatId, branch.id, userMessageId, body.workScope, catalogRow.connection_id, catalogRow.model_id, binding.id,
        JSON.stringify(defaultBudgetFor(body.workScope as WorkScope)), JSON.stringify(frozen),
        JSON.stringify({ modelCalls: 0, toolReads: 0, activeWallClockMs: 0, inputTokens: 0, outputTokens: 0 }), now,
      );

      db.prepare("UPDATE runs SET assistant_message_id = ? WHERE id = ?").run(assistantMessageId, runId);
      // The stored payload is the EXACT public response body (minus the
      // replay flag) so a replay returns an identical shape.
      const publicPayload = { runId, chatId, branchId: branch.id, bindingId: binding.id, workScope: body.workScope };
      db.prepare("INSERT INTO idempotency (id, user_id, key, request_digest, response_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run("idem_" + randomUUID(), userId, scopedKey, requestDigest, JSON.stringify(publicPayload), now);
      return { status: 202, kind: "created", payload: { ...publicPayload, replayed: false } };
      }
    });
    const result = submit();
    if (result.kind === "created") {
      ctx.enqueueRun?.(result.payload?.runId as string);
      return reply.code(result.status).send(result.payload);
    }
    if (result.errorPayload) {
      return sendError(reply, result.status, result.errorPayload.code, result.errorPayload.message, result.errorPayload.details);
    }
    return reply.code(result.status).send(result.payload);
  });

  // ---------------------------------------------------------------------------
  // W1: binding-scoped reads for Aviarchy's native Research surface —
  // multi-turn threads, documents (+ optimistic-concurrency revisions),
  // branch decisions (+ reversal), and context budget preview. Every route
  // re-verifies binding ownership (id + service_principal_id) before any
  // row leaves the server; authority never exceeds the binding.
  // ---------------------------------------------------------------------------

  // PERF-1: the former bindingOwnedChatIds + `IN (${placeholders})` list
  // shape had two failure modes: an unbounded DISTINCT scan on every call
  // and a bind-parameter crash past SQLite's cap (~999/32766 chats).
  // Single-chat routes now use an O(1) EXISTS check; the list route uses
  // one paginated CTE with pre-aggregated counts (no correlated subqueries,
  // no IN list at all).
  const bindingOwnsChat = (bindingId: string, principalId: string, chatId: string): boolean => {
    const row = db.prepare(
      "SELECT 1 FROM runs r JOIN project_bindings b ON r.binding_id = b.id WHERE r.binding_id = ? AND b.service_principal_id = ? AND r.chat_id = ? LIMIT 1",
    ).get(bindingId, principalId, chatId);
    return row !== undefined;
  };

  // Binding revocation policy (audit round-3), encoded centrally:
  //  - requiresActiveBinding: new work (new runs, new receipts, new source
  //    snapshots, context preview) — a revoked binding cannot start anything.
  //  - runControlAllowed: resume/steer are NEW work on existing runs —
  //    blocked after revocation. Cancel remains an emergency stop (allowed).
  //  - Historic readback (runs, events, artifacts, documents, decisions,
  //    chats/messages) stays available after revocation for audit purposes;
  //    the accepted-receipt replay exception is unchanged.
  const requiresActiveBinding = (bindingId: string, principalId: string): boolean => {
    const row = db.prepare(
      "SELECT 1 FROM project_bindings WHERE id = ? AND service_principal_id = ? AND state = 'active'",
    ).get(bindingId, principalId);
    return row !== undefined;
  };
  const runControlAllowed = (bindingId: string, principalId: string, action: string): boolean =>
    action === "cancel" || requiresActiveBinding(bindingId, principalId);

  app.get("/api/v1/integrations/aviarchy/bindings/:bindingId/chats", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:runs:read");
    if (!principal) return;
    const { bindingId } = request.params as { bindingId: string };
    const binding = db.prepare(
      "SELECT id FROM project_bindings WHERE id = ? AND service_principal_id = ?",
    ).get(bindingId, principal.id) as { id: string } | undefined;
    if (!binding) return sendError(reply, 404, "binding_not_found", "The referenced binding does not exist for this service principal");
    const query = request.query as { limit?: string; offset?: string };
    const limit = Math.min(Math.max(Number(query.limit ?? 50) || 50, 1), 200);
    const offset = Math.max(Number(query.offset ?? 0) || 0, 0);
    // H-3 (audit): one single-pass query — ROW_NUMBER() breaks the
    // same-millisecond duplicate that MAX(created_at) produced, message
    // counting is scoped to the page (not a whole-table GROUP BY), and the
    // branch lookup is a windowed JOIN instead of an N+1 per row.
    const rows = db.prepare(
      `WITH scoped AS (
         SELECT DISTINCT chat_id FROM runs WHERE binding_id = ? AND chat_id IS NOT NULL
       ),
       paged AS (
         SELECT c.id, c.title, c.updated_at
         FROM scoped s JOIN chats c ON c.id = s.chat_id
         ORDER BY c.updated_at DESC LIMIT ? OFFSET ?
       ),
       latest_run AS (
         SELECT chat_id, id AS last_run_id, state AS last_run_state, work_scope,
                ROW_NUMBER() OVER (PARTITION BY chat_id ORDER BY created_at DESC, rowid DESC) AS rn
         FROM runs WHERE binding_id = ? AND chat_id IN (SELECT id FROM paged)
       ),
       latest_branch AS (
         SELECT chat_id, id AS branch_id,
                ROW_NUMBER() OVER (PARTITION BY chat_id ORDER BY created_at DESC, rowid DESC) AS rn
         FROM branches WHERE chat_id IN (SELECT id FROM paged)
       ),
       counted AS (
         SELECT chat_id, COUNT(*) AS message_count
         FROM messages WHERE chat_id IN (SELECT id FROM paged)
         GROUP BY chat_id
       )
       SELECT p.id, p.title, p.updated_at,
              b.branch_id, l.last_run_id, l.last_run_state, l.work_scope,
              COALESCE(m.message_count, 0) AS message_count
       FROM paged p
       LEFT JOIN latest_run l ON l.chat_id = p.id AND l.rn = 1
       LEFT JOIN latest_branch b ON b.chat_id = p.id AND b.rn = 1
       LEFT JOIN counted m ON m.chat_id = p.id
       ORDER BY p.updated_at DESC`,
    ).all(bindingId, limit, offset, bindingId) as Array<Record<string, unknown>>;
    return {
      chats: rows.map((row) => ({
        chatId: row["id"],
        title: row["title"],
        branchId: (row["branch_id"] as string | undefined) ?? null,
        lastRunId: row["last_run_id"],
        lastRunState: row["last_run_state"],
        workScope: row["work_scope"],
        messageCount: row["message_count"],
        updatedAt: row["updated_at"],
      })),
    };
  });

  app.get("/api/v1/integrations/aviarchy/bindings/:bindingId/chats/:chatId/messages", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:runs:read");
    if (!principal) return;
    const { bindingId, chatId } = request.params as { bindingId: string; chatId: string };
    if (!bindingOwnsChat(bindingId, principal.id, chatId)) return sendError(reply, 404, "chat_not_found", "The referenced chat does not exist under this binding");
    const chat = db.prepare("SELECT id, title, project_id, created_at, updated_at FROM chats WHERE id = ?").get(chatId) as Record<string, unknown> | undefined;
    if (!chat) return sendError(reply, 404, "chat_not_found", "Chat not found");
    const messages = db.prepare(
      "SELECT id, branch_id, parent_message_id, role, content, status, settings_json, usage_json, created_at FROM messages WHERE chat_id = ? ORDER BY created_at ASC LIMIT 1000",
    ).all(chatId) as Array<Record<string, unknown>>;
    const runs = db.prepare(
      "SELECT id, state, work_scope, assistant_message_id, created_at, finished_at FROM runs WHERE chat_id = ? AND binding_id = ? ORDER BY created_at ASC",
    ).all(chatId, bindingId) as Array<Record<string, unknown>>;
    return {
      chat: { chatId: chat["id"], title: chat["title"], projectId: chat["project_id"], createdAt: chat["created_at"], updatedAt: chat["updated_at"] },
      activeBranchId: runs.length > 0 ? (db.prepare("SELECT branch_id FROM messages WHERE id = ?").get(runs[runs.length - 1]!["assistant_message_id"]) as { branch_id: string } | undefined)?.branch_id ?? (messages[messages.length - 1]?.["branch_id"] as string | undefined) : (messages[messages.length - 1]?.["branch_id"] as string | undefined),
      messages: messages.map((m) => ({
        id: m["id"],
        branchId: m["branch_id"],
        parentMessageId: m["parent_message_id"],
        role: m["role"],
        content: m["content"],
        status: m["status"],
        settings: m["settings_json"] ? JSON.parse(String(m["settings_json"])) : null,
        usage: m["usage_json"] ? JSON.parse(String(m["usage_json"])) : null,
        createdAt: m["created_at"],
      })),
      runs: runs.map((r) => ({
        runId: r["id"],
        state: r["state"],
        workScope: r["work_scope"],
        assistantMessageId: r["assistant_message_id"],
        createdAt: r["created_at"],
        finishedAt: r["finished_at"],
      })),
    };
  });

  app.get("/api/v1/integrations/aviarchy/bindings/:bindingId/documents", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:runs:read");
    if (!principal) return;
    const { bindingId } = request.params as { bindingId: string };
    const bindingRow = db.prepare("SELECT id FROM project_bindings WHERE id = ? AND service_principal_id = ?").get(bindingId, principal.id) as { id: string } | undefined;
    if (!bindingRow) return sendError(reply, 404, "binding_not_found", "The referenced binding does not exist for this service principal");
    // PERF-1: scope via the binding join instead of an IN list — same
    // isolation, no bind-parameter cap, one index-backed scan.
    const rows = db.prepare(
      `SELECT DISTINCT d.id, d.chat_id, d.branch_id, d.title, d.format, d.current_revision, d.created_at, d.updated_at,
        (SELECT v.id FROM document_versions v WHERE v.document_id = d.id ORDER BY v.revision DESC LIMIT 1) AS latest_version_id
       FROM documents d
       JOIN runs r ON r.chat_id = d.chat_id AND r.binding_id = ?
       JOIN project_bindings b ON b.id = r.binding_id AND b.service_principal_id = ?
       ORDER BY d.updated_at DESC LIMIT 200`,
    ).all(bindingId, principal.id) as Array<Record<string, unknown>>;
    return {
      documents: rows.map((row) => ({
        documentId: row["id"],
        chatId: row["chat_id"],
        branchId: row["branch_id"],
        title: row["title"],
        format: row["format"],
        currentRevision: row["current_revision"],
        latestVersionId: row["latest_version_id"],
        createdAt: row["created_at"],
        updatedAt: row["updated_at"],
      })),
    };
  });

  app.get("/api/v1/integrations/aviarchy/bindings/:bindingId/documents/:documentId", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:runs:read");
    if (!principal) return;
    const { bindingId, documentId } = request.params as { bindingId: string; documentId: string };
    const doc = db.prepare("SELECT * FROM documents WHERE id = ?").get(documentId) as Record<string, unknown> | undefined;
    if (!doc || !bindingOwnsChat(bindingId, principal.id, doc["chat_id"] as string)) return sendError(reply, 404, "document_not_found", "The referenced document does not exist under this binding");
    const revisions = db.prepare(
      "SELECT id, revision, author, base_revision, sections_json, edit_records_json, change_summary, created_at FROM document_versions WHERE document_id = ? ORDER BY revision ASC",
    ).all(documentId) as Array<Record<string, unknown>>;
    return {
      document: {
        documentId: doc["id"],
        chatId: doc["chat_id"],
        branchId: doc["branch_id"],
        title: doc["title"],
        format: doc["format"],
        currentRevision: doc["current_revision"],
        createdAt: doc["created_at"],
        updatedAt: doc["updated_at"],
      },
      revisions: revisions.map((r) => ({
        versionId: r["id"],
        revision: r["revision"],
        author: r["author"],
        baseRevision: r["base_revision"],
        sections: JSON.parse(String(r["sections_json"] ?? "[]")),
        editRecords: JSON.parse(String(r["edit_records_json"] ?? "[]")),
        changeSummary: r["change_summary"],
        createdAt: r["created_at"],
      })),
    };
  });

  const AviarchyDocumentRevisionRequest = AviarchyDocumentRevisionRequestContract.strict();

  app.post("/api/v1/integrations/aviarchy/bindings/:bindingId/documents/:documentId/revisions", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:runs:submit");
    if (!principal) return;
    const { bindingId, documentId } = request.params as { bindingId: string; documentId: string };
    // Document mutation is new work: a revoked binding cannot append
    // revisions (same policy class as new runs/receipts).
    if (!requiresActiveBinding(bindingId, principal.id)) {
      return sendError(reply, 403, "binding_revoked", "The referenced binding is revoked; document edits are refused");
    }
    const doc = db.prepare("SELECT * FROM documents WHERE id = ?").get(documentId) as Record<string, unknown> | undefined;
    if (!doc || !bindingOwnsChat(bindingId, principal.id, doc["chat_id"] as string)) return sendError(reply, 404, "document_not_found", "The referenced document does not exist under this binding");
    const parsed = AviarchyDocumentRevisionRequest.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, "invalid_request", parsed.error.message);
    const body = parsed.data;
    // Optimistic concurrency, mirroring the in-app documents route: a stale
    // base revision is a 409 with the ACTUAL current revision so the
    // editor's conflict banner can offer a reload-and-rebase. The read,
    // check, insert, and conditional update run in ONE transaction with a
    // `AND current_revision = ?` guard — two concurrent writers with the
    // same base revision cannot both win (one gets 409, never a 500 or a
    // lost update).
    const result = db.transaction(() => {
      const current = db.prepare("SELECT current_revision FROM documents WHERE id = ?").get(documentId) as { current_revision: number } | undefined;
      if (!current || current.current_revision !== body.baseRevision) {
        return { conflict: true as const, actual: current?.current_revision ?? null };
      }
      const newRevision = current.current_revision + 1;
      const now = new Date().toISOString();
      const versionId = `dv_${randomUUID()}`;
      // H-5 (audit): carry forward the base revision's structured edit
      // records — an Aviarchy-pushed revision must not silently erase the
      // Write-mode/in-app edit history.
      const baseRow = db
        .prepare("SELECT edit_records_json FROM document_versions WHERE document_id = ? AND revision = ?")
        .get(documentId, body.baseRevision) as { edit_records_json: string } | undefined;
      const carriedEditRecordsJson = baseRow?.edit_records_json ?? "[]";
      db.prepare(
        "INSERT INTO document_versions (id, document_id, revision, author, base_revision, sections_json, edit_records_json, change_summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(versionId, documentId, newRevision, body.author, body.baseRevision, JSON.stringify(body.sections), carriedEditRecordsJson, body.changeSummary ?? null, now);
      const upd = db.prepare("UPDATE documents SET current_revision = ?, updated_at = ? WHERE id = ? AND current_revision = ?").run(newRevision, now, documentId, current.current_revision);
      if (upd.changes !== 1) return { conflict: true as const, actual: current.current_revision };
      return { conflict: false as const, newRevision, versionId };
    })();
    if (result.conflict) {
      return reply.code(409).send({ error: { code: "revision_conflict", message: "Revision conflict", expected: body.baseRevision, actualRevision: result.actual } });
    }
    return { document: { documentId, currentRevision: result.newRevision }, versionId: result.versionId };
  });

  app.get("/api/v1/integrations/aviarchy/bindings/:bindingId/branches/:branchId/decisions", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:runs:read");
    if (!principal) return;
    const { bindingId, branchId } = request.params as { bindingId: string; branchId: string };
    const branch = db.prepare("SELECT chat_id FROM branches WHERE id = ?").get(branchId) as { chat_id: string } | undefined;
    if (!branch || !bindingOwnsChat(bindingId, principal.id, branch.chat_id)) return sendError(reply, 404, "branch_not_found", "The referenced branch does not exist under this binding");
    const rows = db.prepare("SELECT * FROM decisions WHERE branch_id = ? ORDER BY created_at ASC").all(branchId) as Array<Record<string, unknown>>;
    return {
      decisions: rows.map((r) => ({
        id: r["id"],
        branchId: r["branch_id"],
        selectedOption: r["selected_option"],
        authorizingTurnId: r["authorizing_turn_id"],
        rationale: r["rationale"],
        alternatives: JSON.parse(String(r["alternatives_json"] ?? "[]")),
        constraints: JSON.parse(String(r["constraints_json"] ?? "[]")),
        affectedClaims: JSON.parse(String(r["affected_claims_json"] ?? "[]")),
        reversalConditions: JSON.parse(String(r["reversal_conditions_json"] ?? "[]")),
        supersededBy: r["superseded_by"],
        topic: (r["topic"] as string | null | undefined) ?? null,
        createdAt: r["created_at"],
      })),
    };
  });

  const AviarchyDecisionReverseRequest = AviarchyDecisionReverseRequestContract.strict();

  app.post("/api/v1/integrations/aviarchy/bindings/:bindingId/branches/:branchId/decisions/:decisionId/reverse", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:runs:submit");
    if (!principal) return;
    const { bindingId, branchId, decisionId } = request.params as { bindingId: string; branchId: string; decisionId: string };
    // Reversal is new work: a revoked binding cannot change decisions.
    if (!requiresActiveBinding(bindingId, principal.id)) {
      return sendError(reply, 403, "binding_revoked", "The referenced binding is revoked; decision reversals are refused");
    }
    const branch = db.prepare("SELECT chat_id FROM branches WHERE id = ?").get(branchId) as { chat_id: string } | undefined;
    if (!branch || !bindingOwnsChat(bindingId, principal.id, branch.chat_id)) return sendError(reply, 404, "branch_not_found", "The referenced branch does not exist under this binding");
    const original = db.prepare("SELECT * FROM decisions WHERE id = ?").get(decisionId) as Record<string, unknown> | undefined;
    if (!original || original["branch_id"] !== branchId) return sendError(reply, 404, "decision_not_found", "The referenced decision does not exist under this branch");
    if (original["superseded_by"] != null) return sendError(reply, 422, "already_superseded", "Decision has already been superseded; reverse the CURRENT decision instead");
    const parsed = AviarchyDecisionReverseRequest.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, "invalid_request", parsed.error.message);
    // Branch-local reversal discipline (mirrors the in-app route): the
    // authorizing turn must be a run pinned to THIS branch. AND binds
    // tighter than OR, so a flat OR-chain would let any branchless run from
    // any chat authorize a reversal here; a single conjunction avoids both.
    const turn = db.prepare("SELECT id FROM runs WHERE id = ? AND chat_id = ? AND branch_id = ?").get(parsed.data.authorizingTurnId, branch.chat_id, branchId) as { id: string } | undefined;
    if (!turn) return sendError(reply, 422, "invalid_turn", "Authorizing turn is not on the decision's branch; reversals are branch-local");
    const reversalId = `dec_${randomUUID()}`;
    const tx = db.transaction(() => {
      const upd = db.prepare("UPDATE decisions SET superseded_by = ? WHERE id = ? AND superseded_by IS NULL").run(reversalId, decisionId);
      if (upd.changes !== 1) return false; // lost the race to a concurrent reversal
      // H-4 (audit): the reversal row inherits the original's topic so a
      // topic-scoped accept after reversal supersedes the reversal too.
      db.prepare(
        "INSERT INTO decisions (id, branch_id, selected_option, authorizing_turn_id, rationale, alternatives_json, constraints_json, affected_claims_json, reversal_conditions_json, superseded_by, topic, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)",
      ).run(
        reversalId,
        branchId,
        `(reversed) ${String(original["selected_option"])}`,
        parsed.data.authorizingTurnId,
        `Reversal: ${parsed.data.reason} (original rationale: ${String(original["rationale"])})`,
        String(original["alternatives_json"] ?? "[]"),
        String(original["constraints_json"] ?? "[]"),
        String(original["affected_claims_json"] ?? "[]"),
        String(original["reversal_conditions_json"] ?? "[]"),
        original["topic"] ?? null,
        new Date().toISOString(),
      );
    });
    if (tx() === false) return sendError(reply, 409, "already_superseded", "A concurrent reversal superseded this decision first; reverse the CURRENT decision instead");
    return { decision: { id: reversalId, reversed: decisionId } };
  });

  const AviarchyContextPreviewRequest = AviarchyContextPreviewRequestContract.strict();

  app.post("/api/v1/integrations/aviarchy/bindings/:bindingId/context/preview", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:runs:read");
    if (!principal) return;
    const { bindingId } = request.params as { bindingId: string };
    const bindingRow = db.prepare("SELECT id FROM project_bindings WHERE id = ? AND service_principal_id = ?").get(bindingId, principal.id) as { id: string } | undefined;
    if (!bindingRow) return sendError(reply, 404, "binding_not_found", "The referenced binding does not exist for this service principal");
    // Revocation policy: preview models dispatch for a NEW turn — it needs
    // an active binding, same as POST /runs.
    if (!requiresActiveBinding(bindingId, principal.id)) {
      return sendError(reply, 403, "binding_revoked", "The referenced binding is revoked; context preview is unavailable");
    }
    const parsed = AviarchyContextPreviewRequest.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, "invalid_request", parsed.error.message);
    const body = parsed.data;
    if (!bindingOwnsChat(bindingId, principal.id, body.chatId)) return sendError(reply, 404, "chat_not_found", "The referenced chat does not exist under this binding");
    // Same estimator the in-app context preview uses — the numbers Aviarchy
    // renders must equal what dispatch would actually consume.
    const chat = db.prepare("SELECT project_id FROM chats WHERE id = ?").get(body.chatId) as { project_id: string | null } | undefined;
    // Source eligibility mirrors resolveFrozenSources (submit-turn) EXACTLY —
    // chat-scoped, owner-scoped, and project-scoped sources are accepted for
    // dispatch, so the preview must accept the same set or its numbers can
    // diverge from what a submitted run would actually consume.
    for (const sourceId of body.sourceScopeIds) {
      const record = ctx.sources.getSource(sourceId);
      const eligible = record && (record.chatId === body.chatId || record.accessScope === "owner" || (record.accessScope === "project" && record.projectId != null && record.projectId === chat?.project_id));
      if (!eligible) return sendError(reply, 404, "source_not_in_scope", `Source ${sourceId} is not in scope for this chat`);
    }
    // Branch binding: an explicit branchId must belong to body.chatId —
    // looking up by ID alone let a foreign chat's branch be previewed.
    let branchId = body.branchId ?? (db.prepare("SELECT b.id FROM branches b WHERE b.chat_id = ? ORDER BY b.created_at DESC LIMIT 1").get(body.chatId) as { id: string } | undefined)?.id;
    if (!branchId) return sendError(reply, 404, "no_branch", "The referenced chat has no branch");
    const branchRow = db.prepare("SELECT id, head_message_id FROM branches WHERE id = ? AND chat_id = ?").get(branchId, body.chatId) as { id: string; head_message_id: string | null } | undefined;
    if (!branchRow) return sendError(reply, 404, "branch_not_found", "The referenced branch does not belong to this chat");
    const branchHeadMessageId = branchRow.head_message_id;
    let connectionId: string | null = null;
    let modelId: string | null = null;
    if (body.modelRefId) {
      const row = db.prepare("SELECT connection_id, model_id FROM models WHERE id = ?").get(body.modelRefId) as { connection_id: string; model_id: string } | undefined;
      if (row) { connectionId = row.connection_id; modelId = row.model_id; }
    }
    // The preview must estimate what DISPATCH would consume (its comment's
    // own contract). POST /runs runs as the bootstrap owner with the owner's
    // behavioral policy frozen — the service principal row is not a user
    // row, so resolving against `principal.id` would silently drop owner
    // instructions, memories, and the behavioral policy block.
    const ownerRow = db.prepare("SELECT id FROM users ORDER BY created_at ASC LIMIT 1").get() as { id: string } | undefined;
    if (!ownerRow) return sendError(reply, 409, "no_owner", "Server has no owner account; cannot estimate dispatch context");
    const behavioral = resolveBehavioralPolicy(db, ownerRow.id, null, INVESTIGATION_STAGES);
    const assembled = assembleTurnContext(
      { db: ctx.db, sources: ctx.sources, blobs: ctx.blobs },
      {
        chatId: body.chatId,
        branchId,
        includeHeadMessageId: branchHeadMessageId,
        text: body.text,
        sourceScopeIds: body.sourceScopeIds,
        userId: ownerRow.id,
        behavioralPolicyText: behavioral.text,
        connectionId,
        modelId,
        maxOutputTokens: body.maxOutputTokens ?? null,
      },
    );
    return {
      preview: {
        chatId: body.chatId,
        branchId,
        headMessageId: branchHeadMessageId,
        report: assembled.report,
        messageCount: assembled.messages.length,
        modelContextTokens: assembled.modelContextTokens,
        effectiveOutputReserve: assembled.effectiveOutputReserve,
        behavioralPolicy: {
          profileId: behavioral.accepted.profileId,
          explicitlySelected: behavioral.accepted.explicitlySelected,
          moduleIds: behavioral.accepted.moduleIds,
        },
      },
    };
  });
}
