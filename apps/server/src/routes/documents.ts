import { z } from "zod";
import type { FastifyInstance } from "fastify";
import { CreateDocumentRequest, ReviseDocumentRequest, ExportDocumentRequest } from "@noesis/contracts";
import { newId } from "@noesis/sources/util";
import { writeDocumentRevision } from "../documents/revision-writer.js";
import type { ServerContext } from "../context.js";
import { redactSecrets } from "../storage/vault.js";
import { validate, notFound, conflict, unprocessable } from "./http.js";

const RestoreDocumentRequest = z.object({
  targetRevision: z.number().int().positive(),
  baseRevision: z.number().int().positive(),
  changeSummary: z.string().max(1000).optional(),
});

function safeFilename(title: string, id: string, revision: number, ext: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return `${slug || id}-r${revision}.${ext}`;
}

/** Documents & versioned deliverables routes (§3.6, §5). */
export function registerDocumentRoutes(
  app: FastifyInstance,
  ctx: Pick<ServerContext, "db">,
): void {
  /** Scoped document listing (by chatId or projectId). */
  app.get("/api/v1/documents", async (request) => {
    const q = request.query as { chatId?: string; projectId?: string };
    let rows: Array<Record<string, unknown>>;
    if (q.chatId) {
      rows = ctx.db
        .prepare("SELECT * FROM documents WHERE chat_id = ? ORDER BY updated_at DESC")
        .all(q.chatId) as Array<Record<string, unknown>>;
    } else if (q.projectId) {
      rows = ctx.db
        .prepare(
          `SELECT d.* FROM documents d
           JOIN chats c ON c.id = d.chat_id
           WHERE c.project_id = ?
           ORDER BY d.updated_at DESC`,
        )
        .all(q.projectId) as Array<Record<string, unknown>>;
    } else {
      rows = ctx.db
        .prepare(
          `SELECT d.* FROM documents d
           JOIN chats c ON c.id = d.chat_id
           WHERE c.temporary = 0
           ORDER BY d.updated_at DESC LIMIT 100`,
        )
        .all() as Array<Record<string, unknown>>;
    }
    return { documents: rows.map(redactSecrets) };
  });

  /** Create a document + meaningful revision 1 atomically from explicit sections or authorized source messages. */
  app.post("/api/v1/documents", async (request, reply) => {
    const body = validate(CreateDocumentRequest, request.body, reply);
    if (!body) return;

    const chat = ctx.db.prepare("SELECT id FROM chats WHERE id = ?").get(body.chatId);
    if (!chat) return notFound(reply, "Chat not found");
    const branch = ctx.db.prepare("SELECT id, chat_id FROM branches WHERE id = ?").get(body.branchId) as
      | { id: string; chat_id: string }
      | undefined;
    if (!branch || branch.chat_id !== body.chatId) return notFound(reply, "Branch not found");

    // Populate revision 1 sections from explicit payload or authorized source messages.
    let initialSections: Array<{ id?: string; title: string; text: string; order?: number }> = [];
    if (body.sections && body.sections.length > 0) {
      initialSections = body.sections;
    } else if (body.sourceMessageIds.length > 0) {
      for (let i = 0; i < body.sourceMessageIds.length; i++) {
        const msgId = body.sourceMessageIds[i]!;
        const msg = ctx.db
          .prepare("SELECT id, role, content FROM messages WHERE id = ? AND chat_id = ?")
          .get(msgId, body.chatId) as { id: string; role: string; content: string } | undefined;
        if (!msg) return notFound(reply, `Source message ${msgId} not found in this chat`);
        initialSections.push({
          id: newId("sec"),
          title: body.sourceMessageIds.length === 1 ? body.title : `Section ${i + 1}`,
          text: msg.content,
          order: i,
        });
      }
    }

    const id = newId("doc");
    const now = new Date().toISOString();
    const tx = ctx.db.transaction(() => {
      ctx.db
        .prepare(
          "INSERT INTO documents (id, chat_id, branch_id, title, format, current_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
        )
        .run(id, body.chatId, body.branchId, body.title, body.format, now, now);
      ctx.db
        .prepare(
          "INSERT INTO document_versions (id, document_id, revision, author, base_revision, sections_json, edit_records_json, change_summary, created_at) VALUES (?, ?, 1, ?, 0, ?, '[]', ?, ?)",
        )
        .run(newId("dv"), id, body.author, JSON.stringify(initialSections), "Initial revision", now);
    });
    tx();

    return reply.code(201).send({
      document: { id, chatId: body.chatId, branchId: body.branchId, title: body.title, format: body.format, currentRevision: 1 },
      sections: initialSections,
    });
  });

  app.get("/api/v1/documents/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const q = request.query as { projectId?: string };
    const doc = ctx.db
      .prepare("SELECT d.*, c.project_id AS chat_project_id FROM documents d JOIN chats c ON c.id = d.chat_id WHERE d.id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!doc) return notFound(reply, "Document not found");
    if (q.projectId && doc["chat_project_id"] !== q.projectId) {
      return notFound(reply, "Document is not in scope for this project");
    }
    const revisions = ctx.db
      .prepare("SELECT * FROM document_versions WHERE document_id = ? ORDER BY revision")
      .all(id) as Array<Record<string, unknown>>;
    return { document: redactSecrets(doc), revisions: revisions.map(redactSecrets) };
  });

  /** Transactional compare-and-set revision creation on baseRevision. */
  app.post("/api/v1/documents/:id/revisions", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(ReviseDocumentRequest, request.body, reply);
    if (!body) return;

    // B3: the ONE shared transactional revision writer. Identity checks and
    // response shaping stay here; compare-and-set, edit-record semantics
    // and provenance carry-forward are the writer's single implementation.
    const tx = () =>
      writeDocumentRevision(ctx.db, {
        documentId: id,
        baseRevision: body.baseRevision,
        author: body.author,
        sections: body.sections as Array<{ id?: string; title?: string; text?: string }>,
        scopedSectionIds: body.scopedSectionIds,
        editRecords: body.editRecords,
        changeSummary: body.changeSummary ?? null,
      });

    const res = tx();
    if (!res.ok && res.status === "not_found") return notFound(reply, "Document not found");
    if (!res.ok && res.status === "conflict") return conflict(reply, "Revision conflict", { expected: body.baseRevision, actual: res.actualRevision });
    if (!res.ok && res.status === "unknown_scope") {
      return unprocessable(reply, "Scoped section ids not found in the base revision", { unknownSectionIds: res.unknownSectionIds });
    }
    if (!res.ok && res.status === "out_of_scope") {
      return unprocessable(reply, "Revision modifies sections outside the declared scope", { sectionId: res.sectionId });
    }
    return { document: { id, currentRevision: res.revision } };
  });

  /** Restore a previous revision as a new immutable revision atomically. */
  app.delete("/api/v1/documents/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    // dependencies has NO FK cascade (plain table): remove rows referencing
    // this document's versions explicitly, inside one transaction with the
    // delete. document_versions rows cascade via FK.
    const versionIds = (ctx.db.prepare("SELECT id FROM document_versions WHERE document_id = ?").all(id) as Array<{ id: string }>).map((v) => v.id);
    const tx = ctx.db.transaction(() => {
      for (const vid of versionIds) {
        ctx.db.prepare("DELETE FROM dependencies WHERE (from_id = ? AND from_kind = 'document_version') OR (to_id = ? AND to_kind = 'document_version')").run(vid, vid);
      }
      const res = ctx.db.prepare("DELETE FROM documents WHERE id = ?").run(id);
      if (res.changes === 0) return false;
      return true;
    });
    const ok = tx();
    if (!ok) return notFound(reply, "Document not found");
    return { ok: true };
  });

  app.post("/api/v1/documents/:id/restore", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(RestoreDocumentRequest, request.body, reply);
    if (!body) return;

    const tx = ctx.db.transaction(() => {
      const doc = ctx.db.prepare("SELECT * FROM documents WHERE id = ?").get(id) as Record<string, unknown> | undefined;
      if (!doc) return { status: "not_found" as const, msg: "Document not found" };
      if (doc["current_revision"] !== body.baseRevision) {
        return { status: "conflict" as const, actual: doc["current_revision"] as number };
      }
      const target = ctx.db
        .prepare("SELECT id, sections_json, edit_records_json FROM document_versions WHERE document_id = ? AND revision = ?")
        .get(id, body.targetRevision) as { id: string; sections_json: string; edit_records_json: string } | undefined;
      if (!target) return { status: "not_found" as const, msg: `Revision ${body.targetRevision} not found` };

      const newRevision = (doc["current_revision"] as number) + 1;
      const now = new Date().toISOString();
      const newVersionId = newId("dv");
      ctx.db
        .prepare(
          "INSERT INTO document_versions (id, document_id, revision, author, base_revision, sections_json, edit_records_json, change_summary, created_at) VALUES (?, ?, ?, 'user', ?, ?, ?, ?, ?)",
        )
        .run(
          newVersionId,
          id,
          newRevision,
          body.baseRevision,
          target.sections_json,
          target.edit_records_json,
          body.changeSummary ?? `Restored from revision ${body.targetRevision}`,
          now,
        );
      // Restored evidence (audit restore-links): the new revision carries the
      // TARGET revision's own dependency set — identical sections must keep
      // the evidence that originally substantiated them. Section-level rows
      // copy too, so per-section attribution survives restore (§append).
      for (const edge of ctx.db
        .prepare("SELECT section_id, claim_id, relation FROM section_claims WHERE version_id = ?")
        .all(target.id) as Array<{ section_id: string; claim_id: string; relation: string }>) {
        ctx.db
          .prepare("INSERT OR IGNORE INTO section_claims (version_id, section_id, claim_id, relation) VALUES (?, ?, ?, ?)")
          .run(newVersionId, edge.section_id, edge.claim_id, edge.relation);
      }
      for (const edge of ctx.db
        .prepare("SELECT to_id AS claim_id FROM dependencies WHERE from_id = ? AND from_kind = 'document_version'")
        .all(target.id) as Array<{ claim_id: string }>) {
        ctx.db
          .prepare(
            "INSERT INTO dependencies (id, from_id, from_kind, to_id, to_kind, created_at) VALUES (?, ?, 'document_version', ?, 'claim', ?)",
          )
          .run(newId("dep"), newVersionId, edge.claim_id, now);
      }
      ctx.db.prepare("UPDATE documents SET current_revision = ?, updated_at = ? WHERE id = ?").run(newRevision, now, id);
      return { status: "ok" as const, currentRevision: newRevision };
    });

    const res = tx();
    if (res.status === "not_found") return notFound(reply, res.msg);
    if (res.status === "conflict") return conflict(reply, "Revision conflict", { expected: body.baseRevision, actual: res.actual });
    return { document: { id, currentRevision: res.currentRevision } };
  });

  /** Export a chosen revision as complete JSON (including sections + editRecords + honest provenance) or Markdown. */
  app.get("/api/v1/documents/:id/export", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(ExportDocumentRequest, request.query ?? {}, reply);
    if (!body) return;
    const doc = ctx.db.prepare("SELECT * FROM documents WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!doc) return notFound(reply, "Document not found");
    const revision = body.revision ?? (doc["current_revision"] as number);
    const version = ctx.db
      .prepare("SELECT * FROM document_versions WHERE document_id = ? AND revision = ?")
      .get(id, revision) as Record<string, unknown> | undefined;
    if (!version) return notFound(reply, "Revision not found");

    const sections = JSON.parse(String(version["sections_json"] ?? "[]")) as Array<{ title: string; text: string }>;
    const editRecords = JSON.parse(String(version["edit_records_json"] ?? "[]")) as unknown[];
    const title = String(doc["title"] ?? id);

    if (body.format === "json") {
      // Frozen evidence chain (audit handoff): the export names the exact
      // claims, their excerpts with locators, the frozen source version IDs
      // and the dependency edges, so a fresh reader can verify the decision
      // against the authorized material without the original session.
      const versionId = String(version["id"] ?? "");
      const evidenceRows = ctx.db
        .prepare(
          `SELECT e.id, e.source_id, e.source_version_id, e.locator, e.excerpt, e.truncated, e.retrieved_at,
                  ce.relation, c.statement, c.id AS claim_id, c.type AS claim_type, c.status AS claim_status
           FROM dependencies d
           JOIN claims c ON c.id = d.to_id AND d.from_kind = 'document_version' AND d.to_kind = 'claim'
           JOIN claim_evidence ce ON ce.claim_id = c.id
           JOIN excerpts e ON e.id = ce.evidence_id
           WHERE d.from_id = ?`,
        )
        .all(versionId) as Array<Record<string, unknown>>;
      const dependencyRows = ctx.db
        .prepare("SELECT from_id, from_kind, to_id, to_kind FROM dependencies WHERE from_id = ?")
        .all(versionId) as Array<Record<string, unknown>>;
      // B4: per-section claim attribution exported explicitly — section IDs
      // are stable, so a fresh reader can verify WHICH section each claim
      // substantiates instead of guessing from prose. Claim status is
      // exported as its FROZEN-AT-PUBLICATION shape: the current row's
      // mutable status is disclosed separately from the historical record.
      const sectionClaimRows = ctx.db
        .prepare("SELECT section_id, claim_id, relation FROM section_claims WHERE version_id = ?")
        .all(versionId) as Array<Record<string, unknown>>;
      reply.header("content-type", "application/json; charset=utf-8");
      reply.header("content-disposition", `attachment; filename="${safeFilename(title, id, revision, "json")}"`);
      return {
        document: redactSecrets(doc),
        revision,
        author: version["author"],
        changeSummary: version["change_summary"] ?? null,
        createdAt: version["created_at"],
        sections,
        editRecords,
        evidence: evidenceRows.map((r) => ({
          evidenceId: r.id,
          claimId: r.claim_id,
          statement: r.statement,
          claimType: r.claim_type,
          claimStatus: r.claim_status,
          relation: r.relation,
          sourceId: r.source_id,
          frozenSourceVersionId: r.source_version_id,
          locator: r.locator,
          excerpt: r.excerpt,
          truncated: r.truncated === 1,
          retrievedAt: r.retrieved_at,
        })),
        dependencies: dependencyRows,
        // B4: which section each exported claim substantiates (stable
        // section IDs; empty when the revision predates section attribution).
        sectionClaims: sectionClaimRows,
        exportMeta: {
          revision,
          // B4 freshness contract: sections/records/evidence above are the
          // frozen publication snapshot; the claim `status` values below the
          // evidence array are read from CURRENT rows and may have changed
          // since publication. Consumers must not treat them as historical
          // observations.
          freshness: "snapshot",
          currentClaimStatusFreshness: "live",
          redaction: "credentials-omitted",
          exportedAt: new Date().toISOString(),
        },
      };
    }

    const lines: string[] = [`# ${title}`, ""];
    for (const section of sections) {
      lines.push(`## ${section.title}`, "", section.text, "");
    }
    // B4 export parity: the Markdown carries the same canonical provenance
    // the JSON does — frozen evidence chain and section→claim attribution in
    // human-readable form. It is a PROJECTION of the JSON DTO, not an
    // independently maintained format: no fields exist here that the JSON
    // omits (and vice versa, modulo rendering).
    const versionId = String(version["id"] ?? "");
    const evidenceRows = ctx.db
      .prepare(
        `SELECT e.id, e.source_id, e.source_version_id, e.locator, e.excerpt, e.truncated, e.retrieved_at,
                ce.relation, c.statement, c.id AS claim_id, c.type AS claim_type, c.status AS claim_status
         FROM dependencies d
         JOIN claims c ON c.id = d.to_id AND d.from_kind = 'document_version' AND d.to_kind = 'claim'
         JOIN claim_evidence ce ON ce.claim_id = c.id
         JOIN excerpts e ON e.id = ce.evidence_id
         WHERE d.from_id = ?`,
      )
      .all(versionId) as Array<Record<string, unknown>>;
    const sectionClaimRows = ctx.db
      .prepare("SELECT section_id, claim_id, relation FROM section_claims WHERE version_id = ?")
      .all(versionId) as Array<Record<string, unknown>>;
    const dependencyRows = ctx.db
      .prepare("SELECT from_id, from_kind, to_id, to_kind FROM dependencies WHERE from_id = ?")
      .all(versionId) as Array<Record<string, unknown>>;
    if (evidenceRows.length > 0 || sectionClaimRows.length > 0) {
      lines.push("---", "## Evidence & dependencies", "");
      for (const e of evidenceRows) {
        // B4 parity: the JSON export keys evidence by `evidenceId`; the
        // Markdown carries the same identifier so a reader can correlate
        // packets across both formats without the application.
        lines.push(
          `- [${e.relation}] evidence ${e.id}: "${e.excerpt}" — ${e.locator} (source ${e.source_id} @ ${e.source_version_id}${e.truncated ? ", truncated" : ""}) substantiates: "${e.statement}" [claim ${e.claim_id}]`,
        );
      }
      for (const sc of sectionClaimRows) {
        lines.push(`- Section \`${sc.section_id}\` ← claim \`${sc.claim_id}\` (${sc.relation})`);
      }
      if (dependencyRows.length > 0) {
        lines.push("", `Dependencies: ${dependencyRows.map((d) => `${d.from_kind}:${d.from_id} → ${d.to_kind}:${d.to_id}`).join("; ")}`);
      }
    }
    lines.push("---", `*Exported revision ${revision} · ${new Date().toISOString()}*`);
    reply.header("content-type", "text/markdown; charset=utf-8");
    reply.header("content-disposition", `attachment; filename="${safeFilename(title, id, revision, "md")}"`);
    return lines.join("\n");
  });
}
