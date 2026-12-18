import { describe, it, expect } from "vitest";
import { SourceService, looksLikeZip, validateRelativePath, isExcludedPath, literalSearch, pathSearch, extractSymbols, readLines } from "@noesis/sources";

describe("zip import", () => {
  it("rejects path traversal", () => {
    expect(validateRelativePath("../escape.txt")).toMatch(/traversal/);
    expect(validateRelativePath("a/../../b")).toMatch(/traversal/);
  });

  it("rejects absolute paths", () => {
    expect(validateRelativePath("/etc/passwd")).toMatch(/absolute/);
  });

  it("accepts normal relative paths", () => {
    expect(validateRelativePath("src/index.ts")).toBeNull();
    expect(validateRelativePath("docs/readme.md")).toBeNull();
  });

  it("excludes dependency directories", () => {
    expect(isExcludedPath("node_modules/foo/index.js")).toMatch(/node_modules/);
    expect(isExcludedPath("src/node_modules/x.js")).toMatch(/node_modules/);
    expect(isExcludedPath(".git/config")).toMatch(/.git/);
    expect(isExcludedPath("dist/bundle.js")).toMatch(/dist/);
  });

  it("excludes credential files", () => {
    expect(isExcludedPath(".env")).toMatch(/credential/);
    expect(isExcludedPath("config/.env.local")).toMatch(/credential/);
    expect(isExcludedPath("id_rsa")).toMatch(/credential/);
    expect(isExcludedPath("server.key")).toMatch(/credential/);
  });

  it("allows normal source files", () => {
    expect(isExcludedPath("src/app.ts")).toBeNull();
    expect(isExcludedPath("README.md")).toBeNull();
  });

  it("detects ZIP magic bytes", () => {
    expect(looksLikeZip(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))).toBe(true);
    expect(looksLikeZip(new Uint8Array([0x50, 0x4b, 0x05, 0x06]))).toBe(true);
    expect(looksLikeZip(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe(false);
  });
});

describe("search", () => {
  const files = [
    { path: "src/app.ts", content: "function hello() {\n  return 'world';\n}\nconst x = 1;" },
    { path: "src/util.ts", content: "export function helper() {\n  return hello();\n}" },
    { path: "docs/readme.md", content: "# Project\nThis is a readme." },
  ];

  it("literal search finds matches with context", () => {
    const hits = literalSearch(files, "hello");
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.path).toBe("src/app.ts");
    expect(hits[0]!.excerpt).toContain("hello");
  });

  it("literal search is case insensitive", () => {
    const hits = literalSearch(files, "HELLO");
    expect(hits.length).toBeGreaterThan(0);
  });

  it("literal search respects limit", () => {
    const hits = literalSearch(files, "function", 1);
    expect(hits.length).toBeLessThanOrEqual(1);
  });

  it("path search matches substrings", () => {
    const paths = pathSearch(files, "app");
    expect(paths).toContain("src/app.ts");
  });

  it("readLines returns exact range", () => {
    const result = readLines("line1\nline2\nline3\nline4", 2, 3);
    expect(result).toBe("line2\nline3");
  });

  it("extractSymbols finds TypeScript functions", () => {
    const { symbols } = extractSymbols([{ path: "src/app.ts", content: "function greet() {}\nexport class Foo {}\ninterface Bar {}" }]);
    const names = symbols.map((s) => s.name);
    expect(names).toContain("greet");
    expect(names).toContain("Foo");
    expect(names).toContain("Bar");
  });

  it("extractSymbols finds Python functions", () => {
    const { symbols } = extractSymbols([{ path: "src/app.py", content: "def greet():\n    pass\n\nclass Foo:\n    pass" }]);
    const names = symbols.map((s) => s.name);
    expect(names).toContain("greet");
    expect(names).toContain("Foo");
  });

  it("extractSymbols labels text-only for unknown languages", () => {
    const { coverage } = extractSymbols([{ path: "notes.txt", content: "hello" }]);
    expect(coverage[0]!.extracted).toBe(false);
    expect(coverage[0]!.language).toBe("text");
  });
});

