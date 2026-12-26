import type Database from "better-sqlite3";
import type { BlobStore } from "../storage/blobs.js";

/**
 * Content-hash-based change detection for source ingestion.
 *
 * Compares incoming per-file hashes against the file hashes stored in the
 * latest source_versions snapshot (blob JSON) so re-ingesting an unchanged
 * tree can skip work without rewriting the ingestion path itself.
 */

export interface SourceFileHashInput {
  path: string;
  hash: string;
}

interface SnapshotBlobShape {
  files?: Array<{ path?: string; hash?: string }>;
}

/** Newest stored snapshot row for a source. */
interface LatestVersionRow {
  blob_ref: string;
  observed_at: string;
}

/** Parse a stored snapshot blob into a path→hash map (best effort). */
function storedFileHashes(blobs: BlobStore, blobRef: string): Map<string, string> {
  const map = new Map<string, string>();
  const raw = blobs.getText(blobRef);
  if (!raw) return map;
  try {
    const parsed = JSON.parse(raw) as SnapshotBlobShape;
    for (const f of parsed.files ?? []) {
      if (typeof f.path === "string" && typeof f.hash === "string") map.set(f.path, f.hash);
    }
  } catch {
    // Corrupt blob: treat as no stored hashes (everything counts as changed).
  }
  return map;
}

/**
 * Return the subset of `files` whose content hash differs from the hash
 * stored for the same path in the source's latest snapshot version. Paths
 * not present in the stored snapshot are always reported as changed. When
 * the source has no stored version yet, every file is reported.
 */
export function changedSourceFiles(
  db: Database.Database,
  sourceId: string,
  files: Array<SourceFileHashInput>,
  blobs: BlobStore,
): string[] {
  const latest = db
    .prepare(
      "SELECT blob_ref FROM source_versions WHERE source_id = ? ORDER BY observed_at DESC, rowid DESC LIMIT 1",
    )
    .get(sourceId) as LatestVersionRow | undefined;
  if (!latest) return files.map((f) => f.path);

  const stored = storedFileHashes(blobs, latest.blob_ref);
  const changed: string[] = [];
  for (const file of files) {
    if (stored.get(file.path) !== file.hash) changed.push(file.path);
  }
  return changed;
}
