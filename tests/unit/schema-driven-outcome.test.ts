import { describe, it, expect } from "vitest";
import { outputContract, TEMPLATES, validateStructured, FrameOutput, EvidenceExtractionOutput } from "@noesis/runtime";
import { renderInvestigationAnswer } from "../../apps/server/src/runs/investigation-report.js";
import type { InvestigationOutcome } from "@noesis/runtime";

/**
 * Phase 2 (schema-driven stage execution) + Phase 3 (executor-owned
 * outcome) regression tests — reviewer §5/§6.
 */

describe("Phase 2: outputContract", () => {
  it("frame contract names intendedDecision — the field the old prose prompt omitted (reviewer §3.1 trace)", () => {
    const text = outputContract(TEMPLATES.frame.schema);
    expect(text).toContain('"intendedDecision"');
    expect(text).toContain('"focusedQuestion"');
    expect(text).toContain("required");
  });

  it("evidence contract names inaccessibleSources and coverageLimits", () => {
    const text = outputContract(TEMPLATES.evidence.schema);
    expect(text).toContain('"inaccessibleSources"');
    expect(text).toContain('"coverageLimits"');
  });

  it("enum values are stated explicitly, matching the validator", () => {
    const text = outputContract(TEMPLATES.evidence.schema);
    expect(text).toContain('"observation"');
    expect(text).toContain('"supports"');
  });

  it("every schema renders and mentions required/optional distinction", () => {
    for (const [stage, tpl] of Object.entries(TEMPLATES)) {
      const text = outputContract(tpl.schema);
      expect(text.length, stage).toBeGreaterThan(50);
      expect(text).toContain("REQUIRED OUTPUT SHAPE");
    }
  });

  it("contract matches what validateStructured accepts (same schema source)", () => {
    // The exact fixture the scripted provider used to hard-code.
    const frameFixture = {
      question: "Q",
      intendedDecision: null,
      scope: [],
      explicitConstraints: [],
      userStatements: [],
      workingAssumptions: [],
      hypotheticals: [],
      requestedOutput: null,
      focusedQuestion: null,
    };
    expect(validateStructured(FrameOutput, JSON.stringify(frameFixture)).ok).toBe(true);
    const contract = outputContract(TEMPLATES.frame.schema);
    // Every required key in the contract is a real schema key.
    for (const match of contract.matchAll(/- "([a-zA-Z]+)"/g)) {
      expect(match[1]).toMatch(/^(question|intendedDecision|scope|explicitConstraints|userStatements|workingAssumptions|hypotheticals|requestedOutput|focusedQuestion)$/);
    }
    expect(EvidenceExtractionOutput).toBeDefined();
  });
});

describe("Phase 3: executor-owned outcome rendering", () => {
  const base = {
    question: "Q",
    evidenceJson: [] as string[],
    evidencePackets: [],
    inaccessibleSources: [] as string[],
    coverageLimits: [] as string[],
    comparisonJson: null,
    critiqueJson: null,
    frameJson: null,
    synthesisRaw: null,
    editsRaw: null,
  };

  it("outcome with failed review overrides the model's completed claim (reviewer §2.2/§6)", () => {
    // The scripted provider claimed reviewStatus: "completed" with NO critique
    // stage — the exact reproduced defect.
    const answer = renderInvestigationAnswer(
      "investigate",
      {
        ...base,
        synthesisRaw: JSON.stringify({ answer: "A", reviewStatus: "completed" }),
        outcome: {
          status: "partial",
          review: { status: "failed", independence: "none", completedChecks: [], unresolvedObjections: [] },
          coverage: { requestedSources: 0, inspectedSources: 0, inaccessibleSources: [], truncatedSources: [] },
          limitations: [],
        } satisfies InvestigationOutcome,
      },
      null,
      true,
    );
    expect(answer).toContain("## Review status");
    expect(answer).toContain("NOT adversarially reviewed despite the plan");
    expect(answer).not.toContain("reviewStatus");
  });

  it("outcome with same-model review keeps the independence disclosure", () => {
    const answer = renderInvestigationAnswer(
      "investigate",
      {
        ...base,
        synthesisRaw: JSON.stringify({ answer: "A" }),
        outcome: {
          status: "completed",
          review: { status: "completed", independence: "same-model", completedChecks: ["synthesis"], unresolvedObjections: [] },
          coverage: { requestedSources: 2, inspectedSources: 3, inaccessibleSources: [], truncatedSources: [] },
          limitations: [],
        } satisfies InvestigationOutcome,
      },
      null,
      false,
    );
    expect(answer).toContain("SAME model");
  });

  it("outcome unresolved objections surface next to the answer", () => {
    const answer = renderInvestigationAnswer(
      "investigate",
      {
        ...base,
        synthesisRaw: JSON.stringify({ answer: "A" }),
        outcome: {
          status: "completed",
          review: {
            status: "completed",
            independence: "different-model",
            completedChecks: ["critique", "synthesis"],
            unresolvedObjections: ["the quoted benchmark does not cover cold start"],
          },
          coverage: { requestedSources: 0, inspectedSources: 0, inaccessibleSources: [], truncatedSources: [] },
          limitations: [],
        } satisfies InvestigationOutcome,
      },
      null,
      false,
    );
    expect(answer).toContain("Unresolved objection: the quoted benchmark does not cover cold start");
  });

  it("skipped review is disclosed when not planned", () => {
    const answer = renderInvestigationAnswer(
      "investigate",
      {
        ...base,
        synthesisRaw: JSON.stringify({ answer: "A", reviewStatus: "completed" }),
        outcome: {
          status: "completed",
          review: { status: "skipped", independence: "none", completedChecks: [], unresolvedObjections: [] },
          coverage: { requestedSources: 0, inspectedSources: 0, inaccessibleSources: [], truncatedSources: [] },
          limitations: [],
        } satisfies InvestigationOutcome,
      },
      null,
      false,
    );
    expect(answer).toContain("No independent critique ran");
    // The model claimed completed — the executor's skipped fact wins.
    expect(answer).not.toContain('reviewStatus": "completed"');
  });
});
