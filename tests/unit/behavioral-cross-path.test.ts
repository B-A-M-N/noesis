/**
 * §behavioral: cross-path snapshot preservation — continue, regenerate, and
 * compare must carry the original/comparison policy snapshot exactly as the
 * review's test table requires. Locks the decode patterns at the unit level
 * (the HTTP lifecycle is covered by tests/integration/behavioral-profiles).
 */
import { describe, it, expect } from "vitest";
import { AcceptedBehavioralPolicy } from "@noesis/contracts";
import { compileBehavioralPolicy, behavioralDigest } from "@noesis/runtime";

describe("cross-path behavioral snapshot preservation", () => {
  it("continue: the original turn's snapshot decodes verbatim (safeParse pattern)", () => {
    const original = compileBehavioralPolicy({ profileId: "adversarial_review", explicitlySelected: true }).accepted;
    const originalFrozen = JSON.parse(JSON.stringify({ behavioralPolicy: original })) as Record<string, unknown>;
    const parsed = AcceptedBehavioralPolicy.nullable().safeParse(originalFrozen["behavioralPolicy"] ?? null);
    expect(parsed.success).toBe(true);
    // The continuation receives the EXACT frozen object — text and digest intact.
    expect(parsed.data).toEqual(original);
    expect(parsed.data!.policyText).toBe(original.policyText);
    expect(parsed.data!.contentDigest).toBe(behavioralDigest(original.policyText));
  });

  it("continue: a legacy row decodes null and stays null (legacy execution)", () => {
    for (const originalFrozen of [{}, { behavioralPolicy: null }, { behavioralPolicy: "garbage" }]) {
      const parsed = AcceptedBehavioralPolicy.nullable().safeParse(
        (originalFrozen as Record<string, unknown>)["behavioralPolicy"] ?? null,
      );
      // Corrupt snapshots do NOT partially decode: fail closed to null.
      expect(parsed.success ? parsed.data : null).toBeNull();
    }
  });

  it("regenerate: keeps the original snapshot through the same decode pattern", () => {
    const original = compileBehavioralPolicy({ profileId: "engineering_standard", explicitlySelected: false }).accepted;
    const originalFrozen = JSON.parse(JSON.stringify({ behavioralPolicy: original })) as Record<string, unknown>;
    // regenerate.ts:187 — identical decode shape as continue.ts.
    const parsed = AcceptedBehavioralPolicy.nullable().safeParse(originalFrozen["behavioralPolicy"] ?? null);
    const behavioralPolicy = parsed.success ? parsed.data : null;
    expect(behavioralPolicy).toEqual(original);
  });

  // Review P2 (acceptance audit): the synthetic both-sides tests were
  // replaced by a REAL /compare lifecycle assertion in
  // tests/integration/default-reasoning.test.ts ("compare: BOTH sides
  // persist the SAME frozen behavioral snapshot") — it drives the actual
  // endpoint and compares the persisted snapshots of both runs.
  it("legacy null snapshot: no policy text is derived (legacy execution preserved)", () => {
    // Review test table, Legacy: the execution path guards on
    // `frozen.behavioralPolicy` — a null/absent snapshot produces NO policy
    // block (assemble-turn.ts:287-289). An accepted "default" profile DOES
    // produce the doctrine text. The two are not the same thing.
    const legacyFrozen: Record<string, unknown> = {};
    const legacyText = legacyFrozen["behavioralPolicy"]
      ? compileBehavioralPolicy({ profileId: "default", explicitlySelected: false }).text
      : null;
    expect(legacyText).toBeNull();

    const acceptedDefault = compileBehavioralPolicy({ profileId: "default", explicitlySelected: false }).accepted;
    expect(acceptedDefault.policyText).toContain("Epistemic integrity");
  });

  it("legacy snapshot WITHOUT policyText (pre-freeze shape) fails the new schema", () => {
    // Rows accepted between the first behavioral commit and this one carry
    // recipe-only snapshots. The tightened contract rejects them (no frozen
    // text = no immutability guarantee) — the executor's `frozen.behavioralPolicy`
    // guard then treats them like legacy rows: no policy block, old behavior.
    const recipeOnly = {
      profileId: "evidence_first",
      explicitlySelected: true,
      registryVersion: "1.0.0",
      moduleIds: ["research_grounding", "verification", "tool_discipline"],
      contentDigest: "a".repeat(64),
    };
    expect(AcceptedBehavioralPolicy.safeParse(recipeOnly).success).toBe(false);
  });
});
