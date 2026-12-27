import type Database from "better-sqlite3";

type CitationDb = Database.Database;

export interface RawMessageRow {
  id: string;
  chat_id: string;
  branch_id: string;
  parent_message_id: string | null;
  role: string;
  content: string;
  status: string;
  settings_json: string | null;
  usage_json: string | null;
  parts_json?: string | null;
  context_excluded?: number;
  created_at: string;
}

/**
 * Serialize a message row to the contracts Message DTO (camelCase, typed
 * settings/usage). Pass db to resolve citations for completed answers.
 */
export function toMessageDTO(row: RawMessageRow, db?: CitationDb): Record<string, unknown> {
  return {
    id: row.id,
    chatId: row.chat_id,
    branchId: row.branch_id,
    parentId: row.parent_message_id,
    role: row.role,
    content: row.content,
    status: row.status,
    contextExcluded: row.context_excluded === 1,
    settings: row.settings_json ? JSON.parse(row.settings_json) : null,
    usage: row.usage_json ? JSON.parse(row.usage_json) : null,
    createdAt: row.created_at,
    citations: db ? messageCitations(db, row.id) : [],
  };
}

/**
 * Batched page serializer (audit Perf-1): toMessageDTO for a page costs 1-3
 * citation queries PER message (up to 240 queries per 80-message page).
 * This helper resolves citations for the whole page in at most two `IN`
 * queries — exact message links, then the run→document fallback for
 * assistant messages with no direct links — and groups by message. User
 * and system messages skip citation lookups entirely.
 */
export function toMessageDTOs(rows: RawMessageRow[], db?: CitationDb): Array<Record<string, unknown>> {
  const assistantIds = rows.filter((r) => r.role === "assistant").map((r) => r.id);
  const citationsById = new Map<string, Array<Record<string, unknown>>>();
  if (db && assistantIds.length > 0) {
    const citationRow = (r: Record<string, unknown>) => ({
      evidenceId: r.evidence_id,
      label: "evidence",
      statement: r.statement,
      locator: r.locator,
      sourceVersionId: r.source_version_id,
      excerpt: (r.excerpt as string ?? "").slice(0, 120),
      retrievedAt: (r.retrieved_at as string | null) ?? new Date().toISOString(),
      relation: r.relation,
    });
    try {
      const ph = assistantIds.map(() => "?").join(",");
      const linked = db
        .prepare(
          `SELECT mc.message_id, ce.evidence_id, ce.relation, c.statement, e.locator, e.excerpt, e.source_version_id, e.source_id, e.retrieved_at
           FROM message_claims mc
           JOIN claims c ON c.id = mc.claim_id
           JOIN claim_evidence ce ON ce.claim_id = c.id
           JOIN excerpts e ON e.id = ce.evidence_id
           WHERE mc.message_id IN (${ph})
           ORDER BY mc.message_id, c.created_at ASC`,
        )
        .all(...assistantIds) as Array<Record<string, unknown>>;
      const linkedIds = new Set<string>();
      for (const r of linked) {
        linkedIds.add(r.message_id as string);
        if (!citationsById.has(r.message_id as string)) citationsById.set(r.message_id as string, []);
        citationsById.get(r.message_id as string)!.push(citationRow(r));
      }
      // Fallback for assistant messages with no direct links: resolve the
      // run → generated document version, in ONE query, then one query for
      // that version's claims.
      const remaining = assistantIds.filter((id) => !linkedIds.has(id));
      if (remaining.length > 0) {
        const ph2 = remaining.map(() => "?").join(",");
        const runRows = db
          .prepare(`SELECT id, assistant_message_id, generated_document_version_id FROM runs WHERE assistant_message_id IN (${ph2}) AND generated_document_version_id IS NOT NULL`)
          .all(...remaining) as Array<{ assistant_message_id: string; generated_document_version_id: string }>;
        if (runRows.length > 0) {
          const byMessage = new Map(runRows.map((r) => [r.assistant_message_id, r.generated_document_version_id]));
          const versionIds = [...new Set(runRows.map((r) => r.generated_document_version_id))];
          const ph3 = versionIds.map(() => "?").join(",");
          const depRows = db
            .prepare(
              `SELECT d.from_id, ce.evidence_id, ce.relation, c.statement, e.locator, e.excerpt, e.source_version_id, e.source_id, e.retrieved_at
               FROM dependencies d
               JOIN claims c ON c.id = d.to_id AND d.from_kind = 'document_version' AND d.to_kind = 'claim'
               JOIN claim_evidence ce ON ce.claim_id = c.id
               JOIN excerpts e ON e.id = ce.evidence_id
               WHERE d.from_id IN (${ph3})`,
            )
            .all(...versionIds) as Array<Record<string, unknown>>;
          const claimsByVersion = new Map<string, Array<Record<string, unknown>>>();
          for (const r of depRows) {
            if (!claimsByVersion.has(r.from_id as string)) claimsByVersion.set(r.from_id as string, []);
            claimsByVersion.get(r.from_id as string)!.push(citationRow(r));
          }
          for (const [messageId, versionId] of byMessage) {
            const claims = claimsByVersion.get(versionId) ?? [];
            if (claims.length > 0) citationsById.set(messageId, claims);
          }
        }
      }
    } catch {
      // Citation resolution is best-effort; a failed batch degrades to
      // empty lists exactly like the per-message path's catch.
    }
  }
  return rows.map((r) => ({ ...toMessageDTO(r), citations: citationsById.get(r.id) ?? [] }));
}

