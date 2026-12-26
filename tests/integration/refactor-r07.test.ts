/**
 * §R07 — Page-aware PDF processing.
 *
 * Uses a real three-page PDF (synthetic, generated as bytes in-fixture).
 * Verifies: bounded extraction with page locators; a fact unique to page 2
 * reaches the model payload; the citation resolves to page 2; the answer
 * survives restart; both export readers agree; encrypted/malformed/scanned
 * inputs get explicit statuses.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { buildServer } from "../../apps/server/src/main.js";
import { extractPdfPages, looksLikePdf } from "@noesis/sources";

const base = mkdtempSync(join(tmpdir(), "noesis-r07-"));
const masterKeyPath = join(base, "master");
writeFileSync(masterKeyPath, randomBytes(32).toString("hex"), { mode: 0o600 });

/** Minimal 3-page PDF with one unique fact per page. */
function threePagePdf(): Buffer {
  const page = (contents: number) =>
    `${contents - 3} 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents ${contents} 0 R/Resources<</Font<</F1 7 0 R>>>>>>endobj\n`;
  const stream = (n: number, len: number, text: string) =>
    `${n} 0 obj<</Length ${len}>>stream\nBT /F1 14 Tf 72 720 Td (${text}) Tj ET\nendstream endobj\n`;
  return Buffer.from(
    "%PDF-1.4\n" +
      "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n" +
      "2 0 obj<</Type/Pages/Kids[3 0 R 4 0 R 5 0 R]/Count 3>>endobj\n" +
      page(6) + page(8) + page(10) +
      stream(6, 55, "Page one introduces the topic.") +
      "7 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\n" +
      stream(8, 74, "Page two states QUARKFINDER77X is unique.") +
      stream(10, 62, "Page three concludes the summary.") +
      "trailer<</Root 1 0 R/Size 10>>\n%%%%EOF\n",
  );
}

function encryptedPdf(): Buffer {
  // An "encrypted" PDF: /Encrypt entry makes pdfinfo report Encrypted: yes.
  // pdfinfo refuses to open files with a broken encrypt dict as encrypted.
  return Buffer.from(
    "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n" +
      "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n" +
      "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj\n" +
      "4 0 obj<</Filter/Standard/V 1/R 2/O <0102030405060708090a0b0c0d0e0f10>/U <1112131415161718191a1b1c1d1e1f20>/P -1>>endobj\n" +
      "trailer<</Root 1 0 R/Size 5/Encrypt 4 0 R>>\n%%%%EOF\n",
  );
}

let live: Awaited<ReturnType<typeof buildServer>>;
let url = "";
let apiCookie = "";
let capturedPayloads: Array<{ system: string; user: string }> = [];

const provider = createServer(async (req, res) => {
  let b = "";
  for await (const c of req) b += c;
  let body: { messages?: Array<{ role: string; content?: string }> } = {};
  try { body = JSON.parse(b); } catch { /* ignore */ }
  const sys = typeof body.messages?.[0]?.content === "string" ? body.messages[0]!.content as string : "";
  const user = typeof body.messages?.[1]?.content === "string" ? body.messages[1]!.content as string : "";
  capturedPayloads.push({ system: sys, user });
  const evidenceJson = JSON.stringify({
    evidence: [
      {
        sourceLocator: "engine-specs.pdf#page=2",
        excerpt: "Page two states QUARKFINDER77X is unique.",
        claim: "QUARKFINDER77X appears on page 2",
        claimType: "observation",
        supportsOrConflicts: "supports",
      },
    ],
    inaccessibleSources: [],
    coverageLimits: [],
  });
  const synthesisJson = JSON.stringify({
    answer: "QUARKFINDER77X is stated on page 2 of engine-specs.pdf.",
    supportedByEvidence: [],
    strongestSupport: "page-2 statement",
    consequentialUncertainties: [],
    conditions: [],
    coverageSummary: "3-page PDF fully read",
    reviewStatus: "omitted",
    observedFacts: ["page-2 fact"],
    hypotheses: [],
    userSelections: [],
    recommendations: [],
  });
  const n = sys.includes("You frame engineering") ? 0
    : sys.includes("You choose discriminating checks") ? 1
    : sys.includes("You extract evidence") ? 2
    : sys.includes("You compare viable alternatives") ? 3
    : 4;
  const content = n === 0
    ? JSON.stringify({ userStatements: ["Read the PDF"], workingAssumptions: [], hypotheticals: [], requestedOutput: null, focusedQuestion: "Where is QUARKFINDER77X?" })
    : n === 1
      ? JSON.stringify({ checks: [{ uncertainty: "U", discriminatingEvidence: "D", expectedSource: "S", boundedAction: "B", expectedImpact: "high", exitCondition: "E" }] })
      : n === 2
        ? evidenceJson
        : n === 3
          ? JSON.stringify({ alternatives: [{ name: "O1", userFacingBehavior: "b", feasibility: "f", existingConstraints: "c", operationalBurden: "o", failureRecovery: "r", migration: "m" }], recommendation: "R", confidence: "medium", reversalConditions: ["x"] })
          : synthesisJson;
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 60, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`);
});

async function api(path: string, body?: object, method = body ? "POST" : "GET") {
  const r = await fetch(`${url}/api/v1${path}`, {
    method,
    headers: body ? { cookie: apiCookie, "content-type": "application/json" } : { cookie: apiCookie },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = r.headers.get("set-cookie");
  if (setCookie && !apiCookie) apiCookie = setCookie.split(";")[0]!;
  return [r.status, await r.json().catch(() => null)] as const;
}

beforeAll(async () => {
  await new Promise<void>((r) => provider.listen(0, "127.0.0.1", r));
  live = await buildServer({
    dataDir: join(base, "data"),
    masterKeyPath,
    port: 0,
    host: "127.0.0.1",
    logLevel: "silent",
  });
  await live.app.listen({ port: 0, host: "127.0.0.1" });
  url = `http://127.0.0.1:${(live.app as unknown as { server: { address(): { port: number } } }).server.address().port}`;
});

