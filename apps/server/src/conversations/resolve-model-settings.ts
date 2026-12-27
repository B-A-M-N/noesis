import type Database from "better-sqlite3";
import {
  ReasoningCapability,
  type ConnectionKind,
  type Detail,
  type EffortRequest,
  type EffortSelection,
  type WorkScope,
} from "@noesis/contracts";
import { resolveReasoning, toEffortSelection, classifyTask, type Resolution } from "@noesis/runtime";
import { newId } from "@noesis/sources/util";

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
  /** Current request text — feeds the deterministic Auto task classifier. */
  text?: string;
  /** Prior conversation turns included in context (Auto complexity signal). */
  historyTurns?: number;
  /**
   * True when `requestedEffort` came from a stored preference (inherited)
   * rather than an explicit per-turn choice. An inherited level that the
   * target model cannot apply degrades to supported Auto behavior for this
   * turn — preference preserved, visible explanation — while an EXPLICIT
   * incompatible level still fails before dispatch.
   */
  inherited?: boolean;
}

/**
 * One shared read for the stored reasoning-effort preference, used by turn
 * acceptance, continue, regenerate, compare and the Settings surface. Most
 * specific scope wins: chat → exact model (connection and model both match —
 * no wildcard via a missing ID) → user.
 *
 * Missing vs cleared vs set: only non-null canonical efforts are returned.
 * The legacy `settings.default_effort` column participates ONLY at the user
 * (owner-default) level and only when no canonical user-scope row exists at
 * all — an upgrade path that upgrades in one shared place. A canonical user
 * row (including the row written by the shared writer on every set/clear,
 * with the mirror kept coherent) always wins, so a legacy-only value
 * survives a restart through this same reader, and once any canonical write
 * happens the legacy value is superseded for good. Model and chat scopes
 * are independent of the legacy column.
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
  if (row) return row.effort as EffortRequest;
  // No chat/model/user canonical row matched at all: the legacy owner
  // default applies as the least-specific fallback (read at one shared
  // boundary, not ad hoc per caller). Chat/model independence is preserved
  // by the WHERE clause above — those scopes simply do not match for other
  // chats/models; the user-level legacy default is exactly what a plain
  // turn with no narrower preference should inherit. A canonical set or
  // clear (through the shared writer, which keeps the mirror coherent)
  // supersedes it permanently.
  const legacy = db
    .prepare("SELECT default_effort FROM settings WHERE user_id = ?")
    .get(input.userId) as { default_effort: string | null } | undefined;
  return (legacy?.default_effort as EffortRequest | null | undefined) ?? null;
}

/**
 * THE one writer for the owner-wide Default reasoning (user scope of the
 * canonical scoped preference store). Both API surfaces that can set or clear
 * it (`PUT /settings` `defaultEffort` and `PUT /effort-preference`
 * `{scope:"user"}`) call this so the canonical preference and the legacy
 * `settings.default_effort` mirror stay coherent on set AND clear, in one
 * transaction. `null` clears: the canonical row is removed and the mirror is
 * explicitly cleared, so a stale legacy value can never resurface in
 * Settings or in resolution.
 */
export function writeUserDefaultEffort(
  db: Database.Database,
  userId: string,
  effort: EffortRequest | null,
  now = new Date().toISOString(),
): void {
  const apply = db.transaction(() => {
    db.prepare("DELETE FROM effort_preferences WHERE user_id = ? AND scope = 'user'").run(userId);
    if (effort != null) {
      db.prepare(
        "INSERT INTO effort_preferences (id, user_id, scope, chat_id, connection_id, model_id, effort, updated_at) VALUES (?, ?, 'user', NULL, NULL, NULL, ?, ?)",
      ).run(newId("pref"), userId, effort, now);
    }
    db.prepare(
      "UPDATE settings SET default_effort = ?, updated_at = ? WHERE user_id = ?",
    ).run(effort, now, userId);
  });
  apply();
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
  // Inherited (preference-derived) selections degrade instead of failing;
  // explicit per-turn choices stay strict.
  const inheritedIncompatibleFallback = input.inherited === true;

  // Declared capability: enforce strictly for explicit levels — never
  // silently drop or raise them. An inherited incompatible level falls back
  // to the model's supported Auto behavior with a visible explanation.
  if (capability) {
    const resolution = resolveReasoning({
      capability,
      turnOverride: requested,
      workScope: input.workScope,
      detail: input.detail,
      task: classifyTask({
        text: input.text ?? "",
        workScope: input.workScope,
        evidenceInScope: input.evidenceInScope ?? false,
        historyTurns: input.historyTurns ?? 0,
      }),
      responseAllowance: effectiveAllowance,
    });

    if (requested !== "auto" && resolution.incompatible != null) {
      if (!inheritedIncompatibleFallback) {
        return {
          ok: false,
          code: "incompatible_effort",
          message: resolution.incompatible,
        };
      }
      // Inherited incompatibility: rerun Auto against this capability so the
      // turn proceeds with the model's supported behavior. The stored
      // preference is untouched.
      const autoResolution = resolveReasoning({
        capability,
        turnOverride: "auto",
        workScope: input.workScope,
        detail: input.detail,
        task: classifyTask({
          text: input.text ?? "",
          workScope: input.workScope,
          evidenceInScope: input.evidenceInScope ?? false,
          historyTurns: input.historyTurns ?? 0,
        }),
        responseAllowance: effectiveAllowance,
      });
      const autoSelection = toEffortSelection(autoResolution);
      if (autoSelection.wire && input.connectionKind === "chat_completions" && autoSelection.wire.field === "reasoning.effort") {
        autoSelection.wire = { field: "reasoning_effort", value: autoSelection.wire.value };
      }
      autoSelection.requested = requested;
      autoSelection.explanation = `Default reasoning "${requested}" is not supported by this model; using the model's supported automatic behavior for this turn. The saved preference is unchanged.`;
      return {
        ok: true,
        selection: autoSelection,
        resolution: autoResolution,
        capabilityDeclared: true,
        maxOutputTokens: effectiveAllowance,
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
      capability:
        requested === "off"
          ? { kind: "none" }
          : { kind: "enum", levels: ["low", "medium", "high", "max"], unverified: true },
      turnOverride: requested === "off" ? "auto" : "auto",
      workScope: input.workScope,
      detail: input.detail,
      task: classifyTask({
        text: input.text ?? "",
        workScope: input.workScope,
        evidenceInScope: input.evidenceInScope ?? false,
        historyTurns: input.historyTurns ?? 0,
      }),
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
    task: classifyTask({
      text: input.text ?? "",
      workScope: input.workScope,
      evidenceInScope: input.evidenceInScope ?? false,
      historyTurns: input.historyTurns ?? 0,
    }),
    responseAllowance: effectiveAllowance,
  });
  const selection = toEffortSelection(resolution);
  if (selection.wire && input.connectionKind === "chat_completions" && selection.wire.field === "reasoning.effort") {
    selection.wire = { field: "reasoning_effort", value: selection.wire.value };
  }
  // Informational only — NOT a fallback: no inherited preference was adapted,
  // so this must not render as a visible fallback notice in the UI. The
  // requested effort is forwarded unchanged.
  selection.explanation = "";
  return {
    ok: true,
    selection,
    resolution,
    capabilityDeclared: false,
    maxOutputTokens: effectiveAllowance,
  };
}
