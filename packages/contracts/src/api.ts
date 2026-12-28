import { z } from "zod";
import { Detail, EffortRequest, ID, ISO, WorkScope, WriteFormat } from "./enums.js";
import { BehavioralProfileId } from "./behavioral.js";
import { IdempotencyKey } from "./enums.js";

export const CreateChatRequest = z.object({
  title: z.string().max(200).optional(),
  projectId: ID.nullable().optional(),
  temporary: z.boolean().default(false),
  temporaryTtlMinutes: z.number().int().positive().max(60 * 24 * 7).optional(),
});

export const MemoryRequest = z.object({
  content: z.string().min(1).max(5000),
  scope: z.enum(["global", "chat", "project"]).default("global"),
  scopeId: ID.nullable().optional(),
});

/**
 * §6 per-turn MCP selection: typed, runtime-validated intent metadata that
 * travels with the turn (and the draft), NOT prompt text. Selection narrows
 * authority; it can never widen it — approved tools + positive grants still
 * gate every invocation.
 * - default: preserve the owner's existing configured tool behavior.
 * - none: offer zero external MCP tools for this turn.
 * - selected: offer tools ONLY from the listed servers (each optionally
 *   narrowed to selectedToolNames), subject to approved tools, grants and
 *   accepted authority.
 */
export const McpSelection = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("default") }),
  z.object({ mode: z.literal("none") }),
  z.object({
    mode: z.literal("selected"),
    // 1–12 UNIQUE server IDs: a duplicate entry is a contract violation,
    // never a widening or a silent dedup that hides a client bug.
    servers: z
      .array(
        z.object({
          serverId: ID,
          selectedToolNames: z.array(z.string().min(1).max(200)).max(200).optional(),
        }),
      )
      .min(1)
      .max(12),
  }),
]).superRefine((value, ctx) => {
  if (value.mode !== "selected") return;
  const seen = new Set<string>();
  for (const [i, s] of value.servers.entries()) {
    if (seen.has(s.serverId)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["servers", i], message: `Duplicate MCP server selection: ${s.serverId}` });
      continue;
    }
    seen.add(s.serverId);
    const tools = s.selectedToolNames;
    if (tools) {
      const toolSeen = new Set<string>();
      for (const [j, t] of tools.entries()) {
        if (toolSeen.has(t)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["servers", i, "selectedToolNames", j], message: `Duplicate selected tool: ${t}` });
        }
        toolSeen.add(t);
      }
    }
  }
});
export type McpSelection = z.infer<typeof McpSelection>;

/**
 * §7 explicit one-turn approval (P0): the user's Allow-once DECISION travels
 * SEPARATELY from selection metadata and is validated against the resolved
 * destination and catalog at acceptance. A bare `mcpSelection` can never
 * create a grant. `allowOnce` must name exactly the servers the user
 * confirmed (a subset of the selection, same bound), optionally narrowed to
 * the exact tools the dialog showed. Never persisted in drafts; never
 * inferred from a missing grant, cached state or free text.
 */
export const McpAllowOnce = z.object({
  servers: z
    .array(
      z.object({
        serverId: ID,
        selectedToolNames: z.array(z.string().min(1).max(200)).max(200).optional(),
      }),
    )
    .min(1)
    .max(12),
});
export type McpAllowOnce = z.infer<typeof McpAllowOnce>;

export const DraftRequest = z.object({
  branchId: ID,
  text: z.string().max(100_000),
  // Attachment IDs selected with this draft; restored with it and submitted
  // with the turn so an upload is never silently dropped.
  attachmentIds: z.array(ID).max(20).optional(),
  // §10 selected MCP chips persist with the draft (branch-bound). null
  // clears a stored selection; omitted keeps it.
  mcpSelection: McpSelection.nullable().optional(),
});

export const TurnImageSelectionRef = z.object({
  selectionId: ID,
  revisionId: ID.optional(),
  delivery: z.enum(["crop", "crop_and_overview", "full"]).default("crop"),
});
export type TurnImageSelectionRef = z.infer<typeof TurnImageSelectionRef>;

/**
 * §6 per-turn MCP selection: typed, runtime-validated intent metadata that
 * travels with the turn (and the draft), NOT prompt text. Selection narrows
 * authority; it can never widen it — approved tools + positive grants still
 * gate every invocation.
 * - default: preserve the owner's existing configured tool behavior.
 * - none: offer zero external MCP tools for this turn.
 * - selected: offer tools ONLY from the listed servers (each optionally
 *   narrowed to selectedToolNames), subject to approved tools, grants and
 *   accepted authority.
 */
