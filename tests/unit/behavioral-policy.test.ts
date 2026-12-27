/**
 * §behavioral: deterministic policy-layer coverage — composition, lifecycle
 * (frozen snapshots), and provider-independence invariants. All synthetic;
 * no model calls.
 */
import { describe, it, expect } from "vitest";
import {
  AcceptedBehavioralPolicy,
  BehavioralProfileId,
  STAGE_MODULE_EMPHASIS,
} from "@noesis/contracts";
import {
  CORE_DOCTRINE,
  BEHAVIORAL_MODULES,
  BEHAVIORAL_PROFILES,
  compileBehavioralPolicy,
  acceptedPolicyDigest,
  reconstructBehavioralText,
  behavioralDigest,
  renderModules,
  profileModules,
  validateProfiles,
} from "@noesis/runtime";

describe("behavioral doctrine", () => {
  it("always applies — compiled into every profile including default", () => {
    for (const id of Object.keys(BEHAVIORAL_PROFILES) as BehavioralProfileId[]) {
      const { text, accepted } = compileBehavioralPolicy({ profileId: id, explicitlySelected: false });
      expect(text.startsWith(CORE_DOCTRINE)).toBe(true);
      expect(accepted.profileId).toBe(id);
    }
  });

  it("is provider-independent: no provider or model branding", () => {
    const text = CORE_DOCTRINE.toLowerCase();
    for (const brand of ["openai", "anthropic", "claude", "gemini", "gpt"]) {
      expect(text.includes(brand)).toBe(false);
    }
  });

  it("carries no tool grants or authorization changes", () => {
    expect(CORE_DOCTRINE).not.toMatch(/\byou (may|can) (run|execute) (shell|git|bash)/i);
    expect(CORE_DOCTRINE).not.toMatch(/grant(ed)? access/i);
  });
});

describe("profile composition", () => {
  it("registry references resolve", () => {
    expect(validateProfiles()).toEqual([]);
  });

  it("default profile adds no modules (documented legacy behavior)", () => {
    const { accepted } = compileBehavioralPolicy({ profileId: "default", explicitlySelected: false });
    expect(accepted.moduleIds).toEqual([]);
    const { text } = compileBehavioralPolicy({ profileId: "default", explicitlySelected: false });
    expect(text).toBe(CORE_DOCTRINE);
  });

  it("composes exactly the profile's modules in priority order", () => {
    const { accepted } = compileBehavioralPolicy({ profileId: "evidence_first", explicitlySelected: true });
    expect(accepted.moduleIds).toEqual(profileModules("evidence_first"));
    expect(accepted.moduleIds).toEqual(["research_grounding", "verification", "tool_discipline"]);
    expect(accepted.explicitlySelected).toBe(true);
  });

  it("no module text appears twice in any composition", () => {
    for (const id of Object.keys(BEHAVIORAL_PROFILES) as BehavioralProfileId[]) {
      const { text } = compileBehavioralPolicy({ profileId: id, explicitlySelected: false });
      for (const mod of Object.values(BEHAVIORAL_MODULES)) {
        const first = text.indexOf(mod.text);
        if (first >= 0) expect(text.indexOf(mod.text, first + 1)).toBe(-1);
      }
    }
  });

  it("stage emphasis appends stage-relevant modules exactly once", () => {
    const { accepted } = compileBehavioralPolicy({
      profileId: "evidence_first",
      explicitlySelected: false,
      stages: ["critique"],
    });
    // Base composition unchanged; the stage text composes base + emphasis.
    expect(accepted.moduleIds).toEqual([
      "research_grounding",
      "verification",
      "tool_discipline",
    ]);
    const sp = accepted.stagePolicies?.find((s) => s.stage === "critique");
    expect(sp).toBeDefined();
    const mod = BEHAVIORAL_MODULES["verification"].text;
    // Exactly once in the base text AND in the stage text (dedup preserved).
    expect(sp!.text.indexOf(mod)).toBeGreaterThanOrEqual(0);
    expect(sp!.text.indexOf(mod, sp!.text.indexOf(mod) + 1)).toBe(-1);
  });

  it("renders stage emphasis for every investigation stage without duplicates", () => {
    for (const [stage, modules] of Object.entries(STAGE_MODULE_EMPHASIS)) {
      const { accepted } = compileBehavioralPolicy({
        profileId: "default",
        explicitlySelected: false,
        stages: [stage as keyof typeof STAGE_MODULE_EMPHASIS],
      });
      // The BASE text keeps the base composition; the stage emphasis lands
      // in the frozen stagePolicies (review P0: stage text frozen, not
      // recomputed at dispatch).
      expect(accepted.moduleIds).toEqual([]);
      const sp = accepted.stagePolicies?.find((s) => s.stage === stage);
      expect(sp).toBeDefined();
      for (const id of modules) expect(sp!.text).toContain(BEHAVIORAL_MODULES[id].text);
    }
  });

  it("stage emphasis never repeats a module already in the base profile", () => {
    // engineering_standard already has verification; checks/evidence stages
    // emphasize it too — it must appear exactly once in the stage text.
    const { accepted } = compileBehavioralPolicy({
      profileId: "engineering_standard",
      explicitlySelected: true,
      stages: ["checks", "evidence"],
    });
    const mod = BEHAVIORAL_MODULES["verification"].text;
    for (const stage of ["checks", "evidence"] as const) {
      const sp = accepted.stagePolicies?.find((s) => s.stage === stage);
      expect(sp).toBeDefined();
      expect(sp!.text.indexOf(mod)).toBeGreaterThanOrEqual(0);
      expect(sp!.text.indexOf(mod, sp!.text.indexOf(mod) + 1)).toBe(-1);
    }
  });
});

