import type Database from "better-sqlite3";
import type { SourceService } from "@noesis/sources";
import { newId, sha256 } from "@noesis/sources/util";
import { persistEvidence } from "../db/source-store.js";
import { Repository } from "../db/repository.js";
import type { BlobStore } from "../storage/blobs.js";
import { resolveFrozenSourceRefs, type FrozenAttachmentRef, type FrozenSourceRef } from "../context/assemble-turn.js";

/** Keep both head and tail of long files so late definitions/callers remain visible within bounds. */
export function boundedHeadTail(text: string, limit: number): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  const markerReserve = 48;
  const usable = Math.max(64, limit - markerReserve);
  const headLen = Math.floor(usable * 0.6);
  const tailLen = usable - headLen;
  const omitted = text.length - headLen - tailLen;
  return {
    text: `${text.slice(0, headLen)}\n\n[... ${omitted} chars omitted ...]\n\n${text.slice(text.length - tailLen)}`,
    truncated: true,
  };
}

export interface MaterialFile {
  sourceId: string | null;
  versionId: string | null;
  path: string;
  content: string;
  /** Unjoined segments for a single authorized resource. */
  segments?: string[];
}

export interface ValidatedEvidencePacket {
  id: string;
  sourceLocator: string;
  excerpt: string;
  claim: string;
  claimType: string;
  supportsOrConflicts: string;
}

/** Read strictly from frozen source versions AND frozen non-image attachments (deduplicated). */
export function gatherFrozenMaterial(
  db: Database.Database,
  sources: SourceService,
  blobs: BlobStore | undefined,
  sourceRefs: FrozenSourceRef[],
  attachmentRefs: FrozenAttachmentRef[] | undefined,
  attachmentIds: string[] | undefined,
): { files: MaterialFile[]; text: string; truncated: boolean } {
  const files: MaterialFile[] = [];
  const seenVersions = new Set<string>();
  const parts: string[] = [];
  let truncated = false;

  for (const ref of sourceRefs) {
    const key = `${ref.sourceId}:${ref.versionId}`;
    if (seenVersions.has(key)) continue;
    seenVersions.add(key);
    const snap = sources.getSnapshot(ref.versionId);
    if (!snap) {
      throw new Error(`Frozen source version ${ref.versionId} for ${ref.sourceId} is unavailable`);
    }
    for (const file of snap.files) {
      if (file.excluded) continue;
      files.push({ sourceId: ref.sourceId, versionId: ref.versionId, path: file.path, content: file.content });
      const bounded = boundedHeadTail(file.content, 20_000);
      if (bounded.truncated) truncated = true;
      parts.push(`--- ${file.path} ---\n${bounded.text}`);
    }
  }

  // Deleted attachments must not reach any request through the structured
  // path either: frozen refs prove liveness before their bytes are read (§2).
  const attachmentLives = (attachmentId: string): boolean =>
    db.prepare("SELECT 1 FROM attachments WHERE id = ?").get(attachmentId) != null;

  const resolvedAtts: FrozenAttachmentRef[] =
    attachmentRefs && attachmentRefs.length > 0
      ? attachmentRefs.filter((ref) => {
          if (!attachmentLives(ref.attachmentId)) {
            throw new Error(`Attachment ${ref.attachmentId} (${ref.filename}) is unavailable or revoked`);
          }
          if (ref.sourceId && !db.prepare("SELECT 1 FROM sources WHERE id = ?").get(ref.sourceId)) {
            throw new Error(`Attachment ${ref.attachmentId} (${ref.filename}) is unavailable or revoked`);
          }
          return true;
        })
      : (attachmentIds ?? []).flatMap((attId) => {
          const row = db
            .prepare("SELECT id, source_id, source_version_id, blob_ref, normalized_blob_ref, filename, mime_type FROM attachments WHERE id = ?")
            .get(attId) as
            | {
                id: string;
                source_id: string | null;
                source_version_id: string | null;
                blob_ref: string | null;
                normalized_blob_ref: string | null;
                filename: string;
                mime_type: string | null;
              }
            | undefined;
          if (!row) return [];
          return [
            {
              attachmentId: row.id,
              sourceId: row.source_id,
              sourceVersionId: row.source_version_id,
              blobRef: row.blob_ref,
              normalizedBlobRef: row.normalized_blob_ref,
              filename: row.filename,
              mimeType: row.mime_type,
            },
          ];
        });

  for (const att of resolvedAtts) {
    if (att.mimeType?.startsWith("image/")) continue;
    if (att.sourceId && att.sourceVersionId) {
      const key = `${att.sourceId}:${att.sourceVersionId}`;
      if (seenVersions.has(key)) continue;
      seenVersions.add(key);
      const snap = sources.getSnapshot(att.sourceVersionId);
      if (snap) {
        for (const file of snap.files) {
          if (file.excluded) continue;
          files.push({ sourceId: att.sourceId, versionId: att.sourceVersionId, path: file.path || att.filename, content: file.content });
          const bounded = boundedHeadTail(file.content, 20_000);
          if (bounded.truncated) truncated = true;
          parts.push(`--- ${file.path || att.filename} ---\n${bounded.text}`);
        }
        continue;
      }
    }
    if (att.blobRef && blobs) {
      const raw = blobs.get(att.blobRef);
      if (raw) {
        const content = Buffer.from(raw).toString("utf8");
        files.push({ sourceId: att.sourceId, versionId: att.sourceVersionId, path: att.filename, content });
        const bounded = boundedHeadTail(content, 20_000);
        if (bounded.truncated) truncated = true;
        parts.push(`--- ${att.filename} ---\n${bounded.text}`);
      }
    }
  }

  return { files, text: parts.join("\n\n"), truncated };
}

