import { z } from "zod";

export const PROMPT_VERSION = "1.0.0";

export const FrameOutput = z.object({
  question: z.string(),
  intendedDecision: z.string().nullable(),
  scope: z.array(z.string()),
  explicitConstraints: z.array(z.string()),
  userStatements: z.array(z.string()),
  workingAssumptions: z.array(z.string()),
  hypotheticals: z.array(z.string()),
  requestedOutput: z.string().nullable(),
  focusedQuestion: z.string().nullable(),
});
export type FrameOutput = z.infer<typeof FrameOutput>;

export const CheckOutput = z.object({
  checks: z.array(
    z.object({
      uncertainty: z.string(),
      discriminatingEvidence: z.string(),
      expectedSource: z.string(),
      boundedAction: z.string(),
      expectedImpact: z.enum(["high", "medium", "low"]),
      exitCondition: z.string(),
    }),
  ),
});
export type CheckOutput = z.infer<typeof CheckOutput>;

export const EvidenceExtractionOutput = z.object({
  evidence: z.array(
    z.object({
      sourceLocator: z.string(),
      excerpt: z.string(),
      claim: z.string(),
      claimType: z.enum(["observation", "user_report", "inference", "assumption", "hypothetical"]),
      supportsOrConflicts: z.enum(["supports", "conflicts", "neutral"]),
    }),
  ),
  inaccessibleSources: z.array(z.string()),
  coverageLimits: z.array(z.string()),
});
export type EvidenceExtractionOutput = z.infer<typeof EvidenceExtractionOutput>;

export const ComparisonOutput = z.object({
  alternatives: z.array(
    z.object({
      name: z.string(),
      userFacingBehavior: z.string(),
      feasibility: z.string(),
      existingConstraints: z.string(),
      operationalBurden: z.string(),
      failureRecovery: z.string(),
      migration: z.string().nullable(),
      reversalCondition: z.string().nullable(),
    }),
  ),
  recommendation: z.string(),
  rationale: z.string(),
});
export type ComparisonOutput = z.infer<typeof ComparisonOutput>;

export const CritiqueOutput = z.object({
  independentFindings: z.array(z.string()),
  strongestObjection: z.string(),
  disagreementsResolved: z.array(z.string()),
  disagreementsUnresolved: z.array(z.string()),
  sameModelReview: z.boolean(),
});
export type CritiqueOutput = z.infer<typeof CritiqueOutput>;

export const SynthesisOutput = z.object({
  answer: z.string(),
  // Explicit citation mapping (§F): which VERIFIED evidence packet IDs
  // substantiate the answer. Validated against this run's accepted packets —
  // unknown IDs are rejected, substring inference is never used.
  supportedByEvidence: z.array(z.string()).default([]),
  strongestSupport: z.string(),
  consequentialUncertainties: z.array(z.string()),
  conditions: z.array(z.string()),
  coverageSummary: z.string(),
  reviewStatus: z.enum(["completed", "failed", "omitted"]),
  observedFacts: z.array(z.string()),
  hypotheses: z.array(z.string()),
  userSelections: z.array(z.string()),
  recommendations: z.array(z.string()),
});
export type SynthesisOutput = z.infer<typeof SynthesisOutput>;

export const EditGenerationOutput = z.object({
  edits: z.array(
    z.object({
      id: z.string(),
      requires: z.array(z.string()),
      targetPath: z.string(),
      targetKind: z.enum(["existing", "proposed"]),
      symbol: z.string().nullable(),
      anchor: z.string().nullable(),
      currentBehavior: z.string(),
      requiredChange: z.string(),
      rationale: z.string(),
      affectedCallers: z.array(z.string()),
      unchangedInvariants: z.array(z.string()),
      expectedFailureHandling: z.string(),
      evidence: z.array(z.string()),
      blockedBy: z.array(z.string()),
      tests: z.array(
        z.object({
          id: z.string(),
          given: z.string(),
          when: z.string(),
          expect: z.string(),
          status: z.enum(["proposed", "observed"]),
        }),
      ),
    }),
  ),
});
export type EditGenerationOutput = z.infer<typeof EditGenerationOutput>;

export interface PromptTemplate {
  version: string;
  stage: "frame" | "checks" | "evidence" | "comparison" | "critique" | "synthesis" | "edits";
  system: string;
  user: (input: Record<string, unknown>) => string;
  schema: z.ZodType;
}

