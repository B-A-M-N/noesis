import type Database from "better-sqlite3";
import {
  ReasoningCapability,
  type ConnectionKind,
  type Detail,
  type EffortRequest,
  type EffortSelection,
  type WorkScope,
} from "@noesis/contracts";
import { resolveReasoning, toEffortSelection, type Resolution } from "@noesis/runtime";

export interface CatalogModelRow {
  id: string;
  connection_id: string;
  model_id: string;
  context_tokens: number | null;
  max_output_tokens: number | null;
  reasoning_json: string | null;
  tools: number | null;
  vision: number | null;
  structured_output: number | null;
}

export interface ResolveModelEffortInput {
  db: Database.Database;
  connectionId: string | null;
  modelId: string | null;
  connectionKind?: ConnectionKind;
  requestedEffort?: EffortRequest;
  detail: Detail;
  workScope: WorkScope;
  responseAllowance?: number | null;
  evidenceInScope?: boolean;
}

/**
 * One shared read for the stored reasoning-effort preference, used by turn
 * acceptance, continue and regenerate. Most specific scope wins:
 * chat → exact model (connection and model both match — no wildcard via a
 * missing ID) → user. Only non-null efforts are returned; a cleared
 * preference contributes nothing and resolution falls through to the adapter
 * default. Callers still apply frozen per-turn intent first.
 */
export function lookupEffortPreference(
  db: Database.Database,
  input: { userId: string; chatId: string | null; connectionId: string | null; modelId: string | null },
): EffortRequest | null {
  const row = db
    .prepare(
      `WITH ranked AS (
         SELECT scope, effort, ROW_NUMBER() OVER (
           PARTITION BY scope ORDER BY updated_at DESC, rowid DESC
         ) AS rn
         FROM effort_preferences
         WHERE user_id = ? AND (
           (scope = 'chat' AND chat_id = ?)
           OR (scope = 'model' AND connection_id = ? AND model_id = ?)
           OR scope = 'user'
         )
       )
       SELECT effort FROM ranked WHERE rn = 1 AND effort IS NOT NULL
       ORDER BY CASE scope WHEN 'chat' THEN 0 WHEN 'model' THEN 1 ELSE 2 END
       LIMIT 1`,
    )
    .get(input.userId, input.chatId, input.connectionId, input.modelId) as
    | { effort: string }
    | undefined;
  return row ? (row.effort as EffortRequest) : null;
}

export type ResolveModelEffortResult =
  | {
      ok: true;
      selection: EffortSelection;
      resolution: Resolution;
      capabilityDeclared: boolean;
      maxOutputTokens: number;
    }
  | {
      ok: false;
      code: "incompatible_effort";
      message: string;
    };

/**
 * Single authoritative capability & effort resolver backed by the `models`
 * catalog table (§2.2). Shared by turn acceptance, preview, parent dispatch,
 * and independent child subagent resolution.
 */
export function resolveModelEffort(input: ResolveModelEffortInput): ResolveModelEffortResult {
  const row =
    input.connectionId && input.modelId
      ? (input.db
          .prepare(
            "SELECT id, connection_id, model_id, context_tokens, max_output_tokens, reasoning_json, tools, vision, structured_output FROM models WHERE connection_id = ? AND model_id = ?",
          )
          .get(input.connectionId, input.modelId) as CatalogModelRow | undefined)
      : undefined;

  const modelMaxOut = row?.max_output_tokens ?? 4096;
  const effectiveAllowance =
    input.responseAllowance != null
      ? Math.min(input.responseAllowance, modelMaxOut)
      : modelMaxOut;

  let capability: ReasoningCapability | null = null;
  if (row?.reasoning_json) {
    try {
      const parsed = ReasoningCapability.safeParse(JSON.parse(row.reasoning_json));
      if (parsed.success) capability = parsed.data;
    } catch {
      // malformed stored JSON treated as unknown
    }
  }

  const requested = input.requestedEffort ?? "auto";

  // Declared capability: enforce strictly — never silently drop or raise an explicit level.
  if (capability) {
    const resolution = resolveReasoning({
      capability,
      turnOverride: requested,
      workScope: input.workScope,
      detail: input.detail,
      task: {
        extraction: false,
        explanation: false,
        complex: input.workScope !== "chat",
        explicitDeep: false,
        evidenceInScope: input.evidenceInScope ?? false,
      },
      responseAllowance: effectiveAllowance,
    });

    if (requested !== "auto" && resolution.incompatible != null) {
      return {
        ok: false,
        code: "incompatible_effort",
        message: resolution.incompatible,
      };
    }

    const selection = toEffortSelection(resolution);
    // Normalize wire field for protocol family when wire is present.
    if (selection.wire && input.connectionKind === "chat_completions" && selection.wire.field === "reasoning.effort") {
      selection.wire = { field: "reasoning_effort", value: selection.wire.value };
    }
    return {
      ok: true,
      selection,
      resolution,
      capabilityDeclared: true,
      maxOutputTokens: effectiveAllowance,
    };
  }

  // Unknown capability: Auto permits ordinary default chat (effective baseline
  // without transmitting a fabricated wire field on an unverified model).
  if (requested === "auto" || requested === "off") {
    const resolution = resolveReasoning({
      capability: requested === "off" ? { kind: "none" } : { kind: "enum", levels: ["low", "medium", "high", "max"] },
      turnOverride: requested === "off" ? "auto" : "auto",
      workScope: input.workScope,
      detail: input.detail,
      task: { complex: input.workScope !== "chat", evidenceInScope: input.evidenceInScope ?? false },
      responseAllowance: effectiveAllowance,
    });
    const sel = toEffortSelection(resolution);
    return {
      ok: true,
      selection: {
        ...sel,
        requested,
        wire: null, // Never fabricate a wire parameter on an unverified model
        explanation:
          requested === "off"
            ? "Reasoning disabled by request."
            : "Model reasoning capability is unverified; using provider default.",
      },
      resolution,
      capabilityDeclared: false,
      maxOutputTokens: effectiveAllowance,
    };
  }

  // Explicit level on an unverified model: forward transparently without dropping.
  const resolution = resolveReasoning({
    capability: { kind: "enum", levels: ["low", "medium", "high", "max"] },
    turnOverride: requested,
    workScope: input.workScope,
    detail: input.detail,
    task: { complex: input.workScope !== "chat", evidenceInScope: input.evidenceInScope ?? false },
    responseAllowance: effectiveAllowance,
  });
  const selection = toEffortSelection(resolution);
  if (selection.wire && input.connectionKind === "chat_completions" && selection.wire.field === "reasoning.effort") {
    selection.wire = { field: "reasoning_effort", value: selection.wire.value };
  }
  selection.explanation = `Model reasoning capability is unverified; forwarding requested ${requested} effort.`;
  return {
    ok: true,
    selection,
    resolution,
    capabilityDeclared: false,
    maxOutputTokens: effectiveAllowance,
  };
}
