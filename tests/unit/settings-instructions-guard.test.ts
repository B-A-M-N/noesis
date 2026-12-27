import { describe, expect, it } from "vitest";
import { sectionFromLegacyTab } from "../../apps/web/src/features/settings/types.js";

/**
 * Stale-response discipline for the project-instructions editor (P1 race
 * fix). The component guards with a monotonically increasing request
 * sequence: only the response of the LATEST request may populate the
 * editor. This suite models that contract against the exact failure the
 * fix closed:
 *
 *   select A (req 1) → select B (req 2) → B resolves → A resolves late
 *   → editor must still hold B's text (not A's).
 */

type ProjectFetch = () => Promise<string>;

/** Minimal simulation of the component's load path: captures the guard
 * behavior (sequence counter + cancellation check) as a pure function. */
function createLoader() {
  let seq = 0;
  return {
    async load(fetcher: ProjectFetch): Promise<string | undefined> {
      const ticket = ++seq;
      const text = await fetcher();
      // Stale-response guard: a late response for a superseded request is
      // discarded, never applied.
      if (ticket !== seq) return undefined;
      return text;
    },
    get current() {
      return seq;
    },
  };
}

describe("project-instructions stale-response guard", () => {
  it("discards an out-of-order response for a superseded project request", async () => {
    const loader = createLoader();
    let resolveA!: (v: string) => void;
    let resolveB!: (v: string) => void;
    const gateA = new Promise<string>((r) => { resolveA = r; });
    const gateB = new Promise<string>((r) => { resolveB = r; });

    const pendingA = loader.load(() => gateA); // select Project A (ticket 1)
    const pendingB = loader.load(() => gateB); // select Project B (ticket 2)

    resolveB("B instructions"); // B returns first
    expect(await pendingB).toBe("B instructions");

    resolveA("A instructions"); // A returns late
    // A's response must NOT populate the editor: the current sequence is 2,
    // ticket 1 is stale.
    expect(await pendingA).toBeUndefined();

    // The loader's current sequence still points at B.
    expect(loader.current).toBe(2);
  });

  it("keeps a response that is still the latest", async () => {
    const loader = createLoader();
    const result = await loader.load(() => Promise.resolve("only request"));
    expect(result).toBe("only request");
  });

  it("supersedes a completed request with a newer one", async () => {
    const loader = createLoader();
    let resolveSlow!: (v: string) => void;
    const gateSlow = new Promise<string>((r) => { resolveSlow = r; });

    const pendingSlow = loader.load(() => gateSlow);
    const pendingFast = loader.load(() => Promise.resolve("fast text"));

    expect(await pendingFast).toBe("fast text");
    resolveSlow("slow text");
    expect(await pendingSlow).toBeUndefined();
  });
});

describe("legacy settings-tab conversion (boundary contract)", () => {
  it("maps the old Memory tab onto Instructions & memory", () => {
    expect(sectionFromLegacyTab("memory")).toBe("instructions");
  });

  it("passes modern sections through and defaults null to overview", () => {
    expect(sectionFromLegacyTab("instructions")).toBe("instructions");
    expect(sectionFromLegacyTab("mcp")).toBe("mcp");
    expect(sectionFromLegacyTab(null)).toBe("overview");
  });
});
