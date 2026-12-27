import { describe, expect, it } from "vitest";
import { executeSourceToolCall, type SourceToolContext } from "../../apps/server/src/runs/source-tools.js";
import type { MaterialFile } from "../../apps/server/src/runs/evidence-store.js";

const file: MaterialFile = { sourceId: "s1", versionId: "v1", path: "src/a.ts", content: "export const a = 1;\n" };

function ctx(): SourceToolContext {
	return {
		sourceRefs: [{ sourceId: "s1", versionId: "v1" }],
		files: [file],
		versionTimestamps: [{ sourceId: "s1", versionId: "v1", observedAt: new Date().toISOString() }],
	} as unknown as SourceToolContext;
}

describe("SOURCE_SEARCH regex-mode safety", () => {
	it("rejects the audited catastrophic pattern immediately (ReDoS bypass ^a*a*…*b$)", () => {
		const res = executeSourceToolCall(ctx(), "noesis_source_search", "call-1", { query: "^a*a*a*a*a*a*a*a*a*a*b$", mode: "regex" });
		expect(res.ok).toBe(false);
		expect(res.content).toContain("Regex search is unavailable");
	}, 2_000);

	it("rejects nested quantifiers and backreference patterns identically", () => {
		for (const query of ["(a+)+$", "(a|aa)+b", "back\\1ref"]) {
			const res = executeSourceToolCall(ctx(), "noesis_source_search", "call-2", { query, mode: "regex" });
			expect(res.ok).toBe(false);
			expect(res.content).toContain("Regex search is unavailable");
		}
	}, 2_000);

	it("literal mode still works and is the directed alternative", () => {
		const res = executeSourceToolCall(ctx(), "noesis_source_search", "call-3", { query: "const a", mode: "literal" });
		expect(res.ok).toBe(true);
		expect(res.content).toContain("src/a.ts");
	});

	it("SOURCE_READ rejects an oversized FIRST line with an actionable error and no cursor advance", () => {
		const big = { sourceId: "s1", versionId: "v1", path: "src/big.ts", content: "x".repeat(25_000) + "\nsecond line\n" };
		const c = { sourceRefs: [{ sourceId: "s1", versionId: "v1" }], files: [big], versionTimestamps: [{ sourceId: "s1", versionId: "v1", observedAt: new Date().toISOString() }] } as unknown as SourceToolContext;
		const res = executeSourceToolCall(c, "noesis_source_read", "call-4", { path: "src/big.ts", offset: 1, limit: 10 });
		expect(res.ok).toBe(false);
		expect(res.content).toContain("is 25000 characters, exceeding the 24000-character read cap");
		expect(res.content).toContain("not truncated");
	});

	it("SOURCE_READ still rejects an oversized LATER line and keeps earlier lines readable", () => {
		const big = { sourceId: "s1", versionId: "v1", path: "src/big.ts", content: "first\n" + "y".repeat(25_000) + "\nthird\n" };
		const c = { sourceRefs: [{ sourceId: "s1", versionId: "v1" }], files: [big], versionTimestamps: [{ sourceId: "s1", versionId: "v1", observedAt: new Date().toISOString() }] } as unknown as SourceToolContext;
		const ok1 = executeSourceToolCall(c, "noesis_source_read", "call-5", { path: "src/big.ts", offset: 1, limit: 10 });
		expect(ok1.ok).toBe(true);
		expect(ok1.content).toContain("first");
		// Reading from the oversized line itself must fail with the actionable error.
		const res = executeSourceToolCall(c, "noesis_source_read", "call-6", { path: "src/big.ts", offset: 2, limit: 10 });
		expect(res.ok).toBe(false);
		expect(res.content).toContain("exceeding the 24000-character read cap");
	});
});
