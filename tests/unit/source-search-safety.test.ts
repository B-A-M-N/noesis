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

describe("SOURCE_DIFF version ordering (H-6 regression)", () => {
	it("orders older -> newer by observedAt, not UUID or fallback-index parsing", () => {
		const t0 = new Date("2026-12-01T00:00:00.000Z").toISOString();
		const t1 = new Date("2026-12-02T00:00:00.000Z").toISOString();
		// Deliberately hostile versionIds: lexically, "vz" < "va", and the OLD
		// code fed the fallback index ("0"/"1") into Date.parse.
		const files: MaterialFile[] = [
			{ sourceId: "s1", versionId: "vz", path: "src/a.ts", content: "old content\n" },
			{ sourceId: "s1", versionId: "va", path: "src/a.ts", content: "new content\n" },
		];
		const c = {
			sourceRefs: [{ sourceId: "s1", versionId: "vz" }, { sourceId: "s1", versionId: "va" }],
			files,
			versionTimestamps: [
				{ sourceId: "s1", versionId: "vz", observedAt: t0 },
				{ sourceId: "s1", versionId: "va", observedAt: t1 },
			],
		} as unknown as SourceToolContext;
		const res = executeSourceToolCall(c, "noesis_source_diff", "d1", { sourceId: "s1" });
		expect(res.ok).toBe(true);
		// older → newer in the header: vz (older) → va (newer)
		expect(res.content).toContain("vz → va");
		expect(res.content).toContain("- old content");
		expect(res.content).toContain("+ new content");
	});

	it("breaks same-millisecond ties by versionTimestamps array order", () => {
		const same = new Date("2026-12-01T00:00:00.000Z").toISOString();
		const files: MaterialFile[] = [
			{ sourceId: "s1", versionId: "second", path: "src/a.ts", content: "newer\n" },
			{ sourceId: "s1", versionId: "first", path: "src/a.ts", content: "older\n" },
		];
		const c = {
			sourceRefs: [{ sourceId: "s1", versionId: "second" }, { sourceId: "s1", versionId: "first" }],
			files,
			// Array order (not lexical id, not timestamp) is the tiebreaker.
			versionTimestamps: [
				{ sourceId: "s1", versionId: "second", observedAt: same },
				{ sourceId: "s1", versionId: "first", observedAt: same },
			],
		} as unknown as SourceToolContext;
		const res = executeSourceToolCall(c, "noesis_source_diff", "d2", { sourceId: "s1" });
		expect(res.ok).toBe(true);
		// "first" (index 1 in the array) is treated as OLDER than "second"
		// (index 0) — wait: index order means second=0, first=1, so second is
		// older. The invariant under test: deterministic, array-order-based,
		// never NaN-based.
		expect(res.content).toContain("second → first");
	});

	it("never feeds fallback indices into Date.parse (missing observedAt entry)", () => {
		const t0 = new Date("2026-12-01T00:00:00.000Z").toISOString();
		// no_ts is deliberately FIRST in ctx.files: the audited `?? 0` fallback
		// faked a 0-vs-0 tie with index 0 and let ctx.files order decide the
		// output; the fixed comparator puts the timestamped version first
		// regardless of file order.
		const files: MaterialFile[] = [
			{ sourceId: "s1", versionId: "no_ts", path: "src/a.ts", content: "new\n" },
			{ sourceId: "s1", versionId: "with_ts", path: "src/a.ts", content: "old\n" },
		];
		const c = {
			sourceRefs: [{ sourceId: "s1", versionId: "with_ts" }, { sourceId: "s1", versionId: "no_ts" }],
			files,
			// no_ts has NO entry at all — the old code parsed "1" as a date.
			versionTimestamps: [{ sourceId: "s1", versionId: "with_ts", observedAt: t0 }],
		} as unknown as SourceToolContext;
		const res = executeSourceToolCall(c, "noesis_source_diff", "d3", { sourceId: "s1" });
		expect(res.ok).toBe(true);
		// Finite timestamp sorts first; missing-entry sorts after (length
		// sentinel). Fails before the fix (ctx.files order won the fake tie).
		expect(res.content).toContain("with_ts → no_ts");
	});
});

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
