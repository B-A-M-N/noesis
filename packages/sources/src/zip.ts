import { unzipSync, strFromU8 } from "fflate";
import { sha256 } from "./util.js";

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MiB per upload
export const MAX_EXPANDED_BYTES = 100 * 1024 * 1024; // 100 MiB per snapshot
export const MAX_FILES = 5000;
export const MAX_SINGLE_FILE = 5 * 1024 * 1024;

const EXCLUDED_DIRS: Record<string, true> = {
  node_modules: true,
  ".git": true,
  ".hg": true,
  ".svn": true,
  dist: true,
  build: true,
  out: true,
  target: true,
  ".next": true,
  ".nuxt": true,
  coverage: true,
  ".venv": true,
  venv: true,
  __pycache__: true,
  ".tox": true,
  vendor: true,
  ".cache": true,
};

const EXCLUDED_BASENAMES = [
  /^\.env(\.|$)/,
  /^id_rsa/,
  /^id_ed25519/,
  /^.*\.pem$/,
  /^.*\.key$/,
  /^.*\.p12$/,
  /^.*\.pfx$/,
  /^credentials(\.|$)/,
  /^secrets?(\.|$)/,
  /^.*\.sqlite(-wal|-shm)?$/,
];

export interface ImportIssue {
  path: string;
  reason: string;
}

export interface ImportedFile {
  path: string;
  content: string;
  bytes: number;
  excluded: boolean;
  excludeReason?: string;
  hash: string;
}

export interface SnapshotResult {
  files: ImportedFile[];
  issues: ImportIssue[];
  totalBytes: number;
  truncated: boolean;
}

export function isExcludedPath(path: string): string | null {
  // Windows-packed archives use backslashes; validateRelativePath
  // normalizes them, so exclusion must too — `src\.env` bypassed both
  // EXCLUDED_DIRS and EXCLUDED_BASENAMES otherwise.
  const parts = path.replace(/\\/g, "/").split("/");
  for (const part of parts) {
    if (EXCLUDED_DIRS[part]) return `dependency/build directory (${part})`;
  }
  const base = parts[parts.length - 1] ?? "";
  for (const re of EXCLUDED_BASENAMES) {
    if (re.test(base)) return "likely credential or secret file";
  }
  if (path.includes("/vendor/")) return "vendored dependencies";
  return null;
}

export function validateRelativePath(path: string): string | null {
  if (path.length === 0) return "empty path";
  if (path.startsWith("/") || path.startsWith("\\")) return "absolute path";
  if (/^[A-Za-z]:/.test(path)) return "windows drive path";
  const normalized = path.replace(/\\/g, "/");
  for (const seg of normalized.split("/")) {
    if (seg === "..") return "path traversal (..)";
  }
  if (normalized.includes("//")) return null; // tolerate doubled slashes
  return null;
}

/**
 * Import a ZIP archive with hard bounds. Rejects traversal, symlinks,
 * nested archives, and archive bombs before expansion.
 */