export function resolveFrozenMaterialRefs(
  db: Database.Database,
  frozen: Parameters<typeof resolveFrozenSourceRefs>[1],
): FrozenSourceRef[] {
  return resolveFrozenSourceRefs(db, frozen);
}

/**
 * Validate proposed evidence strictly against frozen sources, attachments,
 * and remote MCP receipts. Evidence store boundary: persists durable evidence
 * rows for validated excerpts, counts rejections, and surfaces model-declared
 * coverage blockers verbatim.
 */
export function validateFrozenEvidence(
  db: Database.Database,
  sources: SourceService,
  branchId: string,
  raw: string,
  files: MaterialFile[],
  runId: string,
): {
  evidenceIds: string[];
  packets: ValidatedEvidencePacket[];
  inaccessibleSources: string[];
  coverageLimits: string[];
  rejected: number;
} {
  const repo = new Repository(db);
  const evidenceIds: string[] = [];
  const packets: ValidatedEvidencePacket[] = [];
  let rejected = 0;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { evidenceIds, packets, inaccessibleSources: [], coverageLimits: [], rejected: 1 };
  }
  const obj = parsed as {
    evidence?: Array<{
      sourceLocator?: string;
      excerpt?: string;
      claim?: string;
      claimType?: string;
      supportsOrConflicts?: string;
    }>;
    inaccessibleSources?: unknown;
    coverageLimits?: unknown;
  };
  const inaccessibleSources = Array.isArray(obj.inaccessibleSources)
    ? obj.inaccessibleSources.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : [];
  const coverageLimits = Array.isArray(obj.coverageLimits)
    ? obj.coverageLimits.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : [];

  const items = obj.evidence;
  if (!Array.isArray(items)) return { evidenceIds, packets, inaccessibleSources, coverageLimits, rejected: 1 };

  /**
   * §3: one small resolver. Resolution is purely identity-based — it never
   * looks at excerpt content:
   * 1. exact path (dedupe identical declared copies by source/version identity);
   * 2. unique permitted segment suffix (whole `dir/name` locator matching the
   *    tail of exactly one path);
   * 3. longer locator only against a trusted configured root (a path prefix
   *    that is itself a scoped directory), stripped at a real segment boundary.
   * Partial-filename and invented prefixes never match. Ambiguity rejects.
   */
  const resolveUniqueMaterial = (locator: string): MaterialFile | null => {
    // 1. Exact path first.
    const exact = files.filter((f) => f.path === locator);
    if (exact.length === 1) return exact[0]!;
    if (exact.length > 1) {
      const distinct = new Set(exact.map((f) => `${f.sourceId ?? ""}:${f.versionId ?? ""}:${f.path}`));
      if (distinct.size === 1) return exact[0]!;
      return null; // ambiguous identity
    }
    // 2. Unique whole-segment suffix ("dir/receipt.ts" naming "a/dir/receipt.ts").
    // Only when the locator contains a directory component; a bare basename is
    // accepted only as a unique basename match (rule 2b) — never a partial name.
    if (locator.includes("/")) {
      const suffix = files.filter((f) => f.path.endsWith(`/${locator}`));
      if (suffix.length === 1) return suffix[0]!;
      if (suffix.length > 1) return null;
    } else {
      // 2b. Bare basename: unique last-segment match only.
      const byBasename = files.filter((f) => f.path.split("/").pop() === locator);
      if (byBasename.length === 1) return byBasename[0]!;
      if (byBasename.length > 1) return null;
    }

    // 3. No trusted per-source root metadata exists in this pipeline, so a
    // locator longer than every scoped path can never be verified: the directory
    // component would have to be derived from another file, which §3 forbids
    // (an unrelated source proves nothing about this one). Reject.
    return null;
  };

  for (const item of items) {
    const locator = (item.sourceLocator ?? "").trim();
    const excerpt = item.excerpt ?? "";
    if (excerpt.trim().length === 0 || files.length === 0 || locator.length === 0) {
      rejected += 1;
      continue;
    }
    // §3 content invariant, enforced independently of resolution and before any
    // persistence: the quotation must appear verbatim in the resolved authorized
    // material. No fallback retry against another file.
    const file = resolveUniqueMaterial(locator);
    if (!file || !(file.segments ?? [file.content]).some((text) => text.includes(excerpt))) {
      rejected += 1;
      continue;
    }
    const matched = file;
    const attributedPath = file.path;
    let evidenceId = newId("ev");
    if (matched.sourceId && matched.versionId) {
      const evidence = sources.addEvidence({
        sourceId: matched.sourceId,
        versionId: matched.versionId,
        branchId,
        locator: attributedPath,
        excerpt,
        captureMethod: "direct_read",
      });
      persistEvidence(db, evidence);
      evidenceId = evidence.id;
    }
    evidenceIds.push(evidenceId);
    packets.push({
      id: evidenceId,
      sourceLocator: attributedPath,
      excerpt,
      claim: item.claim ?? "",
      claimType: item.claimType ?? "observation",
      supportsOrConflicts: item.supportsOrConflicts ?? "supports",
    });
    repo.runs.appendEventAuto(runId, "evidence.added", {
      evidenceId,
      locator: attributedPath,
      excerptDigest: sha256(excerpt).slice(0, 16),
    });
  }
  return { evidenceIds, packets, inaccessibleSources, coverageLimits, rejected };
}