export const TEMPLATES: Record<PromptTemplate["stage"], PromptTemplate> = {
  frame: {
    version: PROMPT_VERSION,
    stage: "frame",
    system:
      "You frame engineering questions. Separate user statements, working assumptions and hypotheticals. Do not treat a hypothetical as a fact. Return only valid JSON matching the schema.",
    user: (input) =>
      `Question: ${String(input["question"] ?? "")}\n\nBranch context:\n${String(input["context"] ?? "")}\n\nFrame this question. Identify the intended decision, scope, explicit constraints, and any focused question that determines authorization.`,
    schema: FrameOutput,
  },
  checks: {
    version: PROMPT_VERSION,
    stage: "checks",
    system:
      "You choose discriminating checks for an investigation. For each material uncertainty, record what evidence could change the answer, the expected source, a bounded next action, expected impact and an exit condition. Prioritize checks that could invalidate the proposal early. Return only valid JSON.",
    user: (input) =>
      `Framed question:\n${String(input["framed"] ?? "")}\n\nAvailable sources:\n${String(input["sources"] ?? "")}\n\nChoose the discriminating checks.`,
    schema: CheckOutput,
  },
  evidence: {
    version: PROMPT_VERSION,
    stage: "evidence",
    system:
      "You extract evidence from primary sources. Record the exact locator, excerpt, claim and whether it supports or conflicts. Distinguish released behavior, documentation, design proposals and observed results. Explicitly record inaccessible sources and scope limits. Never infer absence from a truncated search. Return only valid JSON.",
    user: (input) => {
      const checks = String(input["checks"] ?? "").trim();
      const checksBlock = checks
        ? `\n\nPrioritized discriminating checks (execute these FIRST against the source content; a check that cannot be executed from the available material stays an uncertainty):\n${checks}\n`
        : "";
      const toolsBlock = String(input["content"] ?? "").includes("noesis_source_search")
        ? "\n\nThe file manifest above is the authoritative inventory. When inline content is truncated, locate the exact lines with noesis_source_search and read them with noesis_source_read before claiming anything about the missing middle."
        : "";
      return `Question:\n${String(input["question"] ?? "")}\n\nSource content:\n${String(input["content"] ?? "")}${checksBlock}${toolsBlock}\n\nExtract evidence.`;
    },
    schema: EvidenceExtractionOutput,
  },
  comparison: {
    version: PROMPT_VERSION,
    stage: "comparison",
    system:
      "You compare viable alternatives using the same criteria for each. Address user-facing behavior, feasibility, existing constraints, operational burden, failure recovery and migration where material. Avoid filler alternatives. Explain what would reverse the recommendation. Return only valid JSON.",
    user: (input) =>
      `Question:\n${String(input["question"] ?? "")}\n\nEvidence:\n${String(input["evidence"] ?? "")}\n\nCompare the viable options.`,
    schema: ComparisonOutput,
  },
  critique: {
    version: PROMPT_VERSION,
    stage: "critique",
    system:
      "You review independently. Give your findings before seeing any proposed answer. Do not defer to a leading conclusion. Check the strongest objection against original material. Label whether you are the same model reviewing itself. Never represent agreement as empirical proof. Return only valid JSON.",
    user: (input) =>
      `Question and constraints:\n${String(input["question"] ?? "")}\n\nEvidence collected:\n${String(input["evidence"] ?? "")}\n\nProvide independent findings. Do not assume a proposed answer exists.`,
    schema: CritiqueOutput,
  },
  synthesis: {
    version: PROMPT_VERSION,
    stage: "synthesis",
    system:
      "You synthesize a final answer. Lead with the answer, link the strongest support, explain consequential uncertainties and record conditions. Distinguish observed facts, hypotheses, user selections and recommendations. A failed or omitted review must remain visible. In supportedByEvidence list the bracketed evidence IDs from the Evidence section that actually substantiate your answer (empty only when none do). Return only valid JSON.",
    user: (input) =>
      `Question:\n${String(input["question"] ?? "")}\n\nEvidence:\n${String(input["evidence"] ?? "")}\n\nComparison:\n${String(input["comparison"] ?? "")}\n\nCritique:\n${String(input["critique"] ?? "")}\n\nSynthesize the answer.`,
    schema: SynthesisOutput,
  },
  edits: {
    version: PROMPT_VERSION,
    stage: "edits",
    system:
      "You produce exact edit notes. Order changes by dependency. Each edit identifies an existing or proposed path, symbol, anchor, current behavior, required change, rationale, affected callers, unchanged invariants and expected failure handling. Proposed code must be labeled. Return only valid JSON.",
    user: (input) =>
      `Selected design:\n${String(input["design"] ?? "")}\n\nSource files:\n${String(input["sources"] ?? "")}\n\nProduce exact edit notes.`,
    schema: EditGenerationOutput,
  },
};