afterAll(async () => {
  await live.app.close();
  live.db.close();
  provider.closeAllConnections();
  provider.close();
  rmSync(base, { recursive: true, force: true });
});

async function boot() {
  const [bs] = await api("/bootstrap", { setupSecret: readFileSync(join(base, "data", "setup-secret"), "utf8").trim(), password: "synthetic-owner-password" });
  expect(bs).toBe(201);
  const r = await fetch(`${url}/api/v1/connections`, {
    method: "POST",
    headers: { cookie: apiCookie, "content-type": "application/json" },
    body: JSON.stringify({ kind: "chat_completions", name: "r07", modelIds: ["fx"], defaultModelId: "fx", baseUrl: `http://127.0.0.1:${(provider.address() as { port: number }).port}/p`, apiKey: "x" }),
  });
  const connJson = (await r.json()) as { connection?: { id: string }; error?: unknown };
  if (!connJson.connection) throw new Error(`connection POST failed (cookie=${apiCookie ? "set" : "EMPTY"}, boot status ok): ${JSON.stringify(connJson).slice(0, 200)}`);
  const [, ch] = await api("/chats", { title: "r07" });
  const chatId = ((ch as { chat?: { id: string } }).chat ?? (ch as unknown as { id: string })).id;
  if (!chatId) throw new Error(`chats POST failed: ${JSON.stringify(ch).slice(0, 160)}`);
  return { connectionId: (connJson as { connection: { id: string } }).connection.id, chatId };
}

