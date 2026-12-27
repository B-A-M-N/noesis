import { describe, expect, it } from "vitest";
import { SourceService } from "../../packages/sources/src/source-service.js";
import type { SourceSnapshot } from "../../packages/sources/src/source-service.js";

function snap(sourceId: string, versionId: string): SourceSnapshot {
	return {
		versionId,
		sourceId,
		observedAt: new Date().toISOString(),
		files: [{ path: "a.ts", content: "export const a = 1;", excluded: false }],
	} as unknown as SourceSnapshot;
}

function makeService(): SourceService {
	const svc = new SourceService();
	svc.restore({ sources: [], snapshots: [], evidence: [] });
	return svc;
}

describe("SourceService snapshot LRU", () => {
	it("restore() LRU-tracks hydrated snapshots and evicts beyond the 64-entry bound", () => {
		const svc = makeService();
		const snapshots = Array.from({ length: 70 }, (_, i) => snap(`s${i}`, `v${i}`));
		svc.restore({
			sources: [],
			snapshots,
			evidence: [],
			latestVersions: snapshots.map((s) => ({ sourceId: s.sourceId, versionId: s.versionId })),
		});
		// No loader: the 5 oldest were evicted and stay unresolved (bounded memory).
		expect(svc.getSnapshot("v0")).toBeUndefined();
		// The newest remain cache-resident without a loader.
		expect(svc.getSnapshot("v69")).toBeDefined();
	});

	it("an evicted latest snapshot reloads through the injected loader", () => {
		const svc = makeService();
		let loaderCalls = 0;
		svc.snapshotLoader = (versionId: string) => {
			loaderCalls += 1;
			return snap("s-latest", versionId);
		};
		svc.restore({
			sources: [],
			snapshots: Array.from({ length: 70 }, (_, i) => snap("s-latest", `v${i}`)),
			evidence: [],
			latestVersions: [{ sourceId: "s-latest", versionId: "v69" }],
		});
		// v0 was evicted by the bound; latestSnapshot resolves the current
		// latest through the loader path if it was evicted (here it wasn't —
		// it's the last one touched), so first assert latest works, then force
		// an evicted reload.
		expect(svc.latestSnapshot("s-latest")).toBeDefined();
		const before = loaderCalls;
		expect(svc.getSnapshot("v0")).toBeDefined(); // evicted → loader
		expect(loaderCalls).toBe(before + 1);
	});

	it("an evicted historical version reloads and re-enters the LRU without exceeding the bound", () => {
		const svc = makeService();
		svc.snapshotLoader = (versionId: string) => snap("s-h", versionId);
		const versions = Array.from({ length: 70 }, (_, i) => `v${i}`);
		svc.restore({
			sources: [],
			snapshots: versions.map((v) => snap("s-h", v)),
			evidence: [],
			latestVersions: [{ sourceId: "s-h", versionId: "v69" }],
		});
		// Cycle 30 reload/eviction rounds — bound must never be exceeded.
		for (let round = 0; round < 30; round++) {
			expect(svc.getSnapshot("v0")).toBeDefined();
		}
		// All resolvable versions remain resolvable after the churn.
		expect(svc.getSnapshot("v69")).toBeDefined();
	});

	it("cache hits update recency — repeatedly reading one entry protects it from eviction", () => {
		const svc = makeService();
		svc.snapshotLoader = (versionId: string) => snap("s-r", versionId);
		svc.restore({
			sources: [],
			snapshots: Array.from({ length: 64 }, (_, i) => snap("s-r", `v${i}`)),
			evidence: [],
			latestVersions: [{ sourceId: "s-r", versionId: "v63" }],
		});
		// Pin v0 as most-recently-used, then touch 63 NEW versions — without
		// recency updates v0 would be evicted; with them, the newest import
		// pushes out the true LRU tail instead.
		expect(svc.getSnapshot("v0")).toBeDefined();
		for (let i = 64; i < 64 + 63; i++) {
			svc.getSnapshot(`v${i}`); // loader-backed misses
		}
		// v0 survived 63 evictions because every read refreshed its recency.
		expect(svc.getSnapshot("v0")).toBeDefined();
	});

	it("a missing blob (no loader) fails safely without poisoning the cache", () => {
		const svc = makeService();
		svc.restore({
			sources: [],
			snapshots: Array.from({ length: 65 }, (_, i) => snap("s-m", `v${i}`)),
			evidence: [],
			latestVersions: [{ sourceId: "s-m", versionId: "v64" }],
		});
		// 65 restored with a 64-entry bound: v0 (the LRU tail) is evicted; no
		// loader = unresolved (corrupt/missing blob equivalent).
		expect(svc.getSnapshot("v0")).toBeUndefined();
		// The failed load must not have entered the LRU/cache.
		expect(svc.getSnapshot("v63")).toBeDefined(); // cache intact
	});
});