export function importZip(bytes: Uint8Array): SnapshotResult {
  const issues: ImportIssue[] = [];
  const files: ImportedFile[] = [];
  let totalBytes = 0;
  let truncated = false;

  // Pre-inflation bounds: unzipSync's filter decides BEFORE any entry is
  // inflated, so an oversized entry is never decompressed. Symlinks come
  // from the central directory's Unix mode bits.
  const symlinkPaths = collectZipSymlinks(bytes);
  let fileCount = 0;
  let projectedBytes = 0;
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(bytes, {
      filter: (file) => {
        const name = file.name;
        if (symlinkPaths.has(name)) {
          issues.push({ path: name, reason: "symlink rejected" });
          return false;
        }
        if (file.originalSize > MAX_SINGLE_FILE) {
          issues.push({ path: name, reason: `file exceeds ${MAX_SINGLE_FILE} bytes` });
          return false;
        }
        if (projectedBytes + file.originalSize > MAX_EXPANDED_BYTES) {
          truncated = true;
          issues.push({ path: name, reason: "expanded size limit reached" });
          return false;
        }
        if (fileCount >= MAX_FILES) {
          truncated = true;
          issues.push({ path: name, reason: "file limit reached; archive not fully imported" });
          return false;
        }
        // Directory entries are skipped; zero-byte REGULAR files are kept —
        // empty files are legitimate repository content (.gitkeep, empty
        // module stubs). They count toward the file limit but add zero
        // expanded bytes.
        if (name.endsWith("/") || name.endsWith("\\")) return false;
        projectedBytes += file.originalSize;
        fileCount += 1;
        return true;
      },
    });
  } catch (err) {
    issues.push({ path: "<archive>", reason: `unreadable archive: ${String(err)}` });
    return { files, issues, totalBytes, truncated };
  }

  const names = Object.keys(entries);
  if (names.length > MAX_FILES) {
    issues.push({ path: "<archive>", reason: `archive contains ${names.length} files (limit ${MAX_FILES})` });
    truncated = true;
  }

  let count = 0;
  for (const name of names) {
    if (count >= MAX_FILES) {
      truncated = true;
      issues.push({ path: name, reason: "file limit reached; archive not fully imported" });
      break;
    }
    count += 1;
    const pathErr = validateRelativePath(name);
    if (pathErr) {
      issues.push({ path: name, reason: pathErr });
      continue;
    }
    if (name.endsWith("/") || name.endsWith("\\")) continue; // directory marker
    if (isNestedArchive(name)) {
      issues.push({ path: name, reason: "nested archive rejected" });
      continue;
    }
    const data = entries[name]!;
    if (data.length > MAX_SINGLE_FILE) {
      issues.push({ path: name, reason: `file exceeds ${MAX_SINGLE_FILE} bytes` });
      continue;
    }
    if (totalBytes + data.length > MAX_EXPANDED_BYTES) {
      truncated = true;
      issues.push({ path: name, reason: "expanded size limit reached" });
      continue;
    }
    const excluded = isExcludedPath(name);
    const content = strFromU8(data);
    totalBytes += data.length;
    files.push({
      path: name,
      content,
      bytes: data.length,
      excluded: excluded !== null,
      excludeReason: excluded ?? undefined,
      hash: sha256(data),
    });
  }

  return { files, issues, totalBytes, truncated };
}

function isNestedArchive(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.endsWith(".zip") ||
    lower.endsWith(".tar") ||
    lower.endsWith(".tar.gz") ||
    lower.endsWith(".tgz") ||
    lower.endsWith(".rar") ||
    lower.endsWith(".7z") ||
    lower.endsWith(".gz")
  );
}

/** Detect a ZIP by magic bytes. */
export function looksLikeZip(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05);
}



/**
 * Names of entries whose external attributes carry a S_IFLNK Unix mode
 * (symlinks). Scans the central directory directly — fflate does not
 * surface mode bits — so symlink entries can be refused BEFORE inflation.
 * Malformed archives yield an empty set (bounds checks still apply).
 */
export function collectZipSymlinks(bytes: Uint8Array): Set<string> {
  const out = new Set<string>();
  // Scan for central-directory signatures; the EOCD count is untrusted, so
  // walk every occurrence and validate the record length before reading.
  for (let i = 0; i + 46 <= bytes.length; i++) {
    if (bytes[i] !== 0x50 || bytes[i + 1] !== 0x4b || bytes[i + 2] !== 0x01 || bytes[i + 3] !== 0x02) continue;
    const view = new DataView(bytes.buffer, bytes.byteOffset + i, 46);
    const nameLen = view.getUint16(28, true);
    const extraLen = view.getUint16(30, true);
    const commentLen = view.getUint16(32, true);
    const externalAttr = view.getUint32(38, true);
    const nameStart = i + 46;
    const recEnd = nameStart + nameLen + extraLen + commentLen;
    if (recEnd > bytes.length) continue;
    const mode = ((externalAttr >>> 16) & 0o170000) === 0o120000; // S_IFLNK
    if (mode && nameLen > 0) {
      out.add(new TextDecoder().decode(bytes.subarray(nameStart, nameStart + nameLen)));
    }
    i = recEnd - 1;
  }
  return out;
}
