import { describe, it, expect } from "vitest";
import { resolveReasoning, toEffortSelection } from "@noesis/runtime";
import type { ReasoningCapability } from "@noesis/contracts";

const enumCap: ReasoningCapability = { kind: "enum", levels: ["low", "medium", "high", "max"] };
const fixedCap: ReasoningCapability = { kind: "fixed", note: "fixed reasoning" };
const noneCap: ReasoningCapability = { kind: "none" };
const numericCap: ReasoningCapability = {
  kind: "numeric_budget",
  min: 0,
  max: 100,
  presets: [
    { effort: "low", value: 10 },
    { effort: "medium", value: 50 },
    { effort: "high", value: 90 },
  ],
};

function base(overrides: Partial<Parameters<typeof resolveReasoning>[0]> = {}) {
  return {
    capability: enumCap,
    workScope: "chat" as const,
    detail: "adaptive" as const,
    task: {},
    responseAllowance: 4096,
    ...overrides,
  };
}

describe("reasoning resolver", () => {
  it("explicit selection takes precedence over auto", () => {
    const r = resolveReasoning(base({ turnOverride: "high", chatPreference: "low", accountDefault: "medium" }));
    expect(r.requested).toBe("high");
    expect(r.effective).toBe("high");
    expect(r.autoResolved).toBe(false);
  });

  it("chat preference wins over account default when no turn override", () => {
    const r = resolveReasoning(base({ chatPreference: "medium", accountDefault: "low" }));
    expect(r.effective).toBe("medium");
  });

  it("account default used when no turn or chat preference", () => {
    const r = resolveReasoning(base({ accountDefault: "low" }));
    expect(r.effective).toBe("low");
  });

  it("auto with extraction task chooses low", () => {
    const r = resolveReasoning(base({ task: { extraction: true } }));
    expect(r.effective).toBe("low");
    expect(r.autoResolved).toBe(true);
  });

  it("auto with explanation task chooses medium", () => {
    const r = resolveReasoning(base({ task: { explanation: true } }));
    expect(r.effective).toBe("medium");
  });

  it("auto with complex task chooses high", () => {
    const r = resolveReasoning(base({ task: { complex: true } }));
    expect(r.effective).toBe("high");
  });

  it("auto with evidence in scope chooses high", () => {
    const r = resolveReasoning(base({ task: { evidenceInScope: true } }));
    expect(r.effective).toBe("high");
  });

  it("auto with explicit deep analysis chooses high", () => {
    const r = resolveReasoning(base({ task: { explicitDeep: true } }));
    expect(r.effective).toBe("high");
  });

  it("fixed model reports no effective level and explains", () => {
    const r = resolveReasoning(base({ capability: fixedCap, turnOverride: "high" }));
    expect(r.effective).toBeNull();
    expect(r.fixedModel).toBe(true);
    expect(r.incompatible).toMatch(/fixed/i);
  });

  it("none model with explicit request reports incompatibility", () => {
    const r = resolveReasoning(base({ capability: noneCap, turnOverride: "high" }));
    expect(r.effective).toBeNull();
    expect(r.incompatible).toMatch(/does not support/i);
  });

  it("none model with auto produces no wire and no incompatibility", () => {
    const r = resolveReasoning(base({ capability: noneCap }));
    expect(r.effective).toBeNull();
    expect(r.wire).toBeNull();
    expect(r.incompatible).toBeNull();
  });

  it("enum model maps effort to wire field", () => {
    const r = resolveReasoning(base({ turnOverride: "medium" }));
    expect(r.wire).toEqual({ field: "reasoning.effort", value: "medium" });
  });

  it("enum model rejects unsupported level with incompatibility", () => {
    const limited: ReasoningCapability = { kind: "enum", levels: ["low", "high"] };
    const r = resolveReasoning(base({ capability: limited, turnOverride: "medium" }));
    expect(r.effective).toBeNull();
    expect(r.incompatible).toMatch(/not supported/i);
  });

  it("numeric budget maps preset to wire value", () => {
    const r = resolveReasoning(base({ capability: numericCap, turnOverride: "high" }));
    expect(r.wire).toEqual({ field: "reasoning.effort", value: 90 });
  });

  it("numeric budget rejects missing preset", () => {
    const r = resolveReasoning(base({ capability: numericCap, turnOverride: "max" }));
    expect(r.effective).toBeNull();
    expect(r.incompatible).toMatch(/no preset/i);
  });

  it("numeric budget auto picks target preset", () => {
    const r = resolveReasoning(base({ capability: numericCap, task: { complex: true } }));
    expect(r.effective).toBe("high");
    expect(r.wire?.value).toBe(90);
  });

  it("response allowance clamps response tokens", () => {
    const r = resolveReasoning(base({ responseAllowance: 300, task: { complex: true } }));
    expect(r.responseTokens).toBe(300);
  });

  it("response tokens floor at 256", () => {
    const r = resolveReasoning(base({ responseAllowance: 10 }));
    expect(r.responseTokens).toBe(256);
  });

  it("detail brief reduces response tokens", () => {
    const r = resolveReasoning(base({ detail: "brief" }));
    expect(r.responseTokens).toBe(1024);
  });

  it("detail comprehensive increases response tokens", () => {
    const r = resolveReasoning(base({ detail: "comprehensive", responseAllowance: 32_768 }));
    expect(r.responseTokens).toBe(8192);
  });

  it("wire max output tokens scale monotonically across effort levels (audit Edit 0.1)", () => {
    const withAllowance = { responseAllowance: 65_536 };
    const low = resolveReasoning(base({ ...withAllowance, turnOverride: "low", detail: "standard" }));
    const medium = resolveReasoning(base({ ...withAllowance, turnOverride: "medium", detail: "standard" }));
    const high = resolveReasoning(base({ ...withAllowance, turnOverride: "high", detail: "standard" }));
    const max = resolveReasoning(base({ ...withAllowance, turnOverride: "max", detail: "standard" }));
    // Reasoning budgets distinct per level…
    expect(low.reasoningTokens).toBe(1024);
    expect(medium.reasoningTokens).toBe(4096);
    expect(high.reasoningTokens).toBe(10240);
    expect(max.reasoningTokens).toBe(24576);
    // …and the total wire ceiling strictly monotonic low < medium < high < max.
    expect(low.wireMaxOutputTokens).toBeLessThan(medium.wireMaxOutputTokens);
    expect(medium.wireMaxOutputTokens).toBeLessThan(high.wireMaxOutputTokens);
    expect(high.wireMaxOutputTokens).toBeLessThan(max.wireMaxOutputTokens);
    // The wire ceiling is clamped to the model allowance.
    expect(max.wireMaxOutputTokens).toBeLessThanOrEqual(65_536);
  });

  it("high effort never leaves smaller visible headroom than low (audit Edit 0.1)", () => {
    const cases = (["adaptive", "standard", "comprehensive"] as const).map((detail) => {
      const low = resolveReasoning(base({ responseAllowance: 32_768, turnOverride: "low", detail }));
      const high = resolveReasoning(base({ responseAllowance: 32_768, turnOverride: "high", detail }));
      // Visible target preserved inside the total: wireMax − reasoning ≥ low's visible target.
      return high.wireMaxOutputTokens - (high.reasoningTokens ?? 0) >= low.responseTokens;
    });
    expect(cases.every(Boolean)).toBe(true);
  });

  it("high effort expands the wire ceiling instead of cannibalizing it (audit Edit 0.1)", () => {
    // The old bug: default chat + high sent max_tokens 1024. Now the total
    // must exceed the visible target of a low-effort turn.
    const low = resolveReasoning(base({ responseAllowance: 32_768, turnOverride: "low" }));
    const high = resolveReasoning(base({ responseAllowance: 32_768, turnOverride: "high" }));
    expect(high.wireMaxOutputTokens).toBeGreaterThan(low.responseTokens);
    // Brief detail keeps its own (small) target: user-pinned brevity wins.
    const briefMax = resolveReasoning(base({ responseAllowance: 32_768, turnOverride: "max", detail: "brief" }));
    expect(briefMax.responseTokens).toBe(1024);
  });

  it("allowance clamps the total ceiling (audit Edit 0.1)", () => {
    const r = resolveReasoning(base({ responseAllowance: 8192, turnOverride: "max", detail: "comprehensive" }));
    expect(r.wireMaxOutputTokens).toBeLessThanOrEqual(8192);
  });

  it("work scope does not change effort resolution", () => {
    const chat = resolveReasoning(base({ workScope: "chat", task: { complex: true } }));
    const investigate = resolveReasoning(base({ workScope: "investigate", task: { complex: true } }));
    expect(chat.effective).toBe(investigate.effective);
  });

  it("toEffortSelection round-trips the resolution", () => {
    const r = resolveReasoning(base({ turnOverride: "high" }));
    const sel = toEffortSelection(r);
    expect(sel.requested).toBe("high");
    expect(sel.effective).toBe("high");
    expect(sel.wire).toEqual({ field: "reasoning.effort", value: "high" });
    expect(sel.capabilityKind).toBe("enum");
  });

  it("deterministic: same inputs produce same output", () => {
    const a = resolveReasoning(base({ task: { complex: true } }));
    const b = resolveReasoning(base({ task: { complex: true } }));
    expect(a).toEqual(b);
  });

  it("no keyword alone forces multi-call: auto complex is still one resolution", () => {
    const r = resolveReasoning(base({ task: { complex: true, extraction: true } }));
    // extraction wins because it is checked first
    expect(r.effective).toBe("low");
  });
});