export const TurnRequest = z.object({
  parentMessageId: ID.nullable().optional(),
  branchId: ID.nullable().optional(),
  expectedHeadMessageId: ID.nullable().optional(),
  // Optional user message ID to edit and resend as a new sibling branch from
  // that message's stored parent (including null for the root user message).
  editMessageId: ID.optional(),
  text: z.string().min(1).max(100_000),
  attachmentIds: z.array(ID).default([]),
  imageSelections: z.array(TurnImageSelectionRef).max(12).default([]),
  sourceScopeIds: z.array(ID).default([]),
  connectionId: ID.nullable().optional(),
  modelId: z.string().nullable().optional(),
  // Opaque model catalog row ID — the preferred selection identity. Takes
  // precedence over connectionId/modelId when present.
  modelRefId: ID.nullable().optional(),
  effort: EffortRequest.optional(),
  detail: Detail.optional(),
  workScope: WorkScope.default("chat"),
  writeFormat: WriteFormat.optional(),
  // Optional bounded delegation, default Off. Validated against effective
  // settings server-side; cross-provider child models require owner consent.
  subagents: z
    .object({
      enabled: z.boolean().default(false),
      maxChildren: z.number().int().min(1).max(2).default(2),
      modelRefId: ID.nullable().optional(),
      effort: EffortRequest.optional(),
      allowedReadTools: z.array(z.string()).max(20).optional(),
      crossProviderConsent: z.boolean().optional(),
      /** Spawn children under a named role profile (resolved from the
       * owner's registry at acceptance; frozen with the turn). */
      roleId: z.string().min(1).max(64).optional(),
    })
    .optional(),
  // §behavioral: per-turn behavioral profile override. Omitted = inherit the
  // owner default; "default" = explicitly core-doctrine-only for this turn.
  // Selection adjusts operating priorities only — never scope, detail,
  // reasoning, tools, or authorization. Frozen at acceptance.
  behavioralProfile: BehavioralProfileId.optional(),
  // §6 per-turn MCP selection from the composer (@mentions / toolbar).
  // Omitted = { mode: "default" }. Selection only ever narrows the offered
  // tool set; grants + approved tools still gate every invocation.
  mcpSelection: McpSelection.optional(),
  // §7 P0: explicit Allow-once decision, validated separately from the
  // selection. Must be a subset of mcpSelection.servers; acceptance creates
  // the run-bound turn grant ONLY for servers listed here and lacking a
  // standing grant. Selection metadata alone can never mint a grant.
  allowOnce: McpAllowOnce.optional(),
  // Advanced sampling controls. Nullable distinguishes "provider default"
  // (omit the field on the wire) from an explicit value. Unsupported values
  // fail validation at the trust boundary.
  temperature: z.number().min(0).max(2).nullable().optional(),
  topP: z.number().min(0).max(1).nullable().optional(),
  maxOutputTokens: z.number().int().min(256).max(128_000).nullable().optional(),
  budget: z
    .object({
      maxModelCalls: z.number().int().positive().optional(),
      maxToolReads: z.number().int().nonnegative().optional(),
      maxWallClockMs: z.number().int().positive().optional(),
      maxInputTokens: z.number().int().positive().optional(),
      maxOutputTokens: z.number().int().positive().optional(),
    })
    .optional(),
  idempotencyKey: IdempotencyKey,
});
export type TurnRequest = z.infer<typeof TurnRequest>;

export const BranchRequest = z.object({
  fromMessageId: ID,
  idempotencyKey: IdempotencyKey,
  mode: z.enum(["branch", "fork"]).default("branch"),
  title: z.string().max(200).optional(),
});

export const RegenerateRequest = z.object({
  userMessageId: ID,
  assistantMessageId: ID.optional(),
  connectionId: ID.optional(),
  modelId: z.string().optional(),
  idempotencyKey: IdempotencyKey,
});

export const ContinueRequest = z.object({
  assistantMessageId: ID,
  branchId: ID.optional(),
  expectedHeadMessageId: ID.optional(),
  idempotencyKey: IdempotencyKey,
});

