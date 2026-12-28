import { describe, expect, it } from "vitest";
import { MentionCatalogStore, type MentionCatalogSnapshot } from "../../apps/web/src/features/composer/mention-catalog.js";

/**
 * Mention-catalog ordering (release review P1: stale async responses).
 *
 * The composer can have several catalog fetches in flight (picker open, each
 * query change, a settings mutation). These are the exact cases the previous
 * hook got wrong: every completion published, so a slow response could
 * overwrite a newer catalog and a failed request could clear a good one.
 */

const entry = (serverId: string, approvedCount: number) => ({
  serverId,
  alias: serverId,
  name: serverId,
  approvedCount,
});

const snapshot = (serverId: string, approvedCount: number, version: string): MentionCatalogSnapshot => ({
  mentions: [entry(serverId, approvedCount)],
  catalogVersion: version,
});

describe("MentionCatalogStore", () => {
  it("publishes the newest response", () => {
    const store = new MentionCatalogStore();
    const h = store.begin();
    expect(store.commit(h, snapshot("a", 1, "v1"))).toBe(true);
    expect(store.getSnapshot().mentions.map((m) => m.serverId)).toEqual(["a"]);
    expect(store.isReady()).toBe(true);
  });

  it("rejects a superseded response (slow fetch must not overwrite newer data)", () => {
    const store = new MentionCatalogStore();
    const slow = store.begin();
    const fast = store.begin();
    // Newest lands first.
    expect(store.commit(fast, snapshot("new", 2, "v2"))).toBe(true);
    // The older response arrives afterwards.
    expect(store.commit(slow, snapshot("old", 1, "v1"))).toBe(false);
    expect(store.getSnapshot().mentions.map((m) => m.serverId)).toEqual(["new"]);
    expect(store.getSnapshot().catalogVersion).toBe("v2");
  });

  it("a failed superseded request does not clear a newer catalog", () => {
    const store = new MentionCatalogStore();
    const failing = store.begin();
    const good = store.begin();
    store.commit(good, snapshot("keep", 3, "v2"));
    expect(store.fail(failing)).toBe(false);
    expect(store.getSnapshot().mentions.map((m) => m.serverId)).toEqual(["keep"]);
  });

  it("a failed current request marks readiness without inventing data", () => {
    const store = new MentionCatalogStore();
    const h = store.begin();
    expect(store.fail(h)).toBe(true);
    expect(store.isReady()).toBe(true);
    expect(store.getSnapshot().mentions).toEqual([]);
  });

  it("invalidate discards in-flight work (settings mutation, unmount)", () => {
    const store = new MentionCatalogStore();
    const inflight = store.begin();
    store.invalidate();
    expect(store.commit(inflight, snapshot("stale", 5, "v1"))).toBe(false);
    expect(store.getSnapshot().mentions).toEqual([]);
    expect(store.getSnapshot().catalogVersion).toBe("");
  });

  it("invalidate keeps previously committed data but clears the version", () => {
    const store = new MentionCatalogStore();
    const h = store.begin();
    store.commit(h, snapshot("known", 2, "v1"));
    store.invalidate();
    expect(store.getSnapshot().mentions.map((m) => m.serverId)).toEqual(["known"]);
    expect(store.getSnapshot().catalogVersion).toBe("");
  });

  it("commit copies the payload so later caller mutation cannot leak in", () => {
    const store = new MentionCatalogStore();
    const h = store.begin();
    const snap = snapshot("a", 1, "v1");
    store.commit(h, snap);
    snap.mentions[0]!.approvedCount = 99;
    expect(store.getSnapshot().mentions[0]!.approvedCount).toBe(1);
  });

  it("copies selectedToolNames so the picker and settings cannot share an array", () => {
    const store = new MentionCatalogStore();
    const h = store.begin();
    const tools = ["grant_probe"];
    store.commit(h, { mentions: [{ ...entry("a", 1), selectedToolNames: tools }], catalogVersion: "v1" });
    tools.push("other");
    expect(store.getSnapshot().mentions[0]!.selectedToolNames).toEqual(["grant_probe"]);
  });

  it("treats an explicit empty tool list as distinct from omitted restrictions", () => {
    const store = new MentionCatalogStore();
    const h = store.begin();
    store.commit(h, {
      mentions: [
        { ...entry("empty", 1), selectedToolNames: [] },
        { ...entry("omitted", 1) },
      ],
      catalogVersion: "v1",
    });
    const [a, b] = store.getSnapshot().mentions;
    expect(a!.selectedToolNames).toEqual([]);
    expect(b!.selectedToolNames).toBeUndefined();
  });
});
