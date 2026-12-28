import { z } from "zod";
import type { FastifyInstance } from "fastify";
import { CreateDocumentRequest, ReviseDocumentRequest, ExportDocumentRequest } from "@noesis/contracts";
import { newId } from "@noesis/sources/util";
import type { ServerContext } from "../context.js";
import { redactSecrets } from "../storage/vault.js";
import { validate, notFound, conflict } from "./http.js";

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

    const tx = ctx.db.transaction(() => {
      const doc = ctx.db.prepare("SELECT * FROM documents WHERE id = ?").get(id) as Record<string, unknown> | undefined;
      if (!doc) return { status: "not_found" as const };
      if (doc["current_revision"] !== body.baseRevision) {
        return { status: "conflict" as const, actual: doc["current_revision"] as number };
      }
      const newRevision = (doc["current_revision"] as number) + 1;
      const now = new Date().toISOString();
      const newVersionId = newId("dv");
      // Phase 6b (reviewer §5.3): an OMITTED editRecords field means the
      // client did not touch the structured edit list (e.g. a manual title
      // or paragraph save) — carry the base revision's records forward.
      // An EXPLICIT empty array is an intentional removal and is stored as
      // such. The old `?? []` default silently emptied the new revision's
      // edit list on every manual save.
      let effectiveEditRecords: unknown[];
      if (body.editRecords === undefined) {
        const baseRow = ctx.db
          .prepare("SELECT edit_records_json FROM document_versions WHERE document_id = ? AND revision = ?")
          .get(id, body.baseRevision) as { edit_records_json: string } | undefined;
        effectiveEditRecords = baseRow ? (JSON.parse(baseRow.edit_records_json) as unknown[]) : [];
      } else {
        effectiveEditRecords = body.editRecords;
      }
      ctx.db
        .prepare(
          "INSERT INTO document_versions (id, document_id, revision, author, base_revision, sections_json, edit_records_json, change_summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          newVersionId,
          id,
          newRevision,
          body.author,
          body.baseRevision,
          JSON.stringify(body.sections),
          JSON.stringify(effectiveEditRecords),
          body.changeSummary ?? null,
          now,
        );
      // Provenance (§append): per-section evidence carry-forward. Each
      // UNCHANGED section keeps its own claims; a changed or newly added
      // section inherits nothing until revalidated — never silently claimed.
      // Stable section IDs come from the model publisher (or are matched by
      // title when the client preserved them); legacy revisions without
      // section rows fall back to the document-level dependency copy only
      // when the ENTIRE document is unchanged.
      const priorVersionId = ctx.db
        .prepare("SELECT id FROM document_versions WHERE document_id = ? AND revision = ?")
        .get(id, body.baseRevision) as { id: string } | undefined;
      if (priorVersionId) {
        const priorSections = JSON.parse(
          (ctx.db.prepare("SELECT sections_json FROM document_versions WHERE id = ?").get(priorVersionId.id) as { sections_json: string }).sections_json,
        ) as Array<{ id?: string; title?: string; text?: string }>;
        const canonSection = (s: { title?: string; text?: string }) => JSON.stringify([s.title ?? null, s.text ?? null]);
        const priorById = new Map(priorSections.filter((s) => s.id).map((s) => [s.id as string, s]));
        const priorByCanon = new Map(priorSections.map((s) => [canonSection(s), s]));
        // Build the section→claim map for the prior version: prefer seeded
        // section rows (migration 16 publisher); fall back to deriving them
        // from the version-level dependency edges by claim statement.
        const seeded = ctx.db
          .prepare("SELECT section_id, claim_id, relation FROM section_claims WHERE version_id = ?")
          .all(priorVersionId.id) as Array<{ section_id: string; claim_id: string; relation: string }>;
        let sectionEdges = seeded;
        if (seeded.length === 0) {
          // §F: never infer support by phrase matching. Legacy versions with
          // only document-level edges keep that honest scope — the edges are
          // carried forward at the document level (below), not re-attributed
          // to whichever section happens to contain the claim text.
          sectionEdges = [];
        }
        const copiedClaims = new Set<string>();
        for (const sec of body.sections as Array<{ id?: string; title?: string; text?: string }>) {
          const prior = (sec.id ? priorById.get(sec.id) : undefined) ?? priorByCanon.get(canonSection(sec));
          if (!prior || canonSection(prior) !== canonSection(sec)) continue;
          // Unchanged section: copy its own claims.
          const secId = prior.id ?? sec.id;
          for (const edge of sectionEdges.filter((e) => e.section_id === secId)) {
            ctx.db
              .prepare("INSERT OR IGNORE INTO section_claims (version_id, section_id, claim_id, relation) VALUES (?, ?, ?, ?)")
              .run(newVersionId, secId!, edge.claim_id, edge.relation);
            copiedClaims.add(edge.claim_id);
          }
        }
        // Document-level dependency edges: carry forward the claims still
        // referenced by any preserved section (export reads these). Legacy
        // document-wide references remain when no finer attribution exists.
        if (sectionEdges.length > 0) {
          for (const claimId of copiedClaims) {
            ctx.db
              .prepare(
                "INSERT INTO dependencies (id, from_id, from_kind, to_id, to_kind, created_at) VALUES (?, ?, 'document_version', ?, 'claim', ?)",
              )
              .run(newId("dep"), newVersionId, claimId, now);
          }
        } else {
          // §F honest scope: when only document-level attribution exists
          // (legacy rows or an omitted citation mapping), the edges stay at
          // their document-level scope as long as ANY prior section is
          // preserved unchanged. A new editorial note inherits nothing —
          // but it also cannot erase document-level provenance. Never
          // re-attributed to individual sections; whole-document equality
          // is not required (an appended note does not void prior support).
          const preservedAny = (body.sections as Array<{ id?: string; title?: string; text?: string }>).some(
            (sec) => {
              const prior = (sec.id ? priorById.get(sec.id) : undefined) ?? priorByCanon.get(canonSection(sec));
              return prior != null && canonSection(prior) === canonSection(sec);
            },
          );
          if (preservedAny) {
            for (const edge of ctx.db
              .prepare("SELECT to_id AS claim_id FROM dependencies WHERE from_id = ? AND from_kind = 'document_version'")
              .all(priorVersionId.id) as Array<{ claim_id: string }>) {
              ctx.db
                .prepare(
                  "INSERT INTO dependencies (id, from_id, from_kind, to_id, to_kind, created_at) VALUES (?, ?, 'document_version', ?, 'claim', ?)",
                )
                .run(newId("dep"), newVersionId, edge.claim_id, now);
            }
          }
        }
      }
      ctx.db.prepare("UPDATE documents SET current_revision = ?, updated_at = ? WHERE id = ?").run(newRevision, now, id);
      return { status: "ok" as const, currentRevision: newRevision };
    });

    const res = tx();
    if (res.status === "not_found") return notFound(reply, "Document not found");
    if (res.status === "conflict") return conflict(reply, "Revision conflict", { expected: body.baseRevision, actual: res.actual });
    return { document: { id, currentRevision: res.currentRevision } };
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
        exportMeta: {
          revision,
          freshness: "snapshot",
          redaction: "credentials-omitted",
          exportedAt: new Date().toISOString(),
        },
      };
    }

    const lines: string[] = [`# ${title}`, ""];
    for (const section of sections) {
      lines.push(`## ${section.title}`, "", section.text, "");
    }
    lines.push("---", `*Exported revision ${revision} · ${new Date().toISOString()}*`);
    reply.header("content-type", "text/markdown; charset=utf-8");
    reply.header("content-disposition", `attachment; filename="${safeFilename(title, id, revision, "md")}"`);
    return lines.join("\n");
  });
}