export const RunActionRequest = z.object({
  action: z.enum(["pause", "resume", "steer", "cancel", "extend_budget", "select_answer"]),
  expectedStateVersion: z.number().int().nonnegative(),
  steerText: z.string().max(10_000).optional(),
  selectedMessageId: ID.optional(),
  budgetExtension: z
    .object({
      maxModelCalls: z.number().int().positive().optional(),
      maxToolReads: z.number().int().nonnegative().optional(),
      maxWallClockMs: z.number().int().positive().optional(),
    })
    .optional(),
  acknowledged: z.boolean().optional(),
});
export type RunActionRequest = z.infer<typeof RunActionRequest>;

export const CreateConnectionRequest = z.object({
  name: z.string().min(1).max(100),
  kind: z.enum(["responses", "chat_completions", "anthropic_messages"]),
  baseUrl: z.string().url(),
  apiKey: z.string().min(1).optional(),
  modelIds: z.array(z.string()).default([]),
  defaultModelId: z.string().nullable().optional(),
  preset: z.string().max(50).optional(),
});

export const ProviderPreset = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.enum(["responses", "chat_completions", "anthropic_messages"]),
  baseUrl: z.string(),
  requiresKey: z.boolean(),
  local: z.boolean(),
  hint: z.string(),
});

export type ProviderPreset = z.infer<typeof ProviderPreset>;

/** Shared pricing validation (round-4 review P4): negative, non-finite or
 * non-numeric tier rates are rejected AT THE API — not just at runtime
 * parse. Currency and priceVersion are mandatory; rate fields optional. */
export const PricingSchema = z
  .object({
    inputPerMillion: z.number().finite().nonnegative().nullable().optional(),
    outputPerMillion: z.number().finite().nonnegative().nullable().optional(),
    reasoningPerMillion: z.number().finite().nonnegative().nullable().optional(),
    cacheReadPerMillion: z.number().finite().nonnegative().nullable().optional(),
    cacheWritePerMillion: z.number().finite().nonnegative().nullable().optional(),
    currency: z.string().min(1).max(16),
    priceVersion: z.string().min(1).max(64),
  })
  .strict();

export const SaveModelCatalogRequest = z.object({
  modelIds: z.array(z.string().min(1).max(200)).max(500),
  defaultModelId: z.string().min(1).max(200).nullable().optional(),
  mode: z.enum(["replace", "merge"]).default("replace"),
  capabilities: z
    .array(
      z.object({
        modelId: z.string().min(1).max(200),
        displayName: z.string().max(200).nullable().optional(),
        contextTokens: z.number().int().positive().nullable().optional(),
        maxOutputTokens: z.number().int().positive().nullable().optional(),
        reasoning: z.record(z.string(), z.unknown()).nullable().optional(),
        vision: z.boolean().nullable().optional(),
        tools: z.boolean().nullable().optional(),
        structuredOutput: z.boolean().nullable().optional(),
        pricing: PricingSchema.nullable().optional(),
        imageCapabilities: z
          .object({
            input: z.boolean().optional(),
            generate: z.boolean().optional(),
            edit: z.boolean().optional(),
            maskedEdit: z.boolean().optional(),
            allowedSizes: z.array(z.string()).optional(),
            allowedFormats: z.array(z.enum(["png", "jpeg"])).optional(),
            maxReferences: z.number().int().nonnegative().optional(),
          })
          .nullable()
          .optional(),
      }),
    )
    .max(500)
    .optional(),
});

export const TestConnectionRequest = z.object({
  connectionId: ID.optional(),
  kind: z.enum(["responses", "chat_completions", "anthropic_messages"]).optional(),
  baseUrl: z.string().url().optional(),
  apiKey: z.string().optional(),
  modelId: z.string().optional(),
  discloseBillable: z.boolean().default(false),
});

export const CreateSourceRequest = z.object({
  chatId: ID.nullable().optional(),
  projectId: ID.nullable().optional(),
  kind: z.enum(["pasted", "text", "markdown", "code", "json", "csv", "pdf", "image", "directory_snapshot", "zip"]),
  title: z.string().max(200).optional(),
  text: z.string().max(30_000_000).optional(),
  path: z.string().optional(),
});

export const RefreshSourceRequest = z.object({
  revision: z.string().nullable().optional(),
  force: z.boolean().default(false),
  text: z.string().max(5_000_000).nullable().optional(),
});

