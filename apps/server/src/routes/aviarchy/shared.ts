import { createHash } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  AVIARCHY_SERVICE_SCOPES,
  servicePrincipalHasScope,
  type AuthenticatedServicePrincipal,
  type AviarchyServiceScope,
} from "../../auth/service-principals.js";
import { AviarchyReconciliationRequest as ReconciliationRequest } from "@noesis/contracts";

function currentServicePrincipal(request: FastifyRequest): AuthenticatedServicePrincipal | null {
  return (request as FastifyRequest & { servicePrincipal?: AuthenticatedServicePrincipal }).servicePrincipal ?? null;
}

export function sendError(reply: FastifyReply, status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
  return reply.code(status).send({ error: { code, message, ...extra } });
}

const Scope = z.enum(AVIARCHY_SERVICE_SCOPES);
export const CreatePrincipal = z.object({
  name: z.string().trim().min(1).max(120),
  scopes: z.array(Scope).min(1).max(AVIARCHY_SERVICE_SCOPES.length)
    .refine((scopes) => new Set(scopes).size === scopes.length, "scopes must be unique"),
  expiresAt: z.string().datetime().nullable().optional(),
}).strict();


export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().map((key) => JSON.stringify(key) + ":" + canonicalJson(record[key])).join(",") + "}";
}

export function receiptDigest(body: z.infer<typeof ReconciliationRequest>): string {
  return createHash("sha256").update(canonicalJson({
    bindingId: body.bindingId,
    executionId: body.executionId,
    investigationId: body.investigationId,
    sequence: body.sequence,
    payload: body.payload,
    supersedesReceiptId: body.supersedesReceiptId ?? null,
  })).digest("hex");
}

export function requireScope(request: FastifyRequest, reply: FastifyReply, scope: AviarchyServiceScope): AuthenticatedServicePrincipal | null {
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

export type ReceiptRow = {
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

export function receiptView(row: ReceiptRow): Record<string, unknown> {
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

// Contract schemas shared by the domain registrars (re-exported verbatim).
export {
  AviarchyCreateBindingRequest as CreateBinding,
  AviarchyReconciliationRequest as ReconciliationRequest,
  AviarchyRunSubmissionRequest as RunSubmissionRequest,
  AviarchyProjectRefV4,
  AviarchySourceSnapshotRequest as SourceSnapshotRequest,
  AviarchyDocumentRevisionRequest as AviarchyDocumentRevisionRequestContract,
  AviarchyDecisionReverseRequest as AviarchyDecisionReverseRequestContract,
  AviarchyContextPreviewRequest as AviarchyContextPreviewRequestContract,
} from "@noesis/contracts";

/** Audit F-2: explicit owner-session assertion for credential-lifecycle
 * routes. Tolerates a missing request.user defensively — this guard exists
 * to stay correct even if the global hook's coverage drifts. */
export function assertOwnerSession(request: FastifyRequest, reply: FastifyReply): string | null {
  const user = (request as FastifyRequest & { user?: { id?: string } }).user;
  const userId = typeof user?.id === "string" && user.id.length > 0 ? user.id : null;
  if (!userId) {
    sendError(reply, 401, "unauthorized", "An authenticated owner session is required");
    return null;
  }
  return userId;
}

/** Audit round-3 binding policy, hoisted from the registrar closure (G-2):
 * db-parameterized instead of closure-scoped. Same queries, same semantics. */
export function bindingOwnsChat(db: import("better-sqlite3").Database, bindingId: string, principalId: string, chatId: string): boolean {
  const row = db.prepare(
    "SELECT 1 FROM runs r JOIN project_bindings b ON r.binding_id = b.id WHERE r.binding_id = ? AND b.service_principal_id = ? AND r.chat_id = ? LIMIT 1",
  ).get(bindingId, principalId, chatId);
  return row !== undefined;
}

export function requiresActiveBinding(db: import("better-sqlite3").Database, bindingId: string, principalId: string): boolean {
  const row = db.prepare(
    "SELECT 1 FROM project_bindings WHERE id = ? AND service_principal_id = ? AND state = 'active'",
  ).get(bindingId, principalId);
  return row !== undefined;
}

export function runControlAllowed(db: import("better-sqlite3").Database, bindingId: string, principalId: string, action: string): boolean {
  return action === "cancel" || requiresActiveBinding(db, bindingId, principalId);
}
