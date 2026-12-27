import type Database from "better-sqlite3";
import type { SourceService, SourceRecord, SourceSnapshot, EvidenceRecord } from "@noesis/sources";
import type { BlobStore } from "../storage/blobs.js";

/**
 * SQLite persistence for sources, immutable versions, and evidence.
 *
 * Source content is stored in the content-addressed blob store; the
 * source_versions table references it by blob hash. On startup the server
 * hydrates the in-memory SourceService so search and citation resolution
 * survive a restart.
 */

interface SourceVersionRow {
  id: string;
  source_id: string;
  content_hash: string;
  blob_ref: string;
  byte_size: number;
  line_count: number | null;
  extraction_status: string;
  parser_coverage_json: string | null;
  issues_json: string | null;
  total_bytes: number;
  truncated: number;
  observed_at: string;
}

/** Persist a source record. */
export function persistSource(db: Database.Database, record: SourceRecord): void {
  db.prepare(
    `INSERT INTO sources (id, chat_id, project_id, title, kind, origin, locator, revision, access_scope, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at`,
  ).run(
    record.id, record.chatId, record.projectId, record.title, record.kind, record.origin,
    record.locator, record.revision, record.accessScope, record.createdAt, record.updatedAt,
  );
}

/** Persist an immutable source version. Content goes to the blob store. */
export function persistSnapshot(db: Database.Database, blobs: BlobStore, snapshot: SourceSnapshot): void {
  const content = JSON.stringify(snapshot);
  const blobRef = blobs.put(content);
  const byteSize = Buffer.byteLength(content, "utf8");
  const lineCount = snapshot.files.reduce((sum, f) => sum + f.content.split("\n").length, 0);
  db.prepare(
    `INSERT INTO source_versions (id, source_id, content_hash, blob_ref, byte_size, line_count, extraction_status, parser_coverage_json, issues_json, total_bytes, truncated, observed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
  ).run(
    snapshot.versionId, snapshot.sourceId, snapshot.contentHash, blobRef, byteSize, lineCount,
    snapshot.extractionStatus, JSON.stringify(snapshot.parserCoverage), JSON.stringify(snapshot.issues),
    snapshot.totalBytes, snapshot.truncated ? 1 : 0, new Date().toISOString(),
  );
}

/** Persist an evidence excerpt. */
export function persistEvidence(db: Database.Database, evidence: EvidenceRecord): void {
  db.prepare(
    `INSERT INTO excerpts (id, source_version_id, source_id, branch_id, locator, excerpt, capture_method, retrieved_at, truncated, symbol, line_start, line_end, page)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
  ).run(
    evidence.id, evidence.sourceVersionId, evidence.sourceId, evidence.branchId, evidence.locator,
    evidence.excerpt, evidence.captureMethod, evidence.retrievedAt, evidence.truncated ? 1 : 0,
    evidence.symbol ?? null, evidence.lineStart ?? null, evidence.lineEnd ?? null, evidence.page ?? null,
  );
}

/**
 * Hydrate the in-memory SourceService from SQLite. Returns the counts loaded.
 * Source content is read back from the blob store via blob_ref.
 */
