import { z } from "zod";

export const Effort = z.enum(["off", "low", "medium", "high", "max"]);
export type Effort = z.infer<typeof Effort>;

export const EffortRequest = z.enum(["auto", "low", "medium", "high", "max", "off"]);
export type EffortRequest = z.infer<typeof EffortRequest>;

export const Detail = z.enum(["adaptive", "brief", "standard", "comprehensive"]);
export type Detail = z.infer<typeof Detail>;

// Audit P1: "workflow" = agentic tool-loop scope (Kontrol lifecycle: inspect
// → claim/edit → verify → submit → check feedback). chat's 4-call/6-read
// budget truncated exactly these loops mid-workflow.
export const WorkScope = z.enum(["chat", "workflow", "investigate", "review", "write"]);
export type WorkScope = z.infer<typeof WorkScope>;

export const WriteFormat = z.enum([
  "design",
  "decision_record",
  "implementation_brief",
  "exact_edits",
  "custom",
]);
export type WriteFormat = z.infer<typeof WriteFormat>;

export const Role = z.enum(["user", "assistant", "tool", "system"]);
export type Role = z.infer<typeof Role>;

export const MessageStatus = z.enum(["streaming", "complete", "partial", "failed", "cancelled"]);
export type MessageStatus = z.infer<typeof MessageStatus>;

export const RunState = z.enum([
  "queued",
  "running",
  "pausing",
  "paused",
  "waiting_input",
  "completed",
  "partial",
  "failed",
  "cancelled",
]);
export type RunState = z.infer<typeof RunState>;

export const RunAction = z.enum([
  "pause",
  "resume",
  "steer",
  "cancel",
  "extend_budget",
  "select_answer",
]);
export type RunAction = z.infer<typeof RunAction>;

export const SourceKind = z.enum([
  "pasted",
  "text",
  "markdown",
  "code",
  "json",
  "csv",
  "pdf",
  "image",
  "directory_snapshot",
  "zip",
  "mcp_resource",
]);
export type SourceKind = z.infer<typeof SourceKind>;

export const ExtractionStatus = z.enum(["pending", "indexed", "partial", "failed"]);
export type ExtractionStatus = z.infer<typeof ExtractionStatus>;

export const QuestionState = z.enum(["open", "answered", "blocked", "deferred", "superseded"]);
export type QuestionState = z.infer<typeof QuestionState>;
export const ClaimType = z.enum(["observation", "user_report", "inference", "assumption", "hypothetical"]);
export type ClaimType = z.infer<typeof ClaimType>;

export const ClaimStatus = z.enum(["supported", "disputed", "unverified", "stale", "superseded"]);
export type ClaimStatus = z.infer<typeof ClaimStatus>;

export const ConnectionKind = z.enum(["responses", "chat_completions", "anthropic_messages"]);
export type ConnectionKind = z.infer<typeof ConnectionKind>;

export const AttemptState = z.enum([
  "reserved",
  "dispatched",
  "received",
  "failed",
  "uncertain",
  "cancelled",
]);
export type AttemptState = z.infer<typeof AttemptState>;

export const Theme = z.enum(["system", "light", "dark"]);
export type Theme = z.infer<typeof Theme>;

export const ID = z.string().min(1).max(128);
export const ISO = z.string().regex(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/, "expected ISO-8601 UTC");

export const IdempotencyKey = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9_.:-]+$/, "idempotency key must be URL-safe");

export const Money = z.object({
  amount: z.number().int(),
  currency: z.string().length(3).toUpperCase(),
  priceVersion: z.string().min(1),
});
export type Money = z.infer<typeof Money>;

export const Usage = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  cost: Money.nullable(),
});
export type Usage = z.infer<typeof Usage>;

export const Budget = z.object({
  maxModelCalls: z.number().int().positive(),
  maxToolReads: z.number().int().nonnegative(),
  maxWallClockMs: z.number().int().positive(),
  maxInputTokens: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  /** Automations: per-schedule monetary cap (subunits) + currency, enforced
   * at dispatch reservation time. Absent for ordinary turns. */
  maxCostAmount: z.number().int().nonnegative().nullable().optional(),
  maxCostCurrency: z.string().min(1).nullable().optional(),
});
export type Budget = z.infer<typeof Budget>;

export const DEFAULT_BUDGETS: Record<WorkScope, Budget> = {
  chat: { maxModelCalls: 4, maxToolReads: 6, maxWallClockMs: 5 * 60_000 },
  // Audit P1: room for a real Kontrol workspace lifecycle without hitting
  // `partial` mid-loop; wall clock covers long-poll waits at the default
  // tool timeout.
  workflow: { maxModelCalls: 24, maxToolReads: 60, maxWallClockMs: 20 * 60_000 },
  investigate: { maxModelCalls: 20, maxToolReads: 40, maxWallClockMs: 30 * 60_000 },
  review: { maxModelCalls: 6, maxToolReads: 12, maxWallClockMs: 10 * 60_000 },
  write: { maxModelCalls: 8, maxToolReads: 12, maxWallClockMs: 15 * 60_000 },
};

export const EffortPreferenceScope = z.enum(["turn", "chat", "model", "user", "auto"]);
export type EffortPreferenceScope = z.infer<typeof EffortPreferenceScope>;

export const EffortPreference = z.object({
  scope: EffortPreferenceScope,
  effort: EffortRequest.nullable(),
});
export type EffortPreference = z.infer<typeof EffortPreference>;