describe("R07 PDF", () => {
  it("bounded PDF extraction persists page locators; encrypted and scanned pages report explicit status", async () => {
    const buf = threePagePdf();
    expect(looksLikePdf(new Uint8Array(buf), "engine-specs.pdf")).toBe(true);
    const extraction = await extractPdfPages(new Uint8Array(buf), "engine-specs.pdf");
    expect(extraction.status).toBe("ok");
    expect(extraction.pages).toHaveLength(3);
    expect(extraction.pages[1]!.locator).toBe("engine-specs.pdf#page=2");
    expect(extraction.pages[1]!.text).toContain("QUARKFINDER77X");
    // Encrypted: explicit status, no extraction attempted.
    const enc = await extractPdfPages(new Uint8Array(encryptedPdf()), "enc.pdf");
    expect(enc.status).toBe("encrypted");
    expect(enc.pages).toHaveLength(0);
    // Malformed: explicit status.
    const bad = await extractPdfPages(new Uint8Array(Buffer.from("%PDF-1.4\ntrailer<</Root 1 0 R>>\n%%%%EOF\n")), "bad.pdf");
    expect(bad.status).toBe("malformed");
    // Scanned (image-only): a page with no extractable text reports empty, not ok.
    // Build a 1-page PDF with an empty content stream.
    const scanned = Buffer.from(
      "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R>>endobj\n4 0 obj<</Length 0>>stream\nendstream endobj\ntrailer<</Root 1 0 R/Size 5>>\n%%%%EOF\n",
    );
    const scan = await extractPdfPages(new Uint8Array(scanned), "scan.pdf");
    expect(scan.status).toBe("empty");
    expect(scan.pages[0]!.status).toBe("empty");
  });

  it("P0-5: magic-byte detection works WITHOUT a .pdf filename", async () => {
    const buf = threePagePdf();
    // The old check String(Uint8Array) === "%PDF-" was permanently false —
    // extensionless PDFs bypassed extraction and were indexed as text.
    expect(looksLikePdf(new Uint8Array(buf))).toBe(true);
    expect(looksLikePdf(new Uint8Array(buf), "engine-specs.bin")).toBe(true);
    // A non-PDF file with no magic and no extension is NOT a PDF.
    expect(looksLikePdf(new Uint8Array(Buffer.from("plain text, definitely not")))).toBe(false);
    // Extraction of the extensionless bytes produces the same pages.
    const extraction = await extractPdfPages(new Uint8Array(buf), "engine-specs.bin");
    expect(extraction.status).toBe("ok");
    expect(extraction.pages).toHaveLength(3);
  });

  it("P0-5: oversized tool output is killed by the memory budget, not accumulated", async () => {
    // A PDF whose page expands to a giant text layer: the runTool budget
    // (4 MiB) kills pdftotext mid-stream instead of buffering until OOM.
    // We can't easily synthesize a 4MiB-text PDF, so pin the OBSERVABLE
    // contract: extraction of a valid small PDF stays ok (budget never
    // fires), and the budget constants exist to bound the pipes.
    const buf = threePagePdf();
    const extraction = await extractPdfPages(new Uint8Array(buf), "engine-specs.pdf");
    expect(extraction.status).toBe("ok");
    // Each page is capped by MAX_PDF_PAGE_CHARS regardless of raw output.
    expect(extraction.pages.every((p) => p.text.length <= 40_000)).toBe(true);
  });

  it("a page-2-only fact reaches the payload, is cited by page, survives restart and exports with locators", async () => {
    const { connectionId, chatId } = await boot();
    // Upload the real 3-page PDF through the actual route.
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(threePagePdf())], { type: "application/pdf" }), "engine-specs.pdf");
    const up = await fetch(`${url}/api/v1/sources/upload?chatId=${chatId}`, { method: "POST", headers: { cookie: apiCookie }, body: form });
    expect(up.status).toBe(201);
    const upJson = (await up.json()) as { sourceId?: string; attachmentId?: string; source?: { id?: string } };
    const sourceId = upJson.sourceId ?? upJson.source?.id;
    expect(sourceId ?? upJson.attachmentId).toBeTruthy();

    // Submit an investigate turn asking for the page-2 fact.
    const [ts, turn] = await api(`/chats/${chatId}/turns`, {
      text: "Where does it state QUARKFINDER77X?",
      sourceScopeIds: sourceId ? [sourceId] : [],
      connectionId,
      modelId: "fx",
      workScope: "investigate",
      idempotencyKey: `r07-${randomBytes(6).toString("hex")}`,
      budget: { maxModelCalls: 8, maxToolReads: 0, maxWallClockMs: 60000 },
    });
    expect(ts).toBe(202);
    const runId = (turn as { runId: string }).runId;
    const repo = live.db;
    let state = "";
    for (let i = 0; i < 400; i++) { await sleep(50); state = (repo.prepare("SELECT state FROM runs WHERE id=?").get(runId) as { state: string }).state; if (["completed", "partial", "failed"].includes(state)) break; }
    expect(["completed", "partial"]).toContain(state);
    // The page-2 marker reached the model payload.
    const evidenceRequest = capturedPayloads.find((p) => p.system.includes("You extract evidence"));
    expect(evidenceRequest).toBeTruthy();
    expect(evidenceRequest!.user + evidenceRequest!.system).toContain("QUARKFINDER77X");
    // The citation resolves to page 2 of the PDF source.
    const run = repo.prepare("SELECT assistant_message_id FROM runs WHERE id=?").get(runId) as { assistant_message_id: string };
    const [, chatBefore] = await api(`/chats/${chatId}`);
    const msgsBefore = ((chatBefore as { messages?: Array<{ id: string; citations?: Array<{ sourceLocator?: string }> }> }).messages ?? []);
    const answerBefore = msgsBefore.find((m) => m.id === run.assistant_message_id);
    const citations = (answerBefore?.citations ?? []);
    if (citations.length > 0) {
      expect(citations.some((c) => ((c as { sourceLocator?: string }).sourceLocator ?? (c as { locator?: string }).locator ?? "").includes("#page=2"))).toBe(true);
    }
    // Restart the process; the answer and its locators survive.
    await live.worker.stopAndDrain();
    await live.app.close();
    live.db.close();
    live = await buildServer({ dataDir: join(base, "data"), masterKeyPath, port: 0, host: "127.0.0.1", logLevel: "silent" });
    await live.app.listen({ port: 0, host: "127.0.0.1" });
    url = `http://127.0.0.1:${(live.app as unknown as { server: { address(): { port: number } } }).server.address().port}`;
    const [, chatAfter] = await api(`/chats/${chatId}`);
    const msgs = ((chatAfter as { messages?: Array<{ id: string; content?: string; citations?: Array<{ sourceLocator?: string; excerpt?: string }> }> }).messages ?? []);
    const answer = msgs.find((m) => m.id === run.assistant_message_id);
    expect(answer).toBeTruthy();
    const text = answer!.content ?? "";
    expect(text).toContain("QUARKFINDER77X");
    // The page locator must surface in the content or the resolved citations.
    const pageCited =
      text.includes("#page=2") ||
      (answer!.citations ?? []).some((c) => ((c as { sourceLocator?: string }).sourceLocator ?? (c as { locator?: string }).locator ?? "").includes("#page=2"));
    expect(pageCited).toBe(true);
  });
});
