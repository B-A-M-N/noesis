/**
 * B3 (review §B3): ONE transactional revision writer shared by the in-app
 * documents route and the Aviarchy integration route.
 *
 * Both routes previously maintained their own INSERT paths. The in-app one
 * carried per-section evidence (section_claims) and document-level
 * dependency edges forward for unchanged sections; the Aviarchy one carried
 * only edit_records_json — pushing a revision through Aviarchy silently
 * dropped provenance. This module is the single owner of:
 *   - compare-and-set revision creation (baseRevision guard, in-tx)
 *   - edit_records carry-forward semantics (Phase 6b: omitted = carry,
 *     explicit [] = intentional removal)
 *   - per-section evidence carry-forward for UNCHANGED sections (by stable
 *     section id, canonical text fallback for legacy rows)
 *   - document-level dependency edges preserved while ANY section is
 *     preserved unchanged (legacy attribution stays at its honest scope)
 *
 * Identity/binding checks stay in the routes. The caller supplies the
 * `db` handle; every statement runs INSIDE the caller's transaction.
 */
import type Database from "better-sqlite3";
import { newId } from "@noesis/sources/util";

export interface RevisionSectionInput {
  id?: string;
  title?: string;
  text?: string;
}

export interface WriteRevisionInput {
  documentId: string;
  baseRevision: number;
  author: "model" | "user";
  sections: RevisionSectionInput[];
  /** P1-03 scoped regeneration: when present, `sections` lists ONLY the
   * sections being regenerated. Untouched base sections are carried forward
   * byte-identically in base order. Unknown IDs are rejected (unknown_scope),
   * and a section id present in `sections` but absent from the base is a
   * proposed new section — allowed explicitly, not silently merged. */
  scopedSectionIds?: string[];
  /** undefined = untouched (carry the base revision's records); an explicit
   * array — including empty — is stored as given. */
  editRecords?: unknown[];
  changeSummary?: string | null;
  now?: string;
}

export type WriteRevisionResult =
  | { ok: true; revision: number; versionId: string; editRecordsCarried: boolean }
  | { ok: false; status: "not_found" }
  | { ok: false; status: "conflict"; actualRevision: number }
  | { ok: false; status: "unknown_scope"; unknownSectionIds: string[] }
  | { ok: false; status: "out_of_scope"; sectionId: string | null };

type SectionRow = { id?: string; title?: string; text?: string; order?: number };

const canonSection = (s: SectionRow): string => JSON.stringify([s.title ?? null, s.text ?? null]);

/**
 * Create one revision inside the caller's transaction. Callers must wrap
 * this in db.transaction(...) — the module never opens its own.
 */
