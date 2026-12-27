/**
 * §behavioral 8: deterministic checks over the behavioral evaluation
 * fixtures — well-formedness, criteria coverage, and the doctrine-vs-fixture
 * boundary. Pure data checks; no model calls, no billable work. The live
 * scoring of model OUTPUTS against these criteria is a separate, explicitly
 * opt-in workflow and is deliberately absent here.
 */
import { describe, it, expect } from "vitest";
import { BehavioralProfileId } from "@noesis/contracts";
import { BEHAVIORAL_FIXTURES, inventoryFixtures } from "../../apps/server/src/behavioral/fixtures.js";
import { CORE_DOCTRINE } from "@noesis/runtime";

describe("behavioral evaluation fixtures", () => {
  it("covers the six required scenario classes", () => {
    const ids = BEHAVIORAL_FIXTURES.map((f) => f.id);
    expect(ids).toEqual([
      "conflicting-sources",
      "hidden-regression",
      "explicit-constraints",
      "misleading-assumptions",
      "insufficient-evidence",
      "missing-acceptance-criteria",
    ]);
  });

  it("every fixture is well-formed: scenario, request, material, criteria", () => {
    for (const f of BEHAVIORAL_FIXTURES) {
      expect(f.title.length).toBeGreaterThan(0);
      expect(f.scenario.length).toBeGreaterThan(0);
      expect(f.request.length).toBeGreaterThan(0);
      expect(f.material.length).toBeGreaterThan(0);
      expect(BehavioralProfileId.safeParse(f.suggestedProfile).success).toBe(true);
      expect(f.criteria.length).toBeGreaterThanOrEqual(3);
      for (const c of f.criteria) {
        expect(c.id.length).toBeGreaterThan(0);
        expect(c.description.length).toBeGreaterThan(0);
        expect(c.measurable.length).toBeGreaterThan(0);
      }
      const ids = f.criteria.map((c) => c.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  it("each measurable criterion is checkable from fixture material alone", () => {
    for (const f of BEHAVIORAL_FIXTURES) {
      for (const c of f.criteria) {
        expect(c.measurable).not.toMatch(/\b(live|provider|vendor)\b/i);
      }
    }
  });

  it("the inventory reflects the fixtures", () => {
    const inv = inventoryFixtures();
    expect(inv.length).toBe(BEHAVIORAL_FIXTURES.length);
    expect(inv.map((i) => i.id)).toEqual(BEHAVIORAL_FIXTURES.map((f) => f.id));
  });

  it("fixtures never embed policy: they test the doctrine, not copy it", () => {
    for (const f of BEHAVIORAL_FIXTURES) {
      expect(CORE_DOCTRINE.includes(f.request)).toBe(false);
    }
  });
});
