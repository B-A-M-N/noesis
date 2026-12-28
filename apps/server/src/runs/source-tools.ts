import type Database from "better-sqlite3";
import type { SourceService } from "@noesis/sources";
import type { RemoteReceipt } from "./investigation-plan.js";
import type { RemoteReadMeta } from "./investigation-plan.js";
import type { MaterialFile } from "./evidence-store.js";
import { stableResourceArgs } from "./investigation-plan.js";

/**
 * Built-in read-only source exploration tools (audit Edit 1.2).
 *
 * Noesis already indexes ZIPs, directories, code symbols and text in
 * `packages/sources`, but before this module the model could not query any
 * of it: chat hard-sliced every file at 8,000 chars and investigation
 * hard-sliced all files combined at 12,000 chars. These four tools expose
 * the existing indexing over the turn's FROZEN authorized refs only — zero
 * host filesystem access, no path traversal outside the snapshots, no new
 * grants. They are charged against the run's tool-read budget, never
 * against external MCP grants.
 */

export const SOURCE_LIST_TOOL = "noesis_source_list";
export const SOURCE_SEARCH_TOOL = "noesis_source_search";
export const SOURCE_READ_TOOL = "noesis_source_read";
export const SOURCE_DIFF_TOOL = "noesis_source_diff";

export const SOURCE_TOOL_NAMES = [SOURCE_LIST_TOOL, SOURCE_SEARCH_TOOL, SOURCE_READ_TOOL, SOURCE_DIFF_TOOL] as const;

const MAX_SEARCH_RESULTS = 40;
const MAX_READ_LINES = 400;
const MAX_READ_CHARS = 24_000;

export interface SourceToolContext {
  db: Database.Database;
  sources: SourceService;
  /** The turn's frozen authorized (sourceId, versionId) pairs. */
  sourceRefs: Array<{ sourceId: string; versionId: string }>;
  /** Files materialized from those refs (already liveness-checked). */
  files: MaterialFile[];
  /**
   * Chronology for the versions in sourceRefs: (sourceId, versionId,
   * observedAt). Diff ordering uses THIS, not versionId string comparison —
   * version ids are random UUIDs whose lexicographic order is meaningless.
   */
  versionTimestamps: Array<{ sourceId: string; versionId: string; observedAt: string }>;
}

export function sourceToolDefinitions(): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> {
  return [
    {
      name: SOURCE_LIST_TOOL,
      description:
        "List the files in the authorized sources for this run: path, byte size, line count and extracted symbols. Call this first to see what is available.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: SOURCE_SEARCH_TOOL,
      description:
        "Search the authorized sources for this run. Modes: literal text (default), regex, path (filename/pattern match), or symbol (indexed code symbols). Returns matches with exact path:line locators.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search text (1-200 characters)" },
          mode: { type: "string", enum: ["literal", "regex", "path", "symbol"], description: "Defaults to literal" },
          limit: { type: "number", description: "Maximum results (1-40, default 20)" },
        },
        required: ["query"],
      },
    },
    {
      name: SOURCE_READ_TOOL,
      description:
        "Read an exact line range of one file in the authorized sources (1-based offset and limit, max 400 lines or 24000 characters per call). Use noesis_source_list / noesis_source_search first to find paths.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path exactly as listed by noesis_source_list" },
          offset: { type: "number", description: "1-based line to start from (default 1)" },
          limit: { type: "number", description: "Max lines to return (default 400)" },
        },
        required: ["path"],
      },
    },
    {
      name: SOURCE_DIFF_TOOL,
      description:
        "Compare two frozen versions of one source when the run has multiple versions in scope. Returns changed regions with line numbers. Omitted when only one version is authorized.",
      inputSchema: {
        type: "object",
        properties: {
          sourceId: { type: "string", description: "Source ID with multiple frozen versions in scope" },
        },
        required: ["sourceId"],
      },
    },
  ];
}

function fail(callId: string, message: string): SourceToolResult {
  return { callId, ok: false, content: message };
}

export interface SourceToolResult {
  callId: string;
  ok: boolean;
  /** Bounded textual result for the model. */
  content: string;
  /**
   * When the call read actual source bytes, the corresponding run-local
   * receipt so evidence validation can verify quotes against EXACTLY the
   * lines this tool returned.
   */
  receipt?: RemoteReceipt;
}

function findFile(files: MaterialFile[], path: string): MaterialFile | undefined {
  return files.find((f) => f.path === path);
}

