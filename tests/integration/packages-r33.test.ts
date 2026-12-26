import { describe, it, expect } from "vitest";
import { SourceService } from "../../packages/sources/src/source-service.js";
import { looksLikePdf } from "../../packages/sources/src/pdf.js";
import { importZip, collectZipSymlinks } from "../../packages/sources/src/zip.js";
import { zipSync } from "fflate";
import { BudgetLedger, BudgetExhaustedError } from "../../packages/runtime/src/budget.js";
import { assembleRequest } from "../../packages/runtime/src/context.js";

/** Round-33 package-level regressions: source cache eviction, deterministic
 * "latest" selection, PDF magic bytes, ZIP bounds/symlinks, budget ceilings,
 * and context-budget accounting. */
describe("SourceService eviction and latest-version selection", () => {
  const makeSource = (svc: SourceService, title: string) =>
    svc.createSource({ chatId: null, projectId: null, title, origin: "inline", locator: "" });

  it("evictSource removes snapshots by version key: getSnapshot, latestSnapshot, getSource all stop serving deleted material", async () => {
    const svc = new SourceService();
    const source = makeSource(svc, "t");
    const snap = await svc.ingest({ sourceId: source.id, text: "secret body text" });
    expect(svc.latestSnapshot(source.id)).toBeDefined();
    expect(svc.getSnapshot(snap.versionId)).toBeDefined();
    svc.evictSource(source.id);
    expect(svc.latestSnapshot(source.id)).toBeUndefined();
    expect(svc.getSnapshot(snap.versionId)).toBeUndefined();
    expect(svc.getSource(source.id)).toBeUndefined();
  });

  it("latestSnapshot follows ingestion order even when the new version id sorts lexicographically LOWER (20 ingests)", async () => {
    const svc = new SourceService();
    const source = makeSource(svc, "t");
    let lastMarker = "";
    for (let i = 0; i < 20; i++) {
      lastMarker = `generation-${i}`;
      await svc.ingest({ sourceId: source.id, text: lastMarker });
      expect(svc.latestSnapshot(source.id)?.files[0]?.content).toBe(lastMarker);
    }
  });
});

describe("looksLikePdf magic bytes", () => {
  it("recognizes raw %PDF- bytes with NO filename (String(Uint8Array) coercion previously returned false forever)", () => {
    const bytes = new TextEncoder().encode("%PDF-1.7 body");
    expect(looksLikePdf(bytes)).toBe(true);
    expect(looksLikePdf(new TextEncoder().encode("plain text"), "report.pdf")).toBe(true); // extension fallback
    expect(looksLikePdf(new TextEncoder().encode("plain text"))).toBe(false);
  });
});

describe("importZip bounds", () => {
  it("rejects Windows-backslash exclusion paths (node_modules\\.env bypassed split-on-slash)", () => {
    const enc = new TextEncoder();
    const archive = zipSync({
      "node_modules\\pkg\\index.js": enc.encode("export {}"),
      "src\\.env": enc.encode("SECRET=1"),
    });
    const result = importZip(new Uint8Array(archive));
    const excluded = result.files.filter((f) => f.excluded);
    expect(excluded.length).toBe(2);
    const reasons = excluded.map((f) => f.excludeReason).join(",");
    expect(reasons).toContain("dependency");
    expect(reasons).toContain("credential");
  });

  it("zero-byte regular files are preserved; directory entries stay excluded", () => {
    const enc = new TextEncoder();
    // zipSync emits "dir/" entries for nested paths — plus explicit empty
    // files at root and depth.
    const archive = zipSync({
      ".gitkeep": new Uint8Array(0),
      "src/empty.ts": new Uint8Array(0),
      "src/a.ts": enc.encode("export const a = 1;"),
    });
    const result = importZip(new Uint8Array(archive));
    const kept = result.files.filter((f) => !f.excluded);
    const emptyKept = kept.filter((f) => f.path === ".gitkeep" || f.path === "src/empty.ts");
    expect(emptyKept.length).toBe(2);
    for (const f of emptyKept) {
      expect(f.content).toBe("");
    }
    expect(kept.some((f) => f.path === "src/a.ts")).toBe(true);
    // No issue was recorded for the empty files: they are legitimate content.
    expect(result.issues.filter((i) => i.path === ".gitkeep" || i.path === "src/empty.ts")).toEqual([]);
  });
  it("collectZipSymlinks flags S_IFLNK entries from the central directory", () => {
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(4, 28); // name length
    header.writeUInt16LE(0, 30); // extra
    header.writeUInt16LE(0, 32); // comment
    header.writeUInt32LE((0o120777 << 16) >>> 0, 38); // external attrs: S_IFLNK | 0777
    const name = Buffer.from("evil");
    expect(collectZipSymlinks(new Uint8Array(Buffer.concat([header, name]))).has("evil")).toBe(true);
    // A regular file mode (0o100644) is not a symlink.
    header.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    expect(collectZipSymlinks(new Uint8Array(Buffer.concat([header, name]))).has("evil")).toBe(false);
  });
});

