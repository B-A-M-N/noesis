/**
 * §R07 — Bounded, page-aware PDF text extraction.
 *
 * Uses the locally available poppler-utils (`pdftotext`, `pdfinfo`) as the
 * extraction engine. Contract:
 * - Signature check before any parse (raw %PDF bytes are never indexed as text).
 * - Page count and metadata come from `pdfinfo`; malformed files fail with
 *   an explicit reason. Encrypted PDFs are detected via `pdfinfo` and
 *   reported with an explicit `encrypted` page status — never silently
 *   mis-parsed.
 * - Each page is extracted in a separate `pdftotext -f N -l N` invocation
 *   with a wall-clock timeout, so extraction is bounded and cancellable.
 * - Every page gets a stable locator (`<source>#page=N`) and an explicit
 *   status: ok | empty | error. A scanned page yields empty text and is
 *   disclosed as such — no OCR is claimed.
 * - Global limits: page count cap, per-page character cap, total budget.
 *   Exceeding them marks remaining pages `error` with the limit reason.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

export const MAX_PDF_PAGES = 200;
export const MAX_PDF_PAGE_CHARS = 40_000;
export const MAX_PDF_TOTAL_CHARS = 500_000;
const PDF_TIMEOUT_MS = 10_000;
const PDF_MAX_BYTES = 30 * 1024 * 1024;

export interface PdfPageExtraction {
  page: number;
  status: "ok" | "empty" | "error";
  text: string;
  /** Stable page locator: `<source>#page=N`. */
  locator: string;
  error?: string;
}

export interface PdfExtractionResult {
  ok: boolean;
  status: "ok" | "encrypted" | "malformed" | "oversized" | "empty";
  pages: PdfPageExtraction[];
  pageCount: number;
  extractedChars: number;
  issues: string[];
}

/** Like runTool but collects stdout as raw bytes (rasterized page images
 * are binary; UTF-8 decoding would corrupt them). */
function runToolBinary(cmd: string, args: string[], input: Buffer, timeoutMs: number, signal?: AbortSignal): Promise<{ code: number; out: Buffer; err: string }> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      reject(err);
      return;
    }
    const chunks: Buffer[] = [];
    let err = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGKILL");
        reject(new Error(`${cmd} timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);
    const onAbort = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        // The child survives the run otherwise — pdftoppm rendering a large
        // page would keep burning CPU after the caller gave up.
        child.kill("SIGKILL");
        reject(new Error(`${cmd} aborted`));
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (d: Buffer) => { chunks.push(d); });
    child.stderr.on("data", (d: Buffer) => { err += d.toString("utf8"); });
    child.on("error", (e) => {
      if (!settled) { settled = true; clearTimeout(timer); signal?.removeEventListener("abort", onAbort); reject(e); }
    });
    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve({ code: code ?? -1, out: Buffer.concat(chunks), err });
      }
    });
    child.stdin.on("error", () => { /* EPIPE when the tool exits early */ });
    child.stdin.end(input);
  });
}

/** OCR a single PDF page via tesseract, if the host provides it. Rasterizes
 * with pdftoppm (poppler, already a dependency) at 150 dpi and feeds the PNG
 * to `tesseract stdin stdout`. Returns null when either tool is missing or
 * OCR fails — callers keep the page `empty` rather than inventing text. */
async function ocrPdfPage(buf: Buffer, page: number, signal?: AbortSignal): Promise<string | null> {
  try {
    const png = await runToolBinary("pdftoppm", ["-f", String(page), "-l", String(page), "-r", "150", "-png"], buf, PDF_TIMEOUT_MS, signal);
    if (png.code !== 0 || png.out.length === 0) return null;
    const ocr = await runTool("tesseract", ["stdin", "stdout"], png.out, PDF_TIMEOUT_MS * 2, signal);
    if (ocr.code !== 0) return null;
    const text = ocr.out.trim();
    return text.length > 0 ? text : null;
  } catch {
    // ENOENT (tesseract/pdftoppm not installed) or timeout: no OCR.
    return null;
  }
}

function runTool(cmd: string, args: string[], input: Buffer, timeoutMs: number, signal?: AbortSignal): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      reject(err);
      return;
    }
    let out = "";
    let err = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGKILL");
        reject(new Error(`${cmd} timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);
    const onAbort = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        child.kill("SIGKILL");
        reject(new Error(`${cmd} aborted`));
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (d: Buffer) => { out += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { err += d.toString("utf8"); });
    child.on("error", (e) => {
      if (!settled) { settled = true; clearTimeout(timer); signal?.removeEventListener("abort", onAbort); reject(e); }
    });
    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve({ code: code ?? -1, out, err });
      }
    });
    child.stdin.on("error", () => { /* EPIPE when the tool exits early */ });
    child.stdin.end(input);
  });
}

