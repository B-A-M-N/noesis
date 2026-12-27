import type { Evidence } from "@noesis/contracts";
import { sha256, newId, nowIso } from "./util.js";
import { detectKind, extractSymbols, literalSearch, pathSearch, readLines, type SearchHit, type SymbolInfo } from "./search.js";
import { importZip, looksLikeZip, validateRelativePath, isExcludedPath, MAX_UPLOAD_BYTES, type SnapshotResult } from "./zip.js";

export interface SourceRecord {
  id: string;
  chatId: string | null;
  projectId: string | null;
  title: string;
  kind: string;
  origin: string;
  locator: string;
  revision: string | null;
  accessScope: "owner" | "project" | "chat";
  createdAt: string;
  updatedAt: string;
}

export interface SourceFileEntry {
  path: string;
  content: string;
  bytes: number;
  hash: string;
  excluded: boolean;
  excludeReason?: string;
}

export interface SourceSnapshot {
  sourceId: string;
  versionId: string;
  contentHash: string;
  files: SourceFileEntry[];
  extractionStatus: "indexed" | "partial" | "failed";
  parserCoverage: Array<{ path: string; language: string; extracted: boolean }>;
  issues: Array<{ path: string; reason: string }>;
  totalBytes: number;
  truncated: boolean;
}

export interface EvidenceRecord extends Evidence {
  sourceId: string;
}

/**
 * In-memory source registry with immutable versioning. Content is stored as
 * text; the server persists blobs to the content-addressed store separately.
 */
/** Snapshot LRU bound: full historical hydration previously held every
 * version of every source in the heap forever (audit Perf-2). 64 snapshots
 * covers the active working set of a session; older versions reload on
 * demand through the injected loader. */
const SNAPSHOT_LRU_MAX = 64;

export class SourceService {
  /** Injected by the server's store hydration: reads a version's blob and
   * parses it. Absent (tests, default) = no lazy reload; eviction still
   * bounds memory but a miss simply returns undefined, matching the
   * pre-existing missing-blob behavior. */
  snapshotLoader?: (versionId: string) => SourceSnapshot | undefined;
  private sources = new Map<string, SourceRecord>();
  private snapshots = new Map<string, SourceSnapshot>();
  /** LRU order for eviction: most-recently-used LAST. */
  private snapshotLru: string[] = [];
  private evidence = new Map<string, EvidenceRecord>();
  /** source id -> most recently INGESTED version id. `newId()` produces
   * random hex that does not sort monotonically, so "latest" by
   * lexicographic version comparison was a coin flip on every refresh. */
  private latestVersionBySource = new Map<string, string>();

