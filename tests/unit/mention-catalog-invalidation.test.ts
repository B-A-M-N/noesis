/**
 * P1-4 (release review): a Settings mutation must invalidate a mounted
 * composer's catalog store, and an in-flight response from before the
 * mutation must never publish afterwards.
 *
 * The store is deliberately DOM-free so this is testable without React.
 */
import { describe, expect, it } from "vitest";
import { MentionCatalogStore } from "../../apps/web/src/features/composer/mention-catalog.js";

describe("MentionCatalogStore invalidation", () => {
  it("an invalidated handle can never publish", () => {
    const store = new MentionCatalogStore();
    const handle = store.begin();
    store.invalidate();
    const published = store.commit(handle, {
      mentions: [{ serverId: "s1", alias: "a", name: "A", approvedCount: 2 }],
      catalogVersion: "v1",
    });
    expect(published).toBe(false);
    expect(store.getSnapshot().mentions).toEqual([]);
  });

  it("a newer request wins over an older one", () => {
    const store = new MentionCatalogStore();
    const older = store.begin();
    const newer = store.begin();
    expect(store.commit(older, { mentions: [{ serverId: "old", alias: "o", name: "Old", approvedCount: 1 }], catalogVersion: "v-old" })).toBe(false);
    expect(store.commit(newer, { mentions: [{ serverId: "new", alias: "n", name: "New", approvedCount: 3 }], catalogVersion: "v-new" })).toBe(true);
    expect(store.getSnapshot().mentions.map((m) => m.serverId)).toEqual(["new"]);
  });

  it("a superseded failure cannot mark ready or clear a newer catalog", () => {
    const store = new MentionCatalogStore();
    const older = store.begin();
    const newer = store.begin();
    expect(store.fail(older)).toBe(false);
    expect(store.commit(newer, { mentions: [], catalogVersion: "v" })).toBe(true);
    expect(store.isReady()).toBe(true);
  });

  it("invalidate clears the version so a stale freshness token cannot suppress a refetch", () => {
    const store = new MentionCatalogStore();
    const h = store.begin();
    store.commit(h, { mentions: [], catalogVersion: "v-abc" });
    expect(store.getSnapshot().catalogVersion).toBe("v-abc");
    store.invalidate();
    expect(store.getSnapshot().catalogVersion).toBe("");
  });
});