export function hydrateSources(db: Database.Database, blobs: BlobStore, sources: SourceService): { sources: number; versions: number; evidence: number } {
  const sourceRows = db.prepare("SELECT * FROM sources").all() as Array<Record<string, unknown>>;
  // Observation order matters: restore() takes the LAST snapshot per source
  // as the latest version, and observed_at ties (same-millisecond refreshes)
  // previously made that pick nondeterministic.
  const versionRows = db.prepare("SELECT * FROM source_versions ORDER BY observed_at ASC, rowid ASC").all() as SourceVersionRow[];
  const evidenceRows = db.prepare("SELECT * FROM excerpts").all() as Array<Record<string, unknown>>;

  const records: SourceRecord[] = sourceRows.map((r) => ({
    id: r["id"] as string,
    chatId: (r["chat_id"] as string | null) ?? null,
    projectId: (r["project_id"] as string | null) ?? null,
    title: r["title"] as string,
    kind: r["kind"] as string,
    origin: r["origin"] as string,
    locator: r["locator"] as string,
    revision: (r["revision"] as string | null) ?? null,
    accessScope: r["access_scope"] as SourceRecord["accessScope"],
    createdAt: r["created_at"] as string,
    updatedAt: r["updated_at"] as string,
  }));

  // Perf-2: hydrate ONLY the newest snapshot per source at boot — the
  // working set a session actually touches. Full historical hydration read
  // every version of every source synchronously on every server start and
  // held all of it in the heap forever. Older versions load lazily through
  // the service's injected loader (same blob path, same parse).
  const latestBySource = new Map<string, SourceVersionRow>();
  for (const v of versionRows) latestBySource.set(v.source_id, v); // rows are observation-ordered: last wins
  // Audit P0-1: hydrate at most the 64 newest snapshots at boot; older
  // sources load lazily on first access via the service's snapshotLoader.
  const hydrateCap = 64;
  const latestEntries = Array.from(latestBySource.values());
  const hydrated = latestEntries.slice(-hydrateCap);
  // Every source still registers its latest version id; the snapshot itself
  // stays lazy for anything beyond the hydration cap.
  const latestVersionMap = latestEntries.map((v) => ({ sourceId: v.source_id, versionId: v.id }));
  const snapshots: SourceSnapshot[] = [];
  for (const v of hydrated) {
    const content = blobs.getText(v.blob_ref);
    if (content == null) continue; // blob missing; skip this version
    try {
      const snapshot = JSON.parse(content) as SourceSnapshot;
      snapshots.push(snapshot);
    } catch {
      // Corrupt blob; skip.
    }
  }

  const evidenceRecords: EvidenceRecord[] = evidenceRows.map((r) => ({
    id: r["id"] as string,
    sourceVersionId: r["source_version_id"] as string,
    sourceId: r["source_id"] as string,
    branchId: r["branch_id"] as string,
    locator: r["locator"] as string,
    excerpt: r["excerpt"] as string,
    captureMethod: r["capture_method"] as EvidenceRecord["captureMethod"],
    retrievedAt: r["retrieved_at"] as string,
    truncated: (r["truncated"] as number) === 1,
    symbol: (r["symbol"] as string | null) ?? undefined,
    lineStart: (r["line_start"] as number | null) ?? undefined,
    lineEnd: (r["line_end"] as number | null) ?? undefined,
    page: (r["page"] as number | null) ?? undefined,
  }));

  sources.restore({ sources: records, snapshots, evidence: evidenceRecords, latestVersions: latestVersionMap });
  // Lazy reload for evicted/older versions: same blob path, same parse,
  // guarded against corrupt/missing blobs exactly like boot hydration.
  sources.snapshotLoader = (versionId: string): SourceSnapshot | undefined => {
    const row = db.prepare("SELECT blob_ref FROM source_versions WHERE id = ?").get(versionId) as { blob_ref: string } | undefined;
    if (!row) return undefined;
    const content = blobs.getText(row.blob_ref);
    if (content == null) return undefined;
    try {
      return JSON.parse(content) as SourceSnapshot;
    } catch {
      return undefined; // corrupt blob
    }
  };
  return { sources: records.length, versions: snapshots.length, evidence: evidenceRecords.length };
}

export interface ScopedSourceRow {
  id: string;
  chat_id: string | null;
  project_id: string | null;
  title: string;
  kind: string;
  locator: string;
  byte_size: number;
  line_count: number | null;
  extraction_status: string;
  version_id: string;
  content_hash: string;
  created_at: string;
  updated_at: string;
}

/**
 * Scoped source listing for the file picker: only sources the given chat can
 * legitimately see — the chat's own sources, owner-scope (library) sources,
 * and project-scope sources for the chat's project. A matching ID alone is
 * insufficient; scoping is applied here, never filtered client-side.
 */
export function listScopedSources(
  db: Database.Database,
  chatId: string | null,
): ScopedSourceRow[] {
  return db
    .prepare(
      `SELECT s.id, s.chat_id, s.project_id, s.title, s.kind, s.locator,
              v.byte_size, v.line_count, v.extraction_status,
              v.id AS version_id, v.content_hash, s.created_at, s.updated_at
       FROM sources s
       JOIN source_versions v ON v.id = (
         SELECT v2.id FROM source_versions v2 WHERE v2.source_id = s.id
         ORDER BY v2.observed_at DESC, v2.rowid DESC LIMIT 1
       )
       WHERE (? IS NULL OR s.chat_id = ? OR s.access_scope = 'owner'
              OR (s.access_scope = 'project' AND s.project_id = (
                    SELECT project_id FROM chats WHERE id = ?
                 )))
       ORDER BY s.updated_at DESC`,
    )
    .all(chatId ?? null, chatId ?? null, chatId ?? null) as ScopedSourceRow[];
}