describe("SourceService", () => {
  it("creates and ingests a text source", async () => {
    const svc = new SourceService();
    const record = svc.createSource({ chatId: null, projectId: null, title: "Test", kind: "text", origin: "upload", locator: "test.txt" });
    const snap = await svc.ingest({ sourceId: record.id, text: "hello world" });
    expect(snap.extractionStatus).toBe("indexed");
    expect(snap.files).toHaveLength(1);
    expect(snap.files[0]!.content).toBe("hello world");
  });

  it("ingests a ZIP and excludes credentials", async () => {
    const svc = new SourceService();
    const record = svc.createSource({ chatId: null, projectId: null, title: "Zip", kind: "zip", origin: "upload", locator: "archive.zip" });
    // Build a minimal ZIP with fflate.
    const { zipSync, strToU8 } = await import("fflate");
    const zipped = zipSync({ "src/app.ts": strToU8("function f() {}"), ".env": strToU8("SECRET=x") });
    const snap = await svc.ingest({ sourceId: record.id, bytes: zipped });
    const appFile = snap.files.find((f) => f.path === "src/app.ts");
    const envFile = snap.files.find((f) => f.path === ".env");
    expect(appFile).toBeDefined();
    expect(appFile!.excluded).toBe(false);
    expect(envFile).toBeDefined();
    expect(envFile!.excluded).toBe(true);
  });

  it("search finds content in ingested source", async () => {
    const svc = new SourceService();
    const record = svc.createSource({ chatId: null, projectId: null, title: "Test", kind: "text", origin: "upload", locator: "t.txt" });
    await svc.ingest({ sourceId: record.id, text: "the quick brown fox" });
    const hits = svc.search(record.id, "brown");
    expect(hits.length).toBeGreaterThan(0);
  });

  it("addEvidence and resolveCitation validate excerpt", async () => {
    const svc = new SourceService();
    const record = svc.createSource({ chatId: null, projectId: null, title: "Test", kind: "text", origin: "upload", locator: "t.txt" });
    const snap = await svc.ingest({ sourceId: record.id, text: "the quick brown fox jumps" });
    const ev = svc.addEvidence({
      sourceId: record.id,
      versionId: snap.versionId,
      branchId: "branch_1",
      locator: "t.txt:L1",
      excerpt: "quick brown fox",
      captureMethod: "direct_read",
    });
    const resolved = svc.resolveCitation(ev.id, "branch_1");
    expect(resolved.ok).toBe(true);
    expect(resolved.evidence?.excerpt).toBe("quick brown fox");
  });

  it("resolveCitation rejects wrong branch", async () => {
    const svc = new SourceService();
    const record = svc.createSource({ chatId: null, projectId: null, title: "Test", kind: "text", origin: "upload", locator: "t.txt" });
    const snap = await svc.ingest({ sourceId: record.id, text: "content" });
    const ev = svc.addEvidence({ sourceId: record.id, versionId: snap.versionId, branchId: "branch_1", locator: "t.txt", excerpt: "content", captureMethod: "direct_read" });
    const resolved = svc.resolveCitation(ev.id, "branch_2");
    expect(resolved.ok).toBe(false);
    expect(resolved.reason).toMatch(/branch/i);
  });

  it("resolveCitation rejects excerpt not in source", async () => {
    const svc = new SourceService();
    const record = svc.createSource({ chatId: null, projectId: null, title: "Test", kind: "text", origin: "upload", locator: "t.txt" });
    const snap = await svc.ingest({ sourceId: record.id, text: "actual content" });
    const ev = svc.addEvidence({ sourceId: record.id, versionId: snap.versionId, branchId: "branch_1", locator: "t.txt", excerpt: "invented text", captureMethod: "direct_read" });
    const resolved = svc.resolveCitation(ev.id, "branch_1");
    expect(resolved.ok).toBe(false);
    expect(resolved.reason).toMatch(/does not match/i);
  });
});