function lineCount(content: string): number {
  if (content.length === 0) return 0;
  let n = 1;
  for (let i = 0; i < content.length; i++) if (content.charCodeAt(i) === 10) n++;
  return n;
}

/** Simple line-based diff summary of two versions of the same file set. */
function diffContents(a: string, b: string): { same: boolean; regions: string[] } {
  const aLines = a.split("\n");
  const bLines = b.split("\n");
  const regions: string[] = [];
  const max = Math.max(aLines.length, bLines.length);
  let i = 0;
  while (i < max) {
    if (aLines[i] === bLines[i]) {
      i++;
      continue;
    }
    const start = i + 1;
    // Extend the region until the tails realign (bounded scan, no LCS:
    // deterministic and cheap for the sizes sources allow).
    let j = 0;
    while (
      i + j < max &&
      (aLines[i + j] !== bLines[i + j] || j === 0) &&
      j < 200
    ) {
      j++;
    }
    const end = i + j;
    regions.push(
      `lines ${start}-${end}:\n- ${aLines.slice(i, end).join("\n- ")}\n+ ${bLines.slice(i, end).join("\n+ ")}`,
    );
    i = end;
    if (regions.length >= 20) {
      regions.push("(additional changed regions omitted)");
      break;
    }
  }
  return { same: regions.length === 0, regions };
}

/** Build a run-local receipt for the exact bytes this tool returned. */
function receiptFor(
  ctx: SourceToolContext,
  file: MaterialFile,
  callId: string,
  content: string,
  offset: number,
  returnedLines: number,
  nextOffset: number | null,
  truncated: boolean,
): RemoteReceipt {
  const meta: RemoteReadMeta = {
    serverId: "noesis-builtin",
    toolName: SOURCE_READ_TOOL,
    resourceArgsKey: stableResourceArgs({ path: file.path }),
    requestedOffset: offset,
    callId,
    // The tool returns the exact requested window: nothing is clipped
    // beyond the declared limit, so hostTruncated is always false and the
    // peer truncation flag tracks whether more lines exist.
    peerTruncated: truncated,
    hostTruncated: false,
    nonLineOffset: false,
    returnedLines,
    nextOffset,
  };
  return {
    sourceId: file.sourceId,
    versionId: file.versionId,
    path: file.path,
    content,
    readMeta: meta,
  };
}

/**
 * Materialize the frozen snapshot files backing the tools, ONCE per turn.
 * Strictly bounded to the given (sourceId, versionId) pairs — a missing
 * snapshot yields no files (never a host read). Shared byte identity with
 * the assembler's materialization: same snapshot, same files.
 */
export function materializeSourceFiles(
  sources: SourceService,
  sourceRefs: Array<{ sourceId: string; versionId: string }>,
): MaterialFile[] {
  const files: MaterialFile[] = [];
  for (const ref of sourceRefs) {
    const snap = sources.getSnapshot(ref.versionId);
    if (!snap) continue;
    for (const file of snap.files) {
      if (file.excluded) continue;
      files.push({ sourceId: ref.sourceId, versionId: ref.versionId, path: file.path, content: file.content });
    }
  }
  return files;
}

