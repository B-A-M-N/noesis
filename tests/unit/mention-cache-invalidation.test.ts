/**
 * P1-4 (release review): `invalidateCatalog` had zero callers — Settings
 * mutations invalidated the shared mention cache but never told a mounted
 * composer's catalog store, so the picker could keep showing the
 * pre-mutation approved set until the next open.
 *
 * `api.js` is mocked: this test is about the invalidation contract, not HTTP.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../../apps/web/src/api.js", () => ({
  api: { listMcpMentions: vi.fn(async () => ({ mentions: [], catalogVersion: "v" })) },
}));

import { invalidateMentionCache, subscribeMentionCatalogInvalidation, fetchMentions } from "../../apps/web/src/shared/mcpMentionCache.js";

describe("mention catalog invalidation wiring", () => {
  beforeEach(() => {
    // Reset the cache between cases so TTL state cannot leak.
    invalidateMentionCache();
  });

  it("notifies every subscriber when the cache is invalidated", () => {
    const a = vi.fn();
    const b = vi.fn();
    const offA = subscribeMentionCatalogInvalidation(a);
    const offB = subscribeMentionCatalogInvalidation(b);

    invalidateMentionCache();

    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);

    offA();
    offB();
  });

  it("an unsubscribed listener is not called again", () => {
    const listener = vi.fn();
    const off = subscribeMentionCatalogInvalidation(listener);
    off();
    invalidateMentionCache();
    expect(listener).not.toHaveBeenCalled();
  });

  it("a throwing listener does not break the mutation", () => {
    const bad = vi.fn(() => {
      throw new Error("listener boom");
    });
    const good = vi.fn();
    const offBad = subscribeMentionCatalogInvalidation(bad);
    const offGood = subscribeMentionCatalogInvalidation(good);

    expect(() => invalidateMentionCache()).not.toThrow();
    expect(good).toHaveBeenCalledTimes(1);

    offBad();
    offGood();
  });

  it("invalidation drops the cached catalog so the next fetch hits the server", async () => {
    await fetchMentions();
    invalidateMentionCache();
    await fetchMentions();
    // Two fetches: the invalidated cache could not satisfy the second call.
    const { api } = await import("../../apps/web/src/api.js");
    expect(vi.mocked(api.listMcpMentions)).toHaveBeenCalledTimes(2);
  });
});