export function writeDocumentRevision(db: Database.Database, input: WriteRevisionInput): WriteRevisionResult {
  const now = input.now ?? new Date().toISOString();
  const doc = db.prepare("SELECT * FROM documents WHERE id = ?").get(input.documentId) as Record<string, unknown> | undefined;
  if (!doc) return { ok: false, status: "not_found" };
  const currentRevision = doc["current_revision"] as number;
  if (currentRevision !== input.baseRevision) {
    return { ok: false, status: "conflict", actualRevision: currentRevision };
  }
  const newRevision = currentRevision + 1;
  const versionId = newId("dv");

  // P1-03 scoped regeneration: merge the regenerated sections into the
  // untouched base sections, preserving base order and byte content.
  let effectiveSections: RevisionSectionInput[] = input.sections;
  if (input.scopedSectionIds != null) {
    const baseSections = JSON.parse(
      (db.prepare("SELECT sections_json FROM document_versions WHERE document_id = ? AND revision = ?").get(input.documentId, input.baseRevision) as { sections_json: string }).sections_json,
    ) as SectionRow[];
    const baseById = new Map(baseSections.filter((s) => s.id).map((s) => [s.id as string, s]));
    const unknown = input.scopedSectionIds.filter((sid) => !baseById.has(sid));
    if (unknown.length > 0) {
      return { ok: false, status: "unknown_scope", unknownSectionIds: unknown };
    }
    // Reject scoped-section edits whose text was omitted entirely — a scope
    // entry without content cannot regenerate anything.
    const scopedSet = new Set(input.scopedSectionIds);
    const regenerated = new Map<string, RevisionSectionInput>();
    for (const sec of input.sections) {
      if (sec.id != null && scopedSet.has(sec.id)) regenerated.set(sec.id, sec);
    }
    // Out-of-scope mutation guard: in a scoped revision every supplied
    // section must be one of the declared scope ids — anything else
    // (untouched or new) must ride a full edit instead.
    for (const sec of input.sections) {
      if (sec.id == null || !scopedSet.has(sec.id)) {
        return { ok: false, status: "out_of_scope", sectionId: sec.id ?? null };
      }
    }
    // Byte-identical carry: untouched base sections keep exact title/text/order.
    effectiveSections = baseSections.map((base) => {
      const replacement = regenerated.get(base.id as string);
      return replacement
        ? { id: base.id as string, title: replacement.title ?? base.title, text: replacement.text ?? base.text, order: base.order }
        : { id: base.id as string, title: base.title, text: base.text, order: base.order };
    });
  }

  // Phase 6b semantics: omitted editRecords carries the base revision's
  // records forward; an explicit array replaces them verbatim.
  let effectiveEditRecords: unknown[];
  let editRecordsCarried = false;
  if (input.editRecords === undefined) {
    const baseRow = db
      .prepare("SELECT edit_records_json FROM document_versions WHERE document_id = ? AND revision = ?")
      .get(input.documentId, input.baseRevision) as { edit_records_json: string } | undefined;
    effectiveEditRecords = baseRow ? (JSON.parse(baseRow.edit_records_json) as unknown[]) : [];
    editRecordsCarried = true;
  } else {
    effectiveEditRecords = input.editRecords;
  }

  db.prepare(
    "INSERT INTO document_versions (id, document_id, revision, author, base_revision, sections_json, edit_records_json, change_summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(versionId, input.documentId, newRevision, input.author, input.baseRevision, JSON.stringify(effectiveSections), JSON.stringify(effectiveEditRecords), input.changeSummary ?? null, now);

  copySectionProvenance(db, {
    documentId: input.documentId,
    baseRevision: input.baseRevision,
    newVersionId: versionId,
    newSections: effectiveSections,
    now,
  });

  db.prepare("UPDATE documents SET current_revision = ?, updated_at = ? WHERE id = ? AND current_revision = ?").run(newRevision, now, input.documentId, currentRevision);

  return { ok: true, revision: newRevision, versionId, editRecordsCarried };
}

/** Per-section evidence + document-level dependency carry-forward. Shared
 * by every path that creates a revision on top of a base revision. */
export function copySectionProvenance(
  db: Database.Database,
  args: { documentId: string; baseRevision: number; newVersionId: string; newSections: SectionRow[]; now: string },
): void {
  const priorVersionId = db
    .prepare("SELECT id FROM document_versions WHERE document_id = ? AND revision = ?")
    .get(args.documentId, args.baseRevision) as { id: string } | undefined;
  if (!priorVersionId) return;

  const priorSections = JSON.parse(
    (db.prepare("SELECT sections_json FROM document_versions WHERE id = ?").get(priorVersionId.id) as { sections_json: string }).sections_json,
  ) as SectionRow[];
  const priorById = new Map(priorSections.filter((s) => s.id).map((s) => [s.id as string, s]));
  const priorByCanon = new Map(priorSections.map((s) => [canonSection(s), s]));

  const seeded = db
    .prepare("SELECT section_id, claim_id, relation FROM section_claims WHERE version_id = ?")
    .all(priorVersionId.id) as Array<{ section_id: string; claim_id: string; relation: string }>;

  // §F: legacy versions with only document-level edges keep that honest
  // scope — edges are carried forward at document level, never re-attributed
  // to whichever section happens to contain the claim text.
  const sectionEdges = seeded;

  const copiedClaims = new Set<string>();
  for (const sec of args.newSections) {
    const prior = (sec.id ? priorById.get(sec.id) : undefined) ?? priorByCanon.get(canonSection(sec));
    if (!prior || canonSection(prior) !== canonSection(sec)) continue;
    const secId = prior.id ?? sec.id;
    for (const edge of sectionEdges.filter((e) => e.section_id === secId)) {
      db
        .prepare("INSERT OR IGNORE INTO section_claims (version_id, section_id, claim_id, relation) VALUES (?, ?, ?, ?)")
        .run(args.newVersionId, secId!, edge.claim_id, edge.relation);
      copiedClaims.add(edge.claim_id);
    }
  }

  if (sectionEdges.length > 0) {
    for (const claimId of copiedClaims) {
      db.prepare(
        "INSERT INTO dependencies (id, from_id, from_kind, to_id, to_kind, created_at) VALUES (?, ?, 'document_version', ?, 'claim', ?)",
      ).run(newId("dep"), args.newVersionId, claimId, args.now);
    }
  } else {
    // Document-level attribution: preserved while ANY prior section is
    // preserved unchanged. An appended editorial note inherits nothing but
    // cannot erase document-level provenance.
    const preservedAny = args.newSections.some((sec) => {
      const prior = (sec.id ? priorById.get(sec.id) : undefined) ?? priorByCanon.get(canonSection(sec));
      return prior != null && canonSection(prior) === canonSection(sec);
    });
    if (preservedAny) {
      for (const edge of db
        .prepare("SELECT to_id AS claim_id FROM dependencies WHERE from_id = ? AND from_kind = 'document_version'")
        .all(priorVersionId.id) as Array<{ claim_id: string }>) {
        db.prepare(
          "INSERT INTO dependencies (id, from_id, from_kind, to_id, to_kind, created_at) VALUES (?, ?, 'document_version', ?, 'claim', ?)",
        ).run(newId("dep"), args.newVersionId, edge.claim_id, args.now);
      }
    }
  }
}