export function looksLikePdf(bytes: Uint8Array, filename?: string): boolean {
  return (bytes.length >= 5 && String(bytes.slice(0, 5)) === "%PDF-") || (!!filename && /\.pdf$/i.test(filename));
}

/** Extract page-aware text from PDF bytes. Bounded and cancellable. */
export async function extractPdfPages(
  bytes: Uint8Array,
  sourceTitle: string,
  opts: { signal?: AbortSignal; maxPages?: number } = {},
): Promise<PdfExtractionResult> {
  const issues: string[] = [];
  if (bytes.length > PDF_MAX_BYTES) {
    return { ok: false, status: "oversized", pages: [], pageCount: 0, extractedChars: 0, issues: [`PDF exceeds ${PDF_MAX_BYTES} bytes`] };
  }
  const buf = Buffer.from(bytes);
  // pdfinfo: page count + encryption detection. A malformed file exits nonzero.
  const info = await runTool("pdfinfo", ["-"], buf, PDF_TIMEOUT_MS, opts.signal)
    .catch(() => runTool("pdfinfo", ["-"], buf, PDF_TIMEOUT_MS, opts.signal));
  if (info.code !== 0) {
    // poppler reports an encrypted document as an "Incorrect password" /
    // "document is encrypted" command-line error rather than a field.
    if (/password|encrypted/i.test(info.err)) {
      return { ok: false, status: "encrypted", pages: [], pageCount: 0, extractedChars: 0, issues: ["PDF is encrypted; provide a decrypted copy"] };
    }
    return { ok: false, status: "malformed", pages: [], pageCount: 0, extractedChars: 0, issues: [`pdfinfo failed: ${info.err.slice(0, 300) || "not a valid PDF"}`] };
  }
  const pagesMatch = info.out.match(/^Pages:\s+(\d+)/m);
  const encrypted = /^Encrypted:\s+yes/m.test(info.out);
  const pageCount = pagesMatch ? Number(pagesMatch[1]) : 0;
  if (encrypted) {
    return { ok: false, status: "encrypted", pages: [], pageCount, extractedChars: 0, issues: ["PDF is encrypted; provide a decrypted copy"] };
  }
  if (pageCount === 0) {
    return { ok: false, status: "malformed", pages: [], pageCount: 0, extractedChars: 0, issues: ["PDF reports zero pages"] };
  }
  const maxPages = opts.maxPages ?? MAX_PDF_PAGES;
  const pages: PdfPageExtraction[] = [];
  let extractedChars = 0;
  let truncatedByLimit = false;
  for (let p = 1; p <= pageCount; p++) {
    if (p > maxPages) {
      truncatedByLimit = true;
      pages.push({ page: p, status: "error", text: "", locator: `${sourceTitle}#page=${p}`, error: `page limit ${maxPages} exceeded` });
      continue;
    }
    if (extractedChars > MAX_PDF_TOTAL_CHARS) {
      truncatedByLimit = true;
      pages.push({ page: p, status: "error", text: "", locator: `${sourceTitle}#page=${p}`, error: `total extraction budget ${MAX_PDF_TOTAL_CHARS} chars exceeded` });
      continue;
    }
    if (opts.signal?.aborted) {
      pages.push({ page: p, status: "error", text: "", locator: `${sourceTitle}#page=${p}`, error: "extraction cancelled" });
      continue;
    }
    let res: { code: number; out: string; err: string };
    try {
      res = await runTool("pdftotext", ["-f", String(p), "-l", String(p), "-", "-"], buf, PDF_TIMEOUT_MS, opts.signal);
    } catch (err) {
      pages.push({ page: p, status: "error", text: "", locator: `${sourceTitle}#page=${p}`, error: String(err).slice(0, 200) });
      continue;
    }
    if (res.code !== 0) {
      pages.push({ page: p, status: "error", text: "", locator: `${sourceTitle}#page=${p}`, error: res.err.slice(0, 200) || `pdftotext exit ${res.code}` });
      continue;
    }
    let text = res.out;
    if (text.length > MAX_PDF_PAGE_CHARS) {
      issues.push(`page ${p} exceeded ${MAX_PDF_PAGE_CHARS} chars and was truncated`);
      text = text.slice(0, MAX_PDF_PAGE_CHARS);
    }
    extractedChars += text.length;
    if (text.trim().length === 0) {
      // Scanned page (no embedded text): try OCR through tesseract when the
      // host provides it. Best-effort — an absent binary or an OCR failure
      // leaves the page honestly `empty`, never fabricated text.
      const ocr = await ocrPdfPage(buf, p, opts.signal);
      if (ocr != null) {
        // TOTAL budget check before appending: without it the last scanned
        // page can overshoot MAX_PDF_TOTAL_CHARS by up to one page cap.
        const remainingTotal = MAX_PDF_TOTAL_CHARS - extractedChars;
        if (remainingTotal <= 0) {
          pages.push({ page: p, status: "error", text: "", locator: `${sourceTitle}#page=${p}` });
          issues.push(`page ${p} OCR dropped: total character budget exhausted`);
          truncatedByLimit = true;
          continue;
        }
        const clipped = ocr.length > Math.min(MAX_PDF_PAGE_CHARS, remainingTotal) ? ocr.slice(0, Math.min(MAX_PDF_PAGE_CHARS, remainingTotal)) : ocr;
        extractedChars += clipped.length;
        pages.push({ page: p, status: "ok", text: clipped, locator: `${sourceTitle}#page=${p}` });
        if (clipped.length < ocr.length) issues.push(`page ${p} OCR output truncated at ${clipped.length} chars`);
        continue;
      }
      pages.push({ page: p, status: "empty", text: "", locator: `${sourceTitle}#page=${p}` });
      continue;
    }
    pages.push({ page: p, status: "ok", text, locator: `${sourceTitle}#page=${p}` });
  }
  if (truncatedByLimit) issues.push("extraction was bounded by configured limits; later pages are marked error, not silently dropped");
  const okPages = pages.filter((p) => p.status === "ok");
  return {
    ok: okPages.length > 0 || pages.every((p) => p.status === "empty"),
    status: okPages.length > 0 ? "ok" : pages.some((p) => p.status === "empty") ? "empty" : "malformed",
    pages,
    pageCount,
    extractedChars,
    issues,
  };
}

