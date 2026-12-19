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

  const resolvedAtts: FrozenAttachmentRef[] =
    attachmentRefs && attachmentRefs.length > 0
      ? attachmentRefs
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

  for (const item of items) {
    const locator = (item.sourceLocator ?? "").trim();
    const excerpt = item.excerpt ?? "";
    if (excerpt.trim().length === 0 || files.length === 0 || locator.length === 0) {
      rejected += 1;
      continue;
    }
    // §3.2: exact canonical resource identity first. A shorter locator is accepted
    // only under a defined rule (unique suffix match, last path segment); a longer
    // locator is accepted only when the extra prefix is a workspace-root-style
    // prefix of an existing file path. Never invent or relabel attribution: the
    // packet keeps the locator the model proposed when it canonically matches.
    const exactMatches = files.filter((file) => file.path === locator && file.content.includes(excerpt));
    let matched: MaterialFile | null = null;
    let attributedPath = locator;
    if (exactMatches.length === 1) {
      matched = exactMatches[0]!;
    } else if (exactMatches.length > 1) {
      // Same path declared twice with identical content — dedupe by identity.
      const distinct = new Set(exactMatches.map((f) => `${f.sourceId ?? ""}:${f.versionId ?? ""}:${f.path}`));
      if (distinct.size === 1) matched = exactMatches[0]!;
    }
    if (!matched) {
      // Defined rule: a locator with a directory component must name the file under a
      // KNOWN parent — match only when some scoped file path ends with the full locator
      // AND that parent context actually exists among scoped paths (the file's own path
      // provides it). A bare basename locator ("receipt.ts") is accepted only when
      // exactly one scoped file has that basename AND no other scoped path contains a
      // directory named like any parent hint. Unknown parent directories ("unrelated/x.ts")
      // never alias, even when the basename is unique.
      const hasDirHint = locator.includes("/");
      const suffixMatches = hasDirHint
        ? files.filter(
            (file) =>
              (file.path === locator || file.path.endsWith(`/${locator}`)) &&
              file.content.includes(excerpt),
          )
        : files.filter(
            (file) => file.path === locator || (file.path.endsWith(`/${locator}`) && file.content.includes(excerpt)),
          );
      // Invented or unknown parent directories never alias: a dir-hint locator that
      // does not match any scoped path exactly (or as a real suffix) is rejected even
      // when the basename is unique. Bare-basename locators may still match under the
      // unique-basename rule below.
      if (suffixMatches.length === 1) {
        matched = suffixMatches[0]!;
        attributedPath = suffixMatches[0]!.path;
      } else if (suffixMatches.length > 1) {
        // Duplicate basename ambiguity — reject unless an exact full path exists.
        rejected += 1;
        continue;
      }
    }
    if (!matched) {
      // Longer locator: strip only a KNOWN workspace root — the stripped prefix must
      // itself appear as a directory prefix among the scoped file paths (e.g. scoped
      // files under "workspace/…"). Invented prefixes like "unrelated/" never match,
      // even when the basename is unique.
      const candidates = files
        .map((file) => {
          const idx = locator.indexOf(file.path);
          if (idx <= 0 || !locator.slice(0, idx).endsWith("/")) return null;
          const root = locator.slice(0, idx).replace(/\/$/, "");
          const rootKnown = files.some(
            (f) => f.path === root || f.path.startsWith(`${root}/`),
          );
          return rootKnown ? file : null;
        })
        .filter((f): f is MaterialFile => f !== null && f.path !== locator && f.content.includes(excerpt));
      const distinctRoots = new Set(candidates.map((f) => `${f.sourceId ?? ""}:${f.versionId ?? ""}:${f.path}`));
      if (distinctRoots.size === 1) {
        matched = candidates[0]!;
        attributedPath = candidates[0]!.path;
      }
    }
    if (!matched) {
      rejected += 1;
      continue;
    }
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
