import { describe, it, expect } from "vitest";
import { validateStructured, TEMPLATES, PROMPT_VERSION } from "@noesis/runtime";
import { FrameOutput, EvidenceExtractionOutput, CritiqueOutput, SynthesisOutput, EditGenerationOutput } from "@noesis/runtime";

describe("prompt templates", () => {
  it("all stages have a version and schema", () => {
    for (const template of Object.values(TEMPLATES)) {
      expect(template.version).toBe(PROMPT_VERSION);
      expect(template.schema).toBeDefined();
      expect(template.system.length).toBeGreaterThan(0);
      expect(typeof template.user).toBe("function");
    }
  });

  it("frame template produces valid user prompt", () => {
    const prompt = TEMPLATES.frame.user({ question: "Should we add caching?", context: "branch context" });
    expect(prompt).toContain("Should we add caching?");
    expect(prompt).toContain("branch context");
  });

  it("validateStructured accepts valid frame output", () => {
    const valid = JSON.stringify({
      question: "Test?",
      intendedDecision: null,
      scope: [],
      explicitConstraints: [],
      userStatements: [],
      workingAssumptions: [],
      hypotheticals: [],
      requestedOutput: null,
      focusedQuestion: null,
    });
    const result = validateStructured(FrameOutput, valid);
    expect(result.ok).toBe(true);
  });

  it("validateStructured rejects invalid JSON with feedback", () => {
    const result = validateStructured(FrameOutput, "not json");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.feedback).toContain("JSON");
    }
  });

  it("validateStructured rejects schema mismatch with targeted feedback", () => {
    const invalid = JSON.stringify({ question: 123 }); // wrong type
    const result = validateStructured(FrameOutput, invalid);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.feedback).toContain("schema");
    }
  });

  it("validateStructured accepts valid evidence extraction", () => {
    const valid = JSON.stringify({
      evidence: [
        {
          sourceLocator: "src/app.ts:L10",
          excerpt: "function export() {}",
          claim: "Export has no dedup",
          claimType: "observation",
          supportsOrConflicts: "supports",
        },
      ],
      inaccessibleSources: [],
      coverageLimits: [],
    });
    const result = validateStructured(EvidenceExtractionOutput, valid);
    expect(result.ok).toBe(true);
  });

  it("validateStructured accepts valid critique", () => {
    const valid = JSON.stringify({
      independentFindings: ["Finding 1"],
      strongestObjection: "Objection",
      disagreementsResolved: [],
      disagreementsUnresolved: [],
      sameModelReview: true,
    });
    const result = validateStructured(CritiqueOutput, valid);
    expect(result.ok).toBe(true);
  });

  it("validateStructured accepts valid synthesis", () => {
    const valid = JSON.stringify({
      answer: "The answer",
      strongestSupport: "Evidence X",
      consequentialUncertainties: [],
      conditions: [],
      coverageSummary: "Full coverage",
      reviewStatus: "completed",
      observedFacts: [],
      hypotheses: [],
      userSelections: [],
      recommendations: [],
    });
    const result = validateStructured(SynthesisOutput, valid);
    expect(result.ok).toBe(true);
  });

  it("validateStructured accepts valid edit generation", () => {
    const valid = JSON.stringify({
      edits: [
        {
          id: "E1",
          requires: [],
          targetPath: "src/export.ts",
          targetKind: "existing",
          symbol: "resumeExport",
          anchor: null,
          currentBehavior: "Creates new ID on timeout",
          requiredChange: "Reuse persisted operation ID",
          rationale: "Prevents duplicates",
          affectedCallers: [],
          unchangedInvariants: ["Distinct exports remain distinct"],
          expectedFailureHandling: "Return existing ID",
          evidence: ["S1:L10"],
          blockedBy: [],
          tests: [
            { id: "T1", given: "Destination committed", when: "Resume twice", expect: "One object", status: "proposed" },
          ],
        },
      ],
    });
    const result = validateStructured(EditGenerationOutput, valid);
    expect(result.ok).toBe(true);
  });

  it("critique template instructs independent review before seeing answer", () => {
    expect(TEMPLATES.critique.system).toMatch(/independently/i);
    expect(TEMPLATES.critique.system).toMatch(/before seeing/i);
  });

  it("synthesis template distinguishes facts from hypotheses", () => {
    expect(TEMPLATES.synthesis.system).toMatch(/observed facts/i);
    expect(TEMPLATES.synthesis.system).toMatch(/hypotheses/i);
  });
});