/**
 * Resolvable citations for a completed answer (audit handoff): claims whose
 * evidence links belong to this branch and were created by the run that
 * produced this message. The reopened message can therefore resolve its own
 * citations without the original browser session.
 */
export function messageCitations(db: CitationDb, messageId: string): Array<Record<string, unknown>> {
  try {
    // Citations belong to the answer that produced them (§4): resolve the
    // producing run by message ID, then the document version THAT RUN
    // generated. Never fall back to "any document on the branch" — an
    // unrelated earlier answer must not acquire a later document's evidence.
    // Exact message links first (audit restore-links): an evidence-backed
    // answer cites what IT used, whether or not a document was created.
    const linked = db
      .prepare(
        `SELECT ce.evidence_id, ce.relation, c.statement, e.locator, e.excerpt, e.source_version_id, e.source_id, e.retrieved_at
         FROM message_claims mc
         JOIN claims c ON c.id = mc.claim_id
         JOIN claim_evidence ce ON ce.claim_id = c.id
         JOIN excerpts e ON e.id = ce.evidence_id
         WHERE mc.message_id = ?
         ORDER BY c.created_at ASC`,
      )
      .all(messageId) as Array<Record<string, unknown>>;
    if (linked.length > 0) {
      // Contract shape (Citation): the UI renders these verbatim. Keep the
      // 120-char preview under `excerpt` with full context deferred.
      return linked.map((r) => ({
        evidenceId: r.evidence_id,
        label: "evidence",
        statement: r.statement,
        locator: r.locator,
        sourceVersionId: r.source_version_id,
        excerpt: (r.excerpt as string ?? "").slice(0, 120),
        retrievedAt: (r.retrieved_at as string | null) ?? new Date().toISOString(),
        relation: r.relation,
      }));
    }
    const runRow = db
      .prepare("SELECT id, generated_document_version_id FROM runs WHERE assistant_message_id = ?")
      .get(messageId) as { id: string; generated_document_version_id: string | null } | undefined | null;
    if (!runRow) return [];
    const versionRow = runRow.generated_document_version_id
      ? (db.prepare("SELECT id FROM document_versions WHERE id = ?").get(runRow.generated_document_version_id) as { id: string } | undefined | null)
      : undefined;
    const rows = versionRow
      ? (db.prepare(
          `SELECT ce.evidence_id, ce.relation, c.statement, e.locator, e.excerpt, e.source_version_id, e.source_id, e.retrieved_at
           FROM dependencies d
           JOIN claims c ON c.id = d.to_id AND d.from_kind = 'document_version' AND d.to_kind = 'claim'
           JOIN claim_evidence ce ON ce.claim_id = c.id
           JOIN excerpts e ON e.id = ce.evidence_id
           WHERE d.from_id = ?`,
        ).all(versionRow.id) as Array<Record<string, unknown>>)
      : [];
    return rows.map((r) => ({
      evidenceId: r.evidence_id,
      label: "evidence",
      statement: r.statement,
      locator: r.locator,
      sourceVersionId: r.source_version_id,
      excerpt: (r.excerpt as string ?? "").slice(0, 120),
      retrievedAt: (r.retrieved_at as string | null) ?? new Date().toISOString(),
      relation: r.relation,
    }));
  } catch {
    return [];
  }
}