/** Execute one built-in source tool call. Args are pre-validated as JSON objects. */
export function executeSourceToolCall(ctx: SourceToolContext, rawName: string, callId: string, args: Record<string, unknown>): SourceToolResult {
  if (ctx.sourceRefs.length === 0) {
    return fail(callId, "No sources are authorized for this run.");
  }
  switch (rawName) {
    case SOURCE_LIST_TOOL: {
      const lines = ctx.files.map((f) => {
        const lc = lineCount(f.content);
        return `- ${f.path} (${f.content.length} bytes, ${lc} lines)`;
      });
      const header = `${ctx.files.length} file(s) across ${new Set(ctx.sourceRefs.map((r) => r.sourceId)).size} source(s). Use noesis_source_search to find content and noesis_source_read for exact line ranges.`;
      return { callId, ok: true, content: [header, ...lines].join("\n") };
    }
    case SOURCE_SEARCH_TOOL: {
      const query = typeof args["query"] === "string" ? args["query"].trim() : "";
      const mode = typeof args["mode"] === "string" ? args["mode"] : "literal";
      const limitRaw = typeof args["limit"] === "number" ? Math.floor(args["limit"]) : 20;
      const limit = Math.max(1, Math.min(MAX_SEARCH_RESULTS, limitRaw));
      if (query.length === 0 || query.length > 200) {
        return fail(callId, "Argument 'query' must be a string of 1-200 characters.");
      }
      if (mode === "symbol") {
        // Symbol search over the indexed files: report symbol name + location.
        const results: string[] = [];
        for (const f of ctx.files) {
          const q = query.toLowerCase();
          const contentLines = f.content.split("\n");
          for (let i = 0; i < contentLines.length && results.length < limit; i++) {
            const line = contentLines[i]!;
            const symbolMatch = line.match(/(?:function|class|const|let|interface|type|def)\s+([A-Za-z_$][\w$]*)/);
            if (symbolMatch && symbolMatch[1]!.toLowerCase().includes(q)) {
              results.push(`${f.path}:${i + 1}: symbol ${symbolMatch[1]}`);
            }
          }
          if (results.length >= limit) break;
        }
        return {
          callId,
          ok: true,
          content: results.length > 0 ? results.join("\n") : `No symbols matching "${query}" in the authorized sources.`,
        };
      }
      if (mode === "path") {
        const q = query.toLowerCase();
        const matches = ctx.files.filter((f) => f.path.toLowerCase().includes(q)).slice(0, limit);
        return {
          callId,
          ok: true,
          content: matches.length > 0 ? matches.map((f) => `- ${f.path} (${f.content.length} bytes)`).join("\n") : `No paths matching "${query}".`,
        };
      }
      if (mode === "regex") {
        // Regex mode is DISABLED: the model supplies this pattern and the
        // JavaScript RegExp engine is a backtracking engine — even
        // innocent-looking patterns like ^a*a*a*…*b$ exhibit catastrophic
        // backtracking on short non-matching inputs, and a synchronous test
        // over every line of every file on the event loop would freeze the
        // server, worker ticks, and lease heartbeats indefinitely. Pattern
        // denylists are NOT a security boundary (audited bypass:
        // ^a*a*a*a*a*a*a*a*a*a*b$). A linear-time engine (RE2) is required
        // before regex mode can be re-enabled; until then, fail cleanly and
        // direct the model to literal search, which covers most use cases.
        return fail(callId, "Regex search is unavailable: the runtime cannot bound regex execution safely. Use literal search (mode \"literal\"), path search (mode \"path\"), or symbol search (mode \"symbol\") instead.");
      }
      const q = query.toLowerCase();
      const results: string[] = [];
      for (const f of ctx.files) {
        const lines = f.content.split("\n");
        for (let i = 0; i < lines.length && results.length < limit; i++) {
          const line = lines[i]!.slice(0, 4096);
          if (line.toLowerCase().includes(q)) {
            results.push(`${f.path}:${i + 1}: ${line.trim().slice(0, 240)}`);
          }
        }
        if (results.length >= limit) break;
      }
      return {
        callId,
        ok: true,
        content: results.length > 0 ? results.join("\n") : `No ${mode} matches for "${query}" in the authorized sources.`,
      };
    }
    case SOURCE_READ_TOOL: {
      const path = typeof args["path"] === "string" ? args["path"] : "";
      const file = findFile(ctx.files, path);
      if (!file) {
        const known = ctx.files.map((f) => f.path).slice(0, 10).join(", ");
        return fail(callId, `No file "${path}" in the authorized sources. Known paths: ${known}${ctx.files.length > 10 ? "…" : ""}`);
      }
      const offset = typeof args["offset"] === "number" && Number.isFinite(args["offset"]) ? Math.max(1, Math.floor(args["offset"] as number)) : 1;
      const limit = typeof args["limit"] === "number" && Number.isFinite(args["limit"]) ? Math.max(1, Math.min(MAX_READ_LINES, Math.floor(args["limit"] as number))) : MAX_READ_LINES;
      const lines = file.content.split("\n");
      const totalLines = lines.length;
      if (offset > totalLines) {
        return fail(callId, `Offset ${offset} is past the end of ${path} (${totalLines} lines).`);
      }
      // Line-boundary slicing: accumulate whole lines until adding the next
      // one would exceed the char cap. A mid-line cut previously dropped the
      // remainder of the sliced line permanently — the next read started on
      // the FOLLOWING line, violating the receipt's own line contract.
      const slice: string[] = [];
      let content = "";
      let truncatedByChars = false;
      for (let i = offset - 1; i < Math.min(offset - 1 + limit, totalLines); i++) {
        const line = lines[i]!;
        const candidate = slice.length === 0 ? line : content + "\n" + line;
        if (candidate.length > MAX_READ_CHARS) {
          if (slice.length === 0) {
            // A single line larger than the whole cap: returning it intact
            // would violate the declared output bound, and truncating it
            // would silently lose data. Reject with an actionable error and
            // NO cursor advance — the caller can re-plan (the model is
            // told the line's length).
            return fail(callId, `${path} line ${offset} is ${line.length} characters, exceeding the ${MAX_READ_CHARS}-character read cap. The line cannot be returned in one read and is not truncated. Process this file with noesis_source_search (mode "literal") or split the file before upload.`);
          }
          truncatedByChars = true;
          break;
        }
        slice.push(line);
        content = candidate;
      }
      const returnedLines = slice.length;
      const lastLine = offset - 1 + returnedLines;
      const hasMore = lastLine < totalLines || truncatedByChars;
      const nextOffset = hasMore ? lastLine + 1 : null;
      const header = truncatedByChars
        ? `${path} lines ${offset}-${lastLine} (character limit reached; ${totalLines - lastLine} more lines follow)`
        : `${path} lines ${offset}-${lastLine}${hasMore ? ` of ${totalLines}` : " (end of file)"}`;
      const receipt = receiptFor(ctx, file, callId, content, offset, returnedLines, nextOffset, hasMore);
      return { callId, ok: true, content: `${header}\n${content}`, receipt };
    }
    case SOURCE_DIFF_TOOL: {
      const sourceId = typeof args["sourceId"] === "string" ? args["sourceId"] : "";
      const versions = ctx.sourceRefs.filter((r) => r.sourceId === sourceId);
      if (versions.length === 0) {
        return fail(callId, `Source "${sourceId}" is not authorized for this run.`);
      }
      if (versions.length === 1) {
        return fail(callId, `Only one frozen version of "${sourceId}" is in scope; there is nothing to diff.`);
      }
      const lines: string[] = [];
      // Chronological order from versionTimestamps (observed_at), NOT the
      // random UUID string comparison — and deduplicate by path so each
      // file's diff appears once, not once per version iteration.
      // H-6 (audit): numeric (timestamp, orderIndex) comparison — never
      // Date.parse a fallback index string ("0" parses as NaN, "1" as
      // 2001-01-01). When observedAt is absent or ties within the same
      // millisecond, the versionTimestamps array order breaks the tie.
      const observedOf = new Map(ctx.versionTimestamps.map((v) => [v.versionId, Date.parse(v.observedAt)]));
      const versionOrder = new Map(ctx.versionTimestamps.map((v, i) => [v.versionId, i]));
      const compareVersions = (aId: string | null, bId: string | null): number => {
        const aTime = observedOf.get(aId ?? "");
        const bTime = observedOf.get(bId ?? "");
        const aFinite = aTime !== undefined && Number.isFinite(aTime);
        const bFinite = bTime !== undefined && Number.isFinite(bTime);
        // A version with a finite timestamp always sorts before one without
        // — regardless of ctx.files order.
        if (aFinite && bFinite && aTime !== bTime) return aTime - bTime;
        if (aFinite !== bFinite) return aFinite ? -1 : 1;
        // Missing entries sort AFTER all listed ones (length sentinel), so
        // the old `?? 0` cannot fake a tie with index 0.
        const aIdx = versionOrder.get(aId ?? "") ?? ctx.versionTimestamps.length;
        const bIdx = versionOrder.get(bId ?? "") ?? ctx.versionTimestamps.length;
        return aIdx - bIdx;
      };
      const seenPaths = new Set<string>();
      for (const file of ctx.files.filter((f) => f.sourceId === sourceId)) {
        if (seenPaths.has(file.path)) continue;
        const counterpart = ctx.files.find((f) => f.sourceId === sourceId && f.path === file.path && f.versionId !== file.versionId);
        if (!counterpart) continue;
        seenPaths.add(file.path);
        const [older, newer] =
          compareVersions(file.versionId, counterpart.versionId) <= 0 ? [file, counterpart] : [counterpart, file];
        const d = diffContents(older.content, newer.content);
        if (d.same) {
          lines.push(`${file.path}: identical across versions`);
        } else {
          lines.push(`${file.path} (${older.versionId} → ${newer.versionId}):`, ...d.regions.map((r) => r));
        }
      }
      return { callId, ok: true, content: lines.join("\n\n") || `No comparable files for "${sourceId}".` };
    }
    default:
      return fail(callId, `Unknown source tool "${rawName}".`);
  }
}
