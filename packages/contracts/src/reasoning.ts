import { z } from "zod";
import { Detail, Effort, EffortRequest, WorkScope } from "./enums.js";

/** Provider-neutral reasoning capability description for a model. */
export const ReasoningCapability = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("enum"),
    levels: z.array(Effort).min(1),
    defaultLevel: Effort.optional(),
    /** Synthetic fallback used for unverified models: Auto may not claim a
     * native level when nothing was verified against the provider. */
    unverified: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("numeric_budget"),
    min: z.number().int().nonnegative(),
    max: z.number().int().nonnegative(),
    presets: z.array(z.object({ effort: Effort, value: z.number().int().nonnegative() })),
  }),
  z.object({
    kind: z.literal("fixed"),
    note: z.string().optional(),
  }),
  z.object({
    kind: z.literal("none"),
  }),
]);
export type ReasoningCapability = z.infer<typeof ReasoningCapability>;

/** How the provider wants reasoning requested on the wire. */
export const ReasoningWire = z.object({
  field: z.string(),
  value: z.union([z.string(), z.number(), z.boolean()]),
});
export type ReasoningWire = z.infer<typeof ReasoningWire>;

export const EffortSelection = z.object({
  requested: EffortRequest,
  effective: Effort.nullable(),
  wire: ReasoningWire.nullable(),
  explanation: z.string(),
  capabilityKind: z.enum(["enum", "numeric_budget", "fixed", "none"]),
  fixedModel: z.boolean(),
  incompatible: z.string().nullable(),
  responseTokens: z.number().int().positive(),
  reasoningTokens: z.number().int().nonnegative().nullable(),
  /** Total output budget the wire should carry when reasoning shares the
   * provider's output ceiling (Anthropic thinking, OpenAI reasoning
   * models): visible target + reasoning budget, clamped to the model's
   * response allowance. Absent on legacy frozen selections (treat as
   * responseTokens). Adapters that bill reasoning separately from
   * max_output_tokens never see a difference — they serialize the visible
   * target only. */
  wireMaxOutputTokens: z.number().int().positive().optional(),
});
export type EffortSelection = z.infer<typeof EffortSelection>;

export const TurnSettings = z.object({
  effort: EffortRequest.optional(),
  detail: Detail.optional(),
  workScope: WorkScope.optional(),
  writeFormat: z.string().optional(),
  // Optional bounded delegation (§7). Off by default; the composer control
  // is the only thing that enables it for a turn. The parent decides whether
  // to actually spawn children.
  subagents: z
    .object({
      enabled: z.boolean().default(false),
      // Same-model default; a specific authorized model reference requires
      // owner consent for cross-provider data transfer and is validated
      // server-side against effective settings.
      maxChildren: z.number().int().min(1).max(2).default(2),
    })
    .optional(),
});
export type TurnSettings = z.infer<typeof TurnSettings>;

export const ModelCapability = z.object({
  modelId: z.string(),
  displayName: z.string().optional(),
  contextTokens: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  reasoning: ReasoningCapability,
  tools: z.boolean(),
  toolChoice: z.boolean().optional(),
  structuredOutput: z.boolean().optional(),
  vision: z.boolean().optional(),
  search: z.boolean().optional(),
  pricing: z
    .object({
      inputPerMillion: z.number().nonnegative().nullable(),
      outputPerMillion: z.number().nonnegative().nullable(),
      reasoningPerMillion: z.number().nonnegative().nullable().optional(),
      /** Cache-read rate per million; omit/null when the provider has no cache tier. */
      cacheReadPerMillion: z.number().nonnegative().nullable().optional(),
      /** Cache-write (creation) rate per million; omit/null when writes bill at the input rate. */
      cacheWritePerMillion: z.number().nonnegative().nullable().optional(),
      currency: z.string().length(3),
      priceVersion: z.string(),
      verifiedAt: z.string().nullable().optional(),
    })
    .nullable(),
  priceSource: z.string().nullable().optional(),
});
export type ModelCapability = z.infer<typeof ModelCapability>;