  createSource(input: {
    chatId: string | null;
    projectId: string | null;
    title: string;
    kind?: string;
    origin: string;
    locator: string;
    accessScope?: "owner" | "project" | "chat";
    revision?: string | null;
  }): SourceRecord {
    const id = newId("src");
    const record: SourceRecord = {
      id,
      chatId: input.chatId,
      projectId: input.projectId,
      title: input.title,
      kind: input.kind ?? "text",
      origin: input.origin,
      locator: input.locator,
      revision: input.revision ?? null,
      accessScope: input.accessScope ?? (input.projectId ? "project" : input.chatId ? "chat" : "owner"),
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    this.sources.set(id, record);
    return record;
  }

  getSource(id: string): SourceRecord | undefined {
    return this.sources.get(id);
  }

  /**
   * Remove every in-memory trace of a deleted source (audit continuity):
   * after the SQL row is gone the cache must not keep serving the record,
   * its snapshot bytes or its evidence to the assembler or routes.
   */
  evictSource(id: string): void {
    this.sources.delete(id);
    // snapshots is keyed by VERSION id, not source id — the old direct
    // delete(id) was a guaranteed no-op, so deleted sources' full text
    // stayed in memory and kept serving to search/assembler.
    for (const [vid, snap] of Array.from(this.snapshots.entries())) {
      if (snap.sourceId === id) this.snapshots.delete(vid);
    }
    this.latestVersionBySource.delete(id);
    for (const [key, ev] of Array.from(this.evidence.entries())) {
      if (ev.sourceId === id) this.evidence.delete(key);
    }
  }

  listSources(): SourceRecord[] {
    return Array.from(this.sources.values());
  }

  /**
   * Import raw bytes or text into a new immutable version. Returns extraction
   * status and any issues. Never executes uploaded code.
   */
  async ingest(input: {
    sourceId: string;
    bytes?: Uint8Array;
    text?: string;
    /** §R07: pre-extracted page entries (PDF). Each becomes its own file
     * entry with path = locator, so evidence can cite `file.pdf#page=N`
     * exactly and per-page status is preserved. */
    pages?: Array<{ path: string; text: string; bytes?: number; excluded?: boolean; excludeReason?: string }>;
    revision?: string | null;
  }): Promise<SourceSnapshot> {
    const source = this.sources.get(input.sourceId);
    if (!source) throw new Error(`Source ${input.sourceId} not found`);

    let files: SourceFileEntry[] = [];
    let issues: Array<{ path: string; reason: string }> = [];
    let totalBytes = 0;
    let truncated = false;

    if (input.bytes) {
      if (input.bytes.length > MAX_UPLOAD_BYTES) {
        issues.push({ path: "<upload>", reason: `upload exceeds ${MAX_UPLOAD_BYTES} bytes` });
        truncated = true;
      } else if (looksLikeZip(input.bytes)) {
        const result: SnapshotResult = importZip(input.bytes);
        files = result.files.map((f) => ({
          path: f.path,
          content: f.content,
          bytes: f.bytes,
          hash: f.hash,
          excluded: f.excluded,
          excludeReason: f.excludeReason,
        }));
        issues = result.issues;
        totalBytes = result.totalBytes;
        truncated = result.truncated;
      } else {
        const text = new TextDecoder("utf-8", { fatal: false }).decode(input.bytes);
        const path = source.locator || "upload";
        const pathErr = validateRelativePath(path);
        if (pathErr) issues.push({ path, reason: pathErr });
        files = [
          {
            path,
            content: text,
            bytes: input.bytes.length,
            hash: sha256(input.bytes),
            excluded: isExcludedPath(path) !== null,
            excludeReason: isExcludedPath(path) ?? undefined,
          },
        ];
        totalBytes = input.bytes.length;
      }
    } else if (input.pages) {
      // §R07: one file entry per page with a stable #page=N locator path.
      // Page extraction status is preserved verbatim: a page without
      // extractable text becomes an entry whose content discloses that
      // fact — it is never silently dropped and raw PDF bytes are never
      // indexed as text.
      files = input.pages.map((p) => ({
        path: p.path,
        content: p.text,
        bytes: p.bytes ?? new TextEncoder().encode(p.text).length,
        hash: sha256(p.text),
        excluded: p.excluded ?? false,
        excludeReason: p.excludeReason,
      }));
      totalBytes = files.reduce((a, f) => a + f.bytes, 0);
    } else if (input.text != null) {
      const path = source.locator || "pasted";
      files = [
        {
          path,
          content: input.text,
          bytes: new TextEncoder().encode(input.text).length,
          hash: sha256(input.text),
          excluded: false,
        },
      ];
      totalBytes = files[0]!.bytes;
    } else {
      throw new Error("Ingest requires bytes, pages or text");
    }

    const { symbols, coverage } = extractSymbols(files.filter((f) => !f.excluded));
    void symbols; // coverage recorded; symbols available via searchSymbols

    const contentHash = sha256(files.map((f) => `${f.path}:${f.hash}`).join("\n"));
    const versionId = newId("sv");
    const snapshot: SourceSnapshot = {
      sourceId: input.sourceId,
      versionId,
      contentHash,
      files,
      extractionStatus: issues.length > 0 ? "partial" : "indexed",
      parserCoverage: coverage,
      issues,
      totalBytes,
      truncated,
    };
    this.snapshots.set(versionId, snapshot);
    this.touchSnapshot(versionId);
    this.evictSnapshotsIfNeeded();
    this.latestVersionBySource.set(input.sourceId, versionId);
    source.updatedAt = nowIso();
    if (input.revision != null) source.revision = input.revision;
    return snapshot;
  }

  getSnapshot(versionId: string): SourceSnapshot | undefined {
    let snap = this.snapshots.get(versionId);
    if (snap == null && this.snapshotLoader != null) {
      const loaded = this.snapshotLoader(versionId);
      if (loaded != null) {
        this.snapshots.set(versionId, loaded);
        this.touchSnapshot(versionId); // register BEFORE eviction (audit P0-1: off-by-one leak)
        this.evictSnapshotsIfNeeded();
        snap = loaded;
      }
    }
    if (snap != null) this.touchSnapshot(versionId);
    return snap;
  }

  private touchSnapshot(versionId: string): void {
    const idx = this.snapshotLru.indexOf(versionId);
    if (idx >= 0) this.snapshotLru.splice(idx, 1);
    this.snapshotLru.push(versionId);
  }

  private evictSnapshotsIfNeeded(): void {
    while (this.snapshotLru.length > SNAPSHOT_LRU_MAX) {
      const evicted = this.snapshotLru.shift();
      if (evicted != null) this.snapshots.delete(evicted);
    }
  }

  latestSnapshot(sourceId: string): SourceSnapshot | undefined {
    // Ingestion order (the map), never random-id comparison: version ids
    // are random hex, so picking the lexicographic max returned the stale
    // version ~50% of the time and refresh diffs compared a snapshot
    // against itself.
    const vid = this.latestVersionBySource.get(sourceId);
    if (!vid) return undefined;
    // Lazy reload for an evicted latest version (audit P0-1: restore-hydration
    // eviction used to leave latestSnapshot() undefined after a boot cycle).
    return this.getSnapshot(vid);
  }

  search(sourceId: string, query: string, limit = 50): SearchHit[] {
    const snap = this.latestSnapshot(sourceId);
    if (!snap) return [];
    return literalSearch(
      snap.files.filter((f) => !f.excluded).map((f) => ({ path: f.path, content: f.content })),
      query,
      limit,
    );
  }

  searchPaths(sourceId: string, query: string, limit = 50): string[] {
    const snap = this.latestSnapshot(sourceId);
    if (!snap) return [];
    return pathSearch(snap.files.map((f) => ({ path: f.path })), query, limit);
  }

  searchSymbols(sourceId: string, query: string): SymbolInfo[] {
    const snap = this.latestSnapshot(sourceId);
    if (!snap) return [];
    const { symbols } = extractSymbols(snap.files.filter((f) => !f.excluded).map((f) => ({ path: f.path, content: f.content })));
    const q = query.toLowerCase();
    return symbols.filter((s) => s.name.toLowerCase().includes(q) || s.path.toLowerCase().includes(q));
  }

  readLines(sourceId: string, path: string, lineStart: number, lineEnd: number): string | null {
    const snap = this.latestSnapshot(sourceId);
    if (!snap) return null;
    const file = snap.files.find((f) => f.path === path);
    if (!file) return null;
    return readLines(file.content, lineStart, lineEnd);
  }

  /** Record evidence tied to an exact captured excerpt. */
  addEvidence(input: {
    sourceId: string;
    versionId: string;
    branchId: string;
    locator: string;
    excerpt: string;
    captureMethod: Evidence["captureMethod"];
    truncated?: boolean;
    symbol?: string;
    lineStart?: number;
    lineEnd?: number;
    page?: number;
  }): EvidenceRecord {
    const id = newId("ev");
    const record: EvidenceRecord = {
      id,
      sourceVersionId: input.versionId,
      sourceId: input.sourceId,
      branchId: input.branchId,
      locator: input.locator,
      excerpt: input.excerpt,
      captureMethod: input.captureMethod,
      retrievedAt: nowIso(),
      truncated: input.truncated ?? false,
      symbol: input.symbol,
      lineStart: input.lineStart,
      lineEnd: input.lineEnd,
      page: input.page,
    };
    this.evidence.set(id, record);
    return record;
  }

  getEvidence(id: string): EvidenceRecord | undefined {
    return this.evidence.get(id);
  }

  /**
   * Resolve a citation: verify the evidence exists, belongs to the branch,
   * and that the excerpt actually matches the stored source content.
   */
  resolveCitation(evidenceId: string, branchId: string): {
    ok: boolean;
    reason?: string;
    evidence?: EvidenceRecord;
    surroundingContext?: { before: string; after: string };
  } {
    const evidence = this.evidence.get(evidenceId);
    if (!evidence) return { ok: false, reason: "Evidence does not exist" };
    if (evidence.branchId !== branchId) return { ok: false, reason: "Evidence does not belong to this branch" };

    const snap = this.snapshots.get(evidence.sourceVersionId);
    if (!snap) return { ok: false, reason: "Source version no longer available" };

    // Deterministic text matching: the excerpt must exist in the source.
    let found = false;
    let before = "";
    let after = "";
    for (const file of snap.files) {
      if (file.excluded) continue;
      const idx = file.content.indexOf(evidence.excerpt);
      if (idx === -1) continue;
      found = true;
      const beforeLines = file.content.slice(0, idx).split("\n");
      before = beforeLines.slice(-5).join("\n");
      const afterStart = idx + evidence.excerpt.length;
      const afterLines = file.content.slice(afterStart).split("\n");
      after = afterLines.slice(0, 5).join("\n");
      break;
    }
    if (!found) {
      return { ok: false, reason: "Excerpt does not match the stored source content", evidence };
    }
    return { ok: true, evidence, surroundingContext: { before, after } };
  }

  /** Mark a source's downstream claims stale after a refresh changed content. */
  refresh(sourceId: string, newBytes?: Uint8Array, newText?: string, revision?: string | null): Promise<SourceSnapshot> {
    return this.ingest({ sourceId, bytes: newBytes, text: newText, revision });
  }

  /**
   * Restore persisted state after a restart. The server hydrates sources,
   * immutable versions, and evidence from SQLite; this repopulates the
   * in-memory registry so search and citation resolution keep working.
   */
  restore(input: {
    sources: SourceRecord[];
    snapshots: SourceSnapshot[];
    evidence: EvidenceRecord[];
    /** Authoritative latest-version pointer per source; callers that hydrate
     * only a bounded subset of snapshots MUST pass this so every source's
     * latest stays resolvable (lazily reloaded on first access). */
    latestVersions?: ReadonlyArray<{ sourceId: string; versionId: string }>;
  }): void {
    for (const s of input.sources) this.sources.set(s.id, s);
    for (const snap of input.snapshots) this.snapshots.set(snap.versionId, snap);
    for (const e of input.evidence) this.evidence.set(e.id, e);
    // Callers pass snapshots in observation order; the LAST entry per source
    // is the restored "latest". Without this, latestSnapshot() after restore
    // returned undefined and refresh diffs lost their baseline.
    for (const snap of input.snapshots) {
      this.latestVersionBySource.set(snap.sourceId, snap.versionId);
    }
    // An explicit latestVersions map wins: it covers sources whose snapshot
    // was not hydrated (beyond the boot cap) but must still resolve lazily.
    if (input.latestVersions) {
      for (const { sourceId, versionId } of input.latestVersions) {
        this.latestVersionBySource.set(sourceId, versionId);
      }
    }
    // Restored snapshots must be LRU-tracked like everything else, or they
    // could never be evicted (audit P0-1: unbounded boot-hydration heap).
    for (const snap of input.snapshots) {
      if (this.snapshots.has(snap.versionId)) this.touchSnapshot(snap.versionId);
    }
    // ...and the bound must hold AT RESTORE TIME, not only on the first
    // getSnapshot loader path — boot hydration of 70 snapshots would
    // otherwise keep all 70 resident until unrelated reads triggered
    // eviction (audit round-3).
    this.evictSnapshotsIfNeeded();
    this.evictSnapshotsIfNeeded();
  }
}

export { detectKind };
