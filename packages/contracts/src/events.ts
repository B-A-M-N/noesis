import { z } from "zod";
import { ID, ISO, RunState, Usage } from "./enums.js";

export const RunEventType = z.enum([
  "status",
  "response.delta",
  "tool.started",
  "tool.finished",
  "subagent.started",
  "subagent.child_run",
  "subagent.result",
  "subagent.finished",
  "evidence.added",
  "question.added",
  "stage.started",
  "stage.completed",
  "stage.delta",
  "claim.added",
  "decision.recorded",
  "usage",
  "input.required",
  "document.revised",
  "activity",
  "terminal",
]);
export type RunEventType = z.infer<typeof RunEventType>;
export const RUN_EVENT_TYPES = RunEventType.options;

const EventBase = z.object({
  runId: ID,
  seq: z.number().int().nonnegative(),
  type: RunEventType,
  at: ISO,
});

export const RunEvent = z.discriminatedUnion("type", [
  EventBase.extend({
    type: z.literal("status"),
    state: RunState,
    stateVersion: z.number().int(),
    note: z.string().nullable().optional(),
  }),
  EventBase.extend({
    type: z.literal("response.delta"),
    messageId: ID,
    text: z.string(),
  }),
  EventBase.extend({
    type: z.literal("tool.started"),
    callId: ID,
    tool: z.string(),
    serverId: ID.nullable().optional(),
    argumentsDigest: z.string(),
  }),
  EventBase.extend({
    type: z.literal("tool.finished"),
    callId: ID,
    ok: z.boolean(),
    durationMs: z.number().int().nonnegative(),
    resultDigest: z.string().nullable(),
    error: z.string().nullable().optional(),
  }),
  EventBase.extend({
    type: z.literal("subagent.started"),
    callId: ID,
    objective: z.string(),
    modelId: z.string().nullable().optional(),
  }),
  EventBase.extend({
    type: z.literal("subagent.child_run"),
    callId: ID.optional(),
    childRunId: ID,
    modelId: z.string().nullable().optional(),
    objective: z.string().optional(),
  }),
  EventBase.extend({
    type: z.literal("subagent.result"),
    callId: ID.optional(),
    childRunId: ID,
    ok: z.boolean(),
    outcome: z.enum(["completed", "declined", "interrupted", "timed_out", "truncated", "failed", "cancelled"]).optional(),
    excerpt: z.string().nullable(),
    usage: Usage.nullable().optional(),
  }),
  EventBase.extend({
    type: z.literal("subagent.finished"),
    callId: ID,
    childRunId: ID.optional(),
    durationMs: z.number().int().nonnegative(),
    ok: z.boolean(),
    outcome: z.enum(["completed", "declined", "interrupted", "timed_out", "truncated", "failed", "cancelled"]).optional(),
  }),
  EventBase.extend({
    type: z.literal("stage.started"),
    stage: z.string(),
    orderIndex: z.number().int().positive(),
    totalStages: z.number().int().positive(),
  }),
  EventBase.extend({
    type: z.literal("stage.completed"),
    stage: z.string(),
    ok: z.boolean(),
  }),
  EventBase.extend({
    type: z.literal("stage.delta"),
    stage: z.string(),
    text: z.string(),
  }),
  EventBase.extend({
    type: z.literal("evidence.added"),
    evidenceId: ID,
    locator: z.string(),
    excerptDigest: z.string(),
  }),
  EventBase.extend({
    type: z.literal("question.added"),
    questionId: ID,
    text: z.string(),
    priority: z.number().int(),
  }),
  EventBase.extend({
    type: z.literal("claim.added"),
    claimId: ID,
    statementDigest: z.string(),
    status: z.string(),
  }),
  EventBase.extend({
    type: z.literal("decision.recorded"),
    decisionId: ID,
    selectedOption: z.string(),
  }),
  EventBase.extend({
    type: z.literal("usage"),
    usage: Usage,
    attemptId: ID.nullable().optional(),
    late: z.boolean().default(false),
  }),
  EventBase.extend({
    type: z.literal("input.required"),
    prompt: z.string(),
    choices: z.array(z.string()).optional(),
  }),
  EventBase.extend({
    type: z.literal("document.revised"),
    documentId: ID,
    revision: z.number().int(),
  }),
  EventBase.extend({
    type: z.literal("activity"),
    summary: z.string(),
    detail: z.record(z.string(), z.unknown()).optional(),
  }),
  EventBase.extend({
    type: z.literal("terminal"),
    state: z.enum(["completed", "partial", "failed", "cancelled"]),
    reason: z.string().nullable().optional(),
    finalMessageId: ID.nullable().optional(),
  }),
]);
export type RunEvent = z.infer<typeof RunEvent>;