/**
 * Derive a compact, versioned output contract from a stage's Zod schema
 * (Phase 2 / reviewer §5): the model is TOLD the required fields, their
 * types and enum values instead of inferring the shape from prose. One
 * deterministic text block per schema; no model calls, no drift between
 * prompt and validator — both read the same Zod definition.
 */
export function outputContract(schema: z.ZodType): string {
  const shape = describeZod(schema, 0, new Set<z.ZodType>());
  return ["REQUIRED OUTPUT SHAPE (return one JSON object exactly matching this; no markdown fences, no surrounding text):", shape].join("\n");
}

function describeZod(schema: z.ZodType, depth: number, seen: Set<z.ZodType>): string {
  const pad = "  ".repeat(depth);
  if (seen.has(schema)) return `${pad}<recursive>`;
  seen.add(schema);
  const inner = (s: z.ZodType): string => describeZod(s, depth, seen);
  if (schema instanceof z.ZodObject) {
    const shape = schema.shape as Record<string, z.ZodType>;
    const entries = Object.entries(shape);
    // Zod v4: optional keys carry an `optional` marker on their type; a key
    // whose unwrapped type is ZodOptional/ZodDefault is not required.
    const isRequired = (v: z.ZodType): boolean =>
      !(v instanceof z.ZodOptional) && !(v instanceof z.ZodDefault);
    return entries
      .map(([k, v]) => {
        const req = isRequired(v);
        const bare = v instanceof z.ZodOptional || v instanceof z.ZodDefault ? v.def.innerType as z.ZodType : v;
        const kind = bare instanceof z.ZodString
          ? "string"
          : bare instanceof z.ZodNumber
            ? "number"
            : bare instanceof z.ZodBoolean
              ? "boolean"
              : bare instanceof z.ZodArray
                ? (bare.def.element as z.ZodType) instanceof z.ZodObject
                  ? `array of objects:\n${inner(bare.def.element as z.ZodType).trimEnd()}`
                  : `array of ${(bare.def.element as z.ZodType) instanceof z.ZodString ? "string" : (bare.def.element as z.ZodType) instanceof z.ZodNumber ? "number" : "json"}`
                : bare instanceof z.ZodNullable
                  ? `${inner(bare.def.innerType as z.ZodType).trim()} | null`
                  : bare instanceof z.ZodEnum
                    ? `one of: ${Object.keys(bare.def.entries as Record<string, string>).map((o) => JSON.stringify(o)).join(" | ")}`
                    : bare instanceof z.ZodObject
                      ? inner(bare).trim()
                      : "string";
        return `${pad}- "${k}" (${req ? "required" : "optional"}): ${kind}`;
      })
      .join("\n");
  }
  if (schema instanceof z.ZodNullable) return inner(schema.def.innerType as z.ZodType);
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodDefault) {
    return `${inner(schema.def.innerType as z.ZodType)}${schema instanceof z.ZodOptional ? " (optional)" : " (default applied if absent)"}`;
  }
  if (schema instanceof z.ZodArray) return inner(schema.def.element as z.ZodType);
  return `${pad}string`;
}

/** Validate a model's structured output; retry once with targeted feedback on failure. */
export function validateStructured<T>(schema: z.ZodType<T>, raw: string): { ok: true; value: T } | { ok: false; error: string; feedback: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, error: `JSON parse failed: ${String(err)}`, feedback: "Your previous response was not valid JSON. Return only a single JSON object matching the schema, with no surrounding text." };
  }
  const result = schema.safeParse(parsed);
  if (result.success) return { ok: true, value: result.data };
  const issues = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
  return { ok: false, error: `Schema validation failed: ${issues}`, feedback: `Your previous response did not match the schema. Fix these issues: ${issues}. Return only valid JSON.` };
}