export const McpAddServerRequest = z.object({
  name: z.string().min(1).max(100),
  transport: z.enum(["stdio", "streamable_http"]),
  endpoint: z.string().url().optional(),
  // stdio launch authority belongs to the operator (§F): the browser
  // references an operator-installed profile ID; executable/args/cwd/env are
  // resolved server-side and never accepted from the request.
  profileId: z.string().min(1).max(100).optional(),
  bearerToken: z.string().optional(),
  approvedToolNames: z.array(z.string()).default([]),
  /** Per-server MCP tool-call ceiling in ms (audit P1). Clamped server-side
   * to [1s, 15min]; omitted uses the 60 s global default. */
  toolTimeoutMs: z.number().int().min(1_000).max(15 * 60_000).nullable().optional(),
  // §5 mention alias (e.g. "kontrol" for @kontrol). Optional: the server
  // derives a deterministic one when absent and rejects collisions with a
  // 409 so the client can offer an explicit alternative.
  mentionAlias: z
    .string()
    .min(1)
    .max(48)
    .regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase letters, digits and dashes")
    .optional(),
});

export const McpToolCallRequest = z.object({
  serverId: ID,
  toolName: z.string(),
  arguments: z.record(z.string(), z.unknown()),
});

export const CreateDocumentRequest = z.object({
  chatId: ID,
  branchId: ID,
  title: z.string().min(1).max(300),
  format: z.enum(["design", "decision_record", "implementation_brief", "exact_edits", "custom"]).default("custom"),
  sourceMessageIds: z.array(ID).default([]),
  author: z.enum(["model", "user"]).default("user"),
  sections: z
    .array(
      z.object({
        id: ID.optional(),
        title: z.string(),
        text: z.string(),
        order: z.number().int().nonnegative().optional(),
      }),
    )
    .optional(),
});

export const ReviseDocumentRequest = z.object({
  baseRevision: z.number().int().nonnegative(),
  author: z.enum(["model", "user"]),
  sections: z.array(
    z.object({
      id: ID.optional(),
      title: z.string(),
      text: z.string(),
      order: z.number().int().nonnegative().optional(),
      supportingClaimIds: z.array(ID).default([]),
      referencedDecisionIds: z.array(ID).default([]),
    }),
  ),
  changeSummary: z.string().max(2000).optional(),
  editRecords: z.array(z.unknown()).optional(),
  scopedSectionIds: z.array(ID).optional(),
});

export const ExportDocumentRequest = z.object({
  format: z.enum(["markdown", "json"]),
  revision: z.coerce.number().int().positive().optional(),
  includeRawSources: z.coerce.boolean().default(false),
  includeCredentials: z.coerce.boolean().default(false),
});

export const EffortPreferenceRequest = z.object({
  scope: z.enum(["turn", "chat", "model", "user"]),
  chatId: ID.optional(),
  connectionId: ID.optional(),
  modelId: z.string().optional(),
  effort: EffortRequest.nullable(),
});

export const CompareRequest = z.object({
  parentMessageId: ID.nullable(),
  branchId: ID.nullable(),
  /** Optional originating user message ID whose frozen evidence/attachments should be preserved. */
  sourceMessageId: ID.optional(),
  text: z.string().min(1).max(100_000),
  connectionAId: ID,
  modelAId: z.string(),
  connectionBId: ID,
  modelBId: z.string(),
  effort: EffortRequest.optional(),
  detail: Detail.optional(),
  // §behavioral: one profile for BOTH comparison sides (same methodology).
  behavioralProfile: BehavioralProfileId.optional(),
  sourceScopeIds: z.array(ID).default([]),
  liveTools: z.boolean().default(false),
  idempotencyKey: IdempotencyKey,
});

export const SearchRequest = z.object({
  q: z.string().min(1).max(500),
  projectId: ID.optional(),
  chatId: ID.optional(),
  from: ISO.optional(),
  to: ISO.optional(),
  modelId: z.string().optional(),
  limit: z.number().int().positive().max(100).default(20),
});

export const PinRequest = z.object({
  scope: z.enum(["branch", "chat", "project"]),
  scopeId: ID,
  text: z.string().min(1).max(5000),
});

/** Audit phase 2: pin editing — text-only update, scope/scopeId immutable. */
export const PinUpdateRequest = z.object({
  text: z.string().min(1).max(5000),
});
export type PinUpdateRequest = z.infer<typeof PinUpdateRequest>;