/** Per-page retrieval for evidence/preview: bounded single-page read. */
export async function extractPdfPageRange(
  bytes: Uint8Array,
  from: number,
  to: number,
  sourceTitle: string,
  opts: { signal?: AbortSignal } = {},
): Promise<PdfExtractionResult> {
  const buf = Buffer.from(bytes);
  const pages: PdfPageExtraction[] = [];
  for (let p = Math.max(1, from); p <= to; p++) {
    if (opts.signal?.aborted) {
      pages.push({ page: p, status: "error", text: "", locator: `${sourceTitle}#page=${p}`, error: "cancelled" });
      continue;
    }
    let res: { code: number; out: string; err: string };
    try {
      res = await runTool("pdftotext", ["-f", String(p), "-l", String(p), "-", "-"], buf, PDF_TIMEOUT_MS, opts.signal);
    } catch (err) {
      pages.push({ page: p, status: "error", text: "", locator: `${sourceTitle}#page=${p}`, error: String(err).slice(0, 200) });
      continue;
    }
    if (res.code !== 0) {
      pages.push({ page: p, status: "error", text: "", locator: `${sourceTitle}#page=${p}`, error: res.err.slice(0, 200) || `exit ${res.code}` });
      continue;
    }
    pages.push({ page: p, status: res.out.trim().length === 0 ? "empty" : "ok", text: res.out.slice(0, MAX_PDF_PAGE_CHARS), locator: `${sourceTitle}#page=${p}` });
  }
  const okPages = pages.filter((p) => p.status === "ok");
  return { ok: okPages.length > 0, status: okPages.length > 0 ? "ok" : "malformed", pages, pageCount: to, extractedChars: pages.reduce((a, p) => a + p.text.length, 0), issues: [] };
}

void randomUUID; // keep import referenced for future artifact ids
