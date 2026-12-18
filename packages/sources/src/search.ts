import type { SourceKind } from "@noesis/contracts";

export interface SearchHit {
  path: string;
  lineStart: number;
  lineEnd: number;
  excerpt: string;
  score: number;
}

export interface SymbolInfo {
  name: string;
  kind: "function" | "class" | "interface" | "type" | "const" | "def";
  path: string;
  lineStart: number;
  lineEnd: number;
  signature: string;
  language: "python" | "typescript" | "text";
}

const CONTEXT_LINES = 3;

/** Bounded literal search across imported files. Never infers absence. */
export function literalSearch(
  files: Array<{ path: string; content: string }>,
  query: string,
  limit = 50,
): SearchHit[] {
  const hits: SearchHit[] = [];
  const q = query.toLowerCase();
  for (const file of files) {
    const lines = file.content.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const idx = lines[i]!.toLowerCase().indexOf(q);
      if (idx === -1) continue;
      const start = Math.max(0, i - CONTEXT_LINES);
      const end = Math.min(lines.length - 1, i + CONTEXT_LINES);
      hits.push({
        path: file.path,
        lineStart: start + 1,
        lineEnd: end + 1,
        excerpt: lines.slice(start, end + 1).join("\n"),
        score: 1 - Math.min(0.9, idx / Math.max(1, lines[i]!.length)),
      });
      if (hits.length >= limit) return hits;
    }
  }
  return hits;
}

/** Path matching: returns files whose path contains the query. */
export function pathSearch(files: Array<{ path: string }>, query: string, limit = 50): string[] {
  const q = query.toLowerCase();
  return files.filter((f) => f.path.toLowerCase().includes(q)).slice(0, limit).map((f) => f.path);
}

const PY_DEF = /^\s*(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(?/;
const TS_DECL =
  /^\s*(?:export\s+)?(?:declare\s+)?(?:async\s+)?(function|class|interface|type|const|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/;

function languageFor(path: string): "python" | "typescript" | "text" {
  const lower = path.toLowerCase();
  if (lower.endsWith(".py") || lower.endsWith(".pyi")) return "python";
  if (lower.endsWith(".ts") || lower.endsWith(".tsx") || lower.endsWith(".mts") || lower.endsWith(".cts")) return "typescript";
  return "text";
}

/**
 * Syntax-aware symbol extraction for Python and TypeScript. Other languages
 * fall back to a text-only label; parser coverage is recorded by the caller.
 */
export function extractSymbols(
  files: Array<{ path: string; content: string }>,
): { symbols: SymbolInfo[]; coverage: Array<{ path: string; language: string; extracted: boolean }> } {
  const symbols: SymbolInfo[] = [];
  const coverage: Array<{ path: string; language: string; extracted: boolean }> = [];

  for (const file of files) {
    const language = languageFor(file.path);
    const extracted = language !== "text";
    coverage.push({ path: file.path, language, extracted });
    if (!extracted) continue;

    const lines = file.content.split("\n");
    let current: { name: string; kind: SymbolInfo["kind"]; start: number; signature: string } | null = null;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const match = language === "python" ? PY_DEF.exec(line) : TS_DECL.exec(line);
      if (!match) continue;
      const kindWord = match[1]!;
      const name = match[2]!;
      const kind: SymbolInfo["kind"] =
        kindWord === "def" ? "function"
        : kindWord === "class" ? "class"
        : kindWord === "interface" ? "interface"
        : kindWord === "type" ? "type"
        : kindWord === "const" ? "const"
        : "function";
      // Close previous symbol at the next declaration or dedent heuristic.
      if (current) {
        symbols.push({
          name: current.name,
          kind: current.kind,
          path: file.path,
          lineStart: current.start + 1,
          lineEnd: i,
          signature: current.signature,
          language,
        });
      }
      current = { name, kind, start: i, signature: line.trim() };
    }
    if (current) {
      symbols.push({
        name: current.name,
        kind: current.kind,
        path: file.path,
        lineStart: current.start + 1,
        lineEnd: lines.length,
        signature: current.signature,
        language,
      });
    }
  }

  return { symbols, coverage };
}

/** Read a line range from a file's content, 1-based inclusive. */
export function readLines(content: string, lineStart: number, lineEnd: number): string {
  const lines = content.split("\n");
  const start = Math.max(1, lineStart);
  const end = Math.min(lines.length, lineEnd);
  return lines.slice(start - 1, end).join("\n");
}

export function detectKind(path: string, content: string): SourceKind {
  const lower = path.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "markdown";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".csv") || lower.endsWith(".tsv")) return "csv";
  if (lower.endsWith(".pdf")) return "pdf";
  if (lower.endsWith(".png") || lower.endsWith(".jpg") || lower.endsWith(".jpeg") || lower.endsWith(".gif") || lower.endsWith(".webp")) return "image";
  if (lower.endsWith(".py") || lower.endsWith(".ts") || lower.endsWith(".tsx") || lower.endsWith(".js") || lower.endsWith(".jsx") || lower.endsWith(".go") || lower.endsWith(".rs") || lower.endsWith(".java") || lower.endsWith(".c") || lower.endsWith(".cpp") || lower.endsWith(".h") || lower.endsWith(".rb") || lower.endsWith(".sh")) return "code";
  if (content.trimStart().startsWith("<!DOCTYPE") || content.trimStart().startsWith("<html")) return "markdown";
  return "text";
}