export const GrantRequest = z.object({
  subjectKind: z.enum(["connection", "mcp_server"]),
  subjectId: ID,
  scope: z.enum(["chat", "project", "global", "turn"]),
  scopeId: ID,
  note: z.string().max(2000).optional(),
});

export const CreateProjectRequest = z.object({
  name: z.string().min(1).max(200),
  instructions: z.string().max(50_000).optional(),
  icon: z.string().max(32).nullable().optional(),
  color: z.string().max(32).nullable().optional(),
  defaultModelRefId: ID.nullable().optional(),
});

/** Named subagent role profile: a reusable child persona with its own
 * system prompt, model/effort override, tool allowlist and tool-round
 * budget. Roles NEVER widen authority — every field is intersected with
 * the parent's accepted ceilings at dispatch (§isolation). */
export const SubagentRoleProfile = z.object({
  id: z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9_-]*$/),
  name: z.string().min(1).max(80),
  description: z.string().max(300).default(""),
  systemPrompt: z.string().min(1).max(8_000),
  modelRefId: ID.nullable().default(null),
  effort: EffortRequest.nullable().default(null),
  allowedReadTools: z.array(z.string().min(1).max(200)).max(20).default([]),
  /** Bounded follow-up dispatch rounds after the child's first tool round
   * (total model dispatches = 1 + maxToolRounds). Hard-capped at 4. */
  maxToolRounds: z.number().int().min(0).max(4).default(1),
  behavioralProfile: BehavioralProfileId.nullable().default(null),
});
export type SubagentRoleProfile = z.infer<typeof SubagentRoleProfile>;

export const SubagentPreferences = z.object({
  enabledByDefault: z.boolean().default(false),
  modelRefId: ID.nullable().default(null),
  effort: EffortRequest.nullable().default(null),
  maxChildren: z.number().int().min(1).max(2).default(2),
  allowedReadTools: z.array(z.string()).max(20).default([]),
  crossProviderConsent: z.boolean().default(false),
  /** Owner-defined named roles (0–12). Empty registry = legacy behavior. */
  roles: z.array(SubagentRoleProfile).max(12).default([]),
});
export type SubagentPreferences = z.infer<typeof SubagentPreferences>;

export const ContextPreviewRequest = z.object({
  branchId: ID.nullable().optional(),
  expectedHeadMessageId: ID.nullable().optional(),
  text: z.string().max(100_000).default(""),
  attachmentIds: z.array(ID).default([]),
  imageSelections: z.array(TurnImageSelectionRef).max(12).default([]),
  sourceScopeIds: z.array(ID).default([]),
  modelRefId: ID.nullable().optional(),
  connectionId: ID.nullable().optional(),
  modelId: z.string().nullable().optional(),
  effort: EffortRequest.optional(),
  detail: Detail.optional(),
  workScope: WorkScope.default("chat"),
  // B1: write preset for preview parity — the preview describes the SAME
  // request the dispatch will accept (write scope only).
  writeFormat: WriteFormat.optional(),
  maxOutputTokens: z.number().int().min(256).max(128_000).nullable().optional(),
  // §behavioral: the SAME per-turn override the turn request accepts, so
  // preview and dispatch resolve the policy through the ONE mechanism and
  // can never disagree.
  behavioralProfile: BehavioralProfileId.optional(),
});
export type ContextPreviewRequest = z.infer<typeof ContextPreviewRequest>;

export const PromptPresetRequest = z.object({
  name: z.string().min(1).max(100),
  content: z.string().min(1).max(50_000),
});
export type PromptPresetRequest = z.infer<typeof PromptPresetRequest>;

export const BootstrapRequest = z.object({
  setupSecret: z.string().min(1),
  password: z.string().min(10).max(200),
});

export const LoginRequest = z.object({
  password: z.string().min(1).max(200),
});

export type SearchRequest = z.infer<typeof SearchRequest>;
export type CreateSourceRequest = z.infer<typeof CreateSourceRequest>;

export const CompactionApplyRequest = z.object({
  summaryText: z.string().min(1).max(20_000),
  coversThroughMessageId: ID,
  /** Target branch; defaults to the chat's active branch. Must belong to
   * the chat — compaction must not silently land on the wrong side. */
  branchId: ID.optional(),
});
export type CompactionApplyRequest = z.infer<typeof CompactionApplyRequest>;