describe("BudgetLedger ceilings and reserved-cost release", () => {
  const budget = {
    maxModelCalls: 10,
    maxToolReads: 10,
    maxWallClockMs: 60_000,
    maxInputTokens: 100,
    maxOutputTokens: 50,
    maxCostAmount: 1_000,
  };

  it("reserve() enforces token ceilings without leaking modelCalls on throw", () => {
    const ledger = new BudgetLedger(budget);
    expect(() => ledger.reserve("model_call", 90, 60, null)).toThrow(BudgetExhaustedError); // output ceiling
    expect(() => ledger.reserve("model_call", 200, 10, null)).toThrow(BudgetExhaustedError); // input ceiling
    // Neither throw consumed a call.
    expect(ledger.getState().modelCalls).toBe(0);
    const res = ledger.reserve("model_call", 10, 5, 400); // ok
    expect(ledger.getState().modelCalls).toBe(1);
    ledger.reconcile(res.id, { inputTokens: 12, outputTokens: 6, cost: { amount: 300, currency: "USD", priceVersion: "test" } });
    // Reserved estimate released; actual counted once.
    expect(ledger.getState().reservedCostSubunits).toBe(0);
    expect(ledger.getState().actualCostSubunits).toBe(300);
    // Cost ceiling counts actuals + new reserves.
    expect(() => ledger.reserve("model_call", 5, 5, 900)).toThrow(BudgetExhaustedError); // 300 + 900 > 1000
  });
});

describe("assembleRequest budget accounting", () => {
  it("system + pinned tokens reduce the history budget and omissions stay a contiguous oldest prefix", () => {
    const longHistory = Array.from({ length: 10 }, (_, i) => ({
      messageId: `m${i}`,
      role: "user" as const,
      content: `history message ${i} `.padEnd(200, "x"),
    }));
    const assembled = assembleRequest({
      contextTokens: 1_000,
      overheadReserve: 50,
      outputReserve: 100,
      systemParts: ["You are Noesis. ".repeat(30)],
      pinnedItems: [{ id: "p1", text: "Always cite evidence. ".repeat(20) }],
      history: longHistory,
      currentRequest: "answer this",
      sourceBlocks: [],
      attachmentBlocks: [],
    });
    // Total must fit the window.
    expect(assembled.report.tokenEstimate + 100 + 50).toBeLessThanOrEqual(1_000);
    // Retained history is a contiguous suffix: the omitted set is a prefix.
    const omittedIds = new Set(
      assembled.report.omitted.filter((o) => o.reason === "omitted: context budget").map((o) => o.messageId),
    );
    const keptIds = assembled.report.includedMessageIds.filter((id) => id.startsWith("m"));
    if (omittedIds.size > 0 && keptIds.length > 0) {
      const firstKept = Number((keptIds[0] as string).slice(1));
      for (let i = 0; i < firstKept; i++) expect(omittedIds.has(`m${i}`)).toBe(true);
    }
  });
});
