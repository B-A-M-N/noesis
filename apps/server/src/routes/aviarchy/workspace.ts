/** Workspace surface routes (G-2): chats, messages, documents, revisions,
 * decisions, context preview. Extracted verbatim from routes/aviarchy.ts. */
import { type FastifyInstance } from "fastify";
import type { ServerContext } from "../../context.js";
import type { Repository } from "../../db/repository.js";
import { sendError, requireScope } from "./shared.js";
import { AviarchyDocumentRevisionRequestContract, AviarchyDecisionReverseRequestContract, AviarchyContextPreviewRequestContract } from "./shared.js";
import { bindingOwnsChat, requiresActiveBinding } from "./shared.js";
import { writeDocumentRevision } from "../../documents/revision-writer.js";
import { randomUUID } from "node:crypto";
import { resolveBehavioralPolicy } from "../../behavioral/resolve.js";
import { INVESTIGATION_STAGES } from "@noesis/runtime";
import { assembleTurnContext } from "../../context/assemble-turn.js";

export function registerAviarchyWorkspace(app: FastifyInstance, ctx: Pick<ServerContext, "db" | "enqueueRun" | "sources" | "blobs" | "cancelRun">, _repo: Repository): void {
  const db = ctx.db;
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
    if (!bindingOwnsChat(db, bindingId, principal.id, chatId)) return sendError(reply, 404, "chat_not_found", "The referenced chat does not exist under this binding");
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
    if (!doc || !bindingOwnsChat(db, bindingId, principal.id, doc["chat_id"] as string)) return sendError(reply, 404, "document_not_found", "The referenced document does not exist under this binding");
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
    if (!requiresActiveBinding(db, bindingId, principal.id)) {
      return sendError(reply, 403, "binding_revoked", "The referenced binding is revoked; document edits are refused");
    }
    const doc = db.prepare("SELECT * FROM documents WHERE id = ?").get(documentId) as Record<string, unknown> | undefined;
    if (!doc || !bindingOwnsChat(db, bindingId, principal.id, doc["chat_id"] as string)) return sendError(reply, 404, "document_not_found", "The referenced document does not exist under this binding");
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
    // B3: the shared transactional revision writer. The Aviarchy path now
    // gets the SAME provenance carry-forward as the in-app route — pushing
    // a revision through the integration previously dropped per-section
    // evidence and document-level dependency edges (review §B3).
    const result = db.transaction(() => {
      const r = writeDocumentRevision(db, {
        documentId,
        baseRevision: body.baseRevision,
        author: body.author,
        sections: body.sections,
        scopedSectionIds: body.scopedSectionIds,
        // H-5 semantics preserved: Aviarchy never sends editRecords — the
        // base revision's structured records carry forward untouched.
        editRecords: undefined,
        changeSummary: body.changeSummary ?? null,
      });
      if (!r.ok) {
        if (r.status === "conflict") return { conflict: true as const, actual: r.actualRevision };
        if (r.status === "unknown_scope") return { unknownScope: true as const, unknownSectionIds: r.unknownSectionIds };
        if (r.status === "out_of_scope") return { outOfScope: true as const, sectionId: r.sectionId };
        return { notFound: true as const };
      }
      return { conflict: false as const, newRevision: r.revision, versionId: r.versionId };
    })();
    if ("notFound" in result && result.notFound) {
      return reply.code(404).send({ error: { code: "document_not_found", message: "Document not found" } });
    }
    if ("unknownScope" in result && result.unknownScope) {
      return reply.code(422).send({ error: { code: "unknown_scope", message: "Scoped section ids not found in the base revision", unknownSectionIds: result.unknownSectionIds } });
    }
    if ("outOfScope" in result && result.outOfScope) {
      return reply.code(422).send({ error: { code: "out_of_scope", message: "Revision modifies sections outside the declared scope", sectionId: result.sectionId } });
    }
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
    if (!branch || !bindingOwnsChat(db, bindingId, principal.id, branch.chat_id)) return sendError(reply, 404, "branch_not_found", "The referenced branch does not exist under this binding");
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
    if (!requiresActiveBinding(db, bindingId, principal.id)) {
      return sendError(reply, 403, "binding_revoked", "The referenced binding is revoked; decision reversals are refused");
    }
    const branch = db.prepare("SELECT chat_id FROM branches WHERE id = ?").get(branchId) as { chat_id: string } | undefined;
    if (!branch || !bindingOwnsChat(db, bindingId, principal.id, branch.chat_id)) return sendError(reply, 404, "branch_not_found", "The referenced branch does not exist under this binding");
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
    if (!requiresActiveBinding(db, bindingId, principal.id)) {
      return sendError(reply, 403, "binding_revoked", "The referenced binding is revoked; context preview is unavailable");
    }
    const parsed = AviarchyContextPreviewRequest.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, "invalid_request", parsed.error.message);
    const body = parsed.data;
    if (!bindingOwnsChat(db, bindingId, principal.id, body.chatId)) return sendError(reply, 404, "chat_not_found", "The referenced chat does not exist under this binding");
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