export const EventsPage = z.object({
  events: z.array(RunEvent),
  lastSeq: z.number().int(),
  hasMore: z.boolean(),
  snapshotApplied: z.boolean().default(false),
});

export const RunView = z.object({
  id: ID,
  chatId: ID,
  branchId: ID,
  state: RunState,
  stateVersion: z.number().int(),
  workScope: z.string(),
  connectionId: ID.nullable(),
  modelId: z.string().nullable(),
  budget: z.object({
    maxModelCalls: z.number().int(),
    maxToolReads: z.number().int(),
    maxWallClockMs: z.number().int(),
  }),
  consumed: z.object({
    modelCalls: z.number().int(),
    toolReads: z.number().int(),
    activeWallClockMs: z.number().int(),
    inputTokens: z.number().int(),
    outputTokens: z.number().int(),
  }),
  createdAt: ISO,
  startedAt: ISO.nullable(),
  finishedAt: ISO.nullable(),
  error: z.string().nullable().optional(),
  // §behavioral (review P2): the effective policy for accepted runs —
  // which profile governed it, whether the user selected it per-turn, and
  // the composed module list. Null on legacy runs. The verification block
  // reports the execution-boundary integrity gate plus informational
  // registry drift.
  behavioralPolicy: z
    .object({
      profileId: z.string(),
      explicitlySelected: z.boolean(),
      moduleIds: z.array(z.string()),
      moduleVersions: z.array(z.string()).optional(),
      policyText: z.string().optional(),
      contentDigest: z.string(),
      // Review round 2: investigation runs freeze per-stage variations —
      // each stage's emphasized module set. Surfaced so the inspector can
      // show the full stage-specific composition, not just the base.
      stagePolicies: z
        .array(
          z.object({
            stage: z.string(),
            moduleIds: z.array(z.string()),
          }),
        )
        .optional(),
    })
    .nullable()
    .optional(),
  behavioralPolicyVerification: z
    .object({
      intact: z.boolean(),
      tampered: z.string().nullable(),
      tamperedStage: z.string().nullable(),
      registryDrift: z.boolean(),
      structurallyInvalid: z.boolean().optional(),
    })
    .optional(),
});
export type RunView = z.infer<typeof RunView>;

export const ApiError = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).nullable().optional(),
  }),
});

export const Session = z.object({
  id: ID,
  createdAt: ISO,
  lastUsedAt: ISO,
  expiresAt: ISO,
  userAgent: z.string().nullable().optional(),
});

export const ContextBreakdown = z.object({
  included: z.array(
    z.object({
      kind: z.enum(["message", "evidence", "decision", "question", "instruction", "policy"]),
      id: ID,
      label: z.string(),
      tokens: z.number().int(),
    }),
  ),
  omitted: z.array(
    z.object({
      kind: z.enum(["message", "evidence", "decision", "question", "instruction", "policy"]),
      id: ID,
      label: z.string(),
      reason: z.string(),
    }),
  ),
  tokenEstimate: z.number().int(),
  estimateMethod: z.enum(["provider_tokenizer", "conservative_estimate"]),
  outputReserveTokens: z.number().int(),
});
export type ContextBreakdown = z.infer<typeof ContextBreakdown>;