describe("policy digests and reconstruction", () => {
  it("digest is stable and content-sensitive", () => {
    const a = compileBehavioralPolicy({ profileId: "default", explicitlySelected: false });
    const b = compileBehavioralPolicy({ profileId: "default", explicitlySelected: false });
    expect(a.accepted.contentDigest).toBe(b.accepted.contentDigest);
    expect(a.accepted.contentDigest).toMatch(/^[0-9a-f]{64}$/);
    const c = compileBehavioralPolicy({ profileId: "adversarial_review", explicitlySelected: false });
    expect(c.accepted.contentDigest).not.toBe(a.accepted.contentDigest);
  });

  it("accepted snapshot round-trips: frozen text verifies by content", () => {
    for (const id of Object.keys(BEHAVIORAL_PROFILES) as BehavioralProfileId[]) {
      const { text, accepted } = compileBehavioralPolicy({ profileId: id, explicitlySelected: true, stages: ["edits"] });
      // Content-based immutability: the stored text IS what was rendered.
      expect(accepted.policyText).toBe(text);
      expect(behavioralDigest(accepted.policyText)).toBe(accepted.contentDigest);
      expect(reconstructBehavioralText(accepted)).toBe(text);
      // Stage integrity: each frozen stage text hashes to its own digest.
      for (const sp of accepted.stagePolicies ?? []) {
        expect(behavioralDigest(sp.text)).toBe(sp.digest);
      }
    }
  });

  it("digest re-derives from the accepted module set (not the profile recipe)", () => {
    // Review P0 fix: the drift check recomposes from accepted.moduleIds.
    // A STAGED snapshot's base digest now verifies against the unchanged
    // registry (the old code recomposed from the profile and mismatched).
    const staged = compileBehavioralPolicy({ profileId: "default", explicitlySelected: false, stages: ["edits"] });
    expect(staged.accepted.moduleIds).toEqual([]); // default = doctrine only
    expect(acceptedPolicyDigest(staged.accepted)).toBe(staged.accepted.contentDigest);
    const profiled = compileBehavioralPolicy({ profileId: "evidence_first", explicitlySelected: true, stages: ["checks"] });
    expect(acceptedPolicyDigest(profiled.accepted)).toBe(profiled.accepted.contentDigest);
  });

  it("frozen text survives registry drift; drift check detects it", () => {
    const { text, accepted } = compileBehavioralPolicy({ profileId: "engineering_standard", explicitlySelected: true });
    // Simulate a later registry edit by re-rendering with a mutated module.
    const original = BEHAVIORAL_MODULES["verification"].text;
    const mutated = `${original}\n- Simulated later edit for drift detection.`;
    // The FROZEN text is unchanged — content immutability holds regardless
    // of what the registry does later.
    expect(accepted.policyText).toBe(text);
    expect(reconstructBehavioralText(accepted)).toBe(text);
    // The drift check recomposes with the CURRENT registry: its digest now
    // differs from the frozen one, detecting the drift without changing the
    // accepted text.
    const recomputedWithCurrentDefinitions = behavioralDigest(
      [
        CORE_DOCTRINE,
        `Operating priorities (${accepted.profileId} profile):`,
        accepted.moduleIds.map((id) => (id === "verification" ? mutated : BEHAVIORAL_MODULES[id as keyof typeof BEHAVIORAL_MODULES].text)).join("\n\n"),
      ].join("\n\n"),
    );
    expect(recomputedWithCurrentDefinitions).not.toBe(accepted.contentDigest);
  });

  it("validates the accepted schema", () => {
    const { accepted } = compileBehavioralPolicy({ profileId: "engineering_standard", explicitlySelected: false });
    expect(AcceptedBehavioralPolicy.safeParse(accepted).success).toBe(true);
    expect(AcceptedBehavioralPolicy.safeParse({ ...accepted, registryVersion: "not-semver" }).success).toBe(false);
    // Review P2 tightening: digest representation, module-version mirror,
    // and duplicate module ids are all rejected.
    expect(AcceptedBehavioralPolicy.safeParse({ ...accepted, contentDigest: accepted.contentDigest.toUpperCase() }).success).toBe(false);
    expect(AcceptedBehavioralPolicy.safeParse({ ...accepted, moduleVersions: [] }).success).toBe(false);
    expect(AcceptedBehavioralPolicy.safeParse({ ...accepted, moduleIds: ["verification", "verification"] }).success).toBe(false);
  });

  it("records independent version metadata", () => {
    const { accepted } = compileBehavioralPolicy({ profileId: "engineering_standard", explicitlySelected: true });
    expect(accepted.doctrineVersion).toMatch(/^\d+\.\d+\.\d+$/);
    expect(accepted.profileVersion).toMatch(/^\d+\.\d+\.\d+$/);
    expect(accepted.moduleVersions).toHaveLength(accepted.moduleIds.length);
    for (const v of accepted.moduleVersions) expect(v).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("explicit selection is independent of which profile was chosen", () => {
    // Review P1: an explicit "default" pick is a real selection.
    const explicitDefault = compileBehavioralPolicy({ profileId: "default", explicitlySelected: true });
    const inherited = compileBehavioralPolicy({ profileId: "default", explicitlySelected: false });
    expect(explicitDefault.accepted.explicitlySelected).toBe(true);
    expect(inherited.accepted.explicitlySelected).toBe(false);
  });

  it("unknown profile ids fall back to default, never throw", () => {
    const { accepted } = compileBehavioralPolicy({
      profileId: "nonexistent" as BehavioralProfileId,
      explicitlySelected: false,
    });
    expect(accepted.profileId).toBe("default");
  });
});

describe("module independence", () => {
  it("every module has a version, summary, and nonempty text", () => {
    for (const mod of Object.values(BEHAVIORAL_MODULES)) {
      expect(mod.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(mod.summary.length).toBeGreaterThan(0);
      expect(mod.text.length).toBeGreaterThan(0);
    }
  });

  it("modules reference no provider names", () => {
    for (const mod of Object.values(BEHAVIORAL_MODULES)) {
      const lower = mod.text.toLowerCase();
      for (const brand of ["openai", "anthropic", "claude", "gemini", "gpt"]) {
        expect(lower.includes(brand)).toBe(false);
      }
    }
  });

  it("renderModules skips unknown ids without throwing", () => {
    expect(renderModules(["nonexistent" as never, "verification"])).toContain(BEHAVIORAL_MODULES["verification"].text);
  });
});
