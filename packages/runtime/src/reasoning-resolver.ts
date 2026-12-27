import type {
  Detail,
  Effort,
  EffortRequest,
  EffortSelection,
  ModelCapability,
  ReasoningCapability,
  WorkScope,
} from "@noesis/contracts";
import { mapEffortToWire } from "./wire.js";

export interface TaskCharacteristics {
  /** Direct extraction or simple restatement. */
  extraction?: boolean;
  /** Bounded explanation request. */
  explanation?: boolean;
  /** Multi-component design, evidence conflicts, architecture comparison, or explicit deep analysis. */
  complex?: boolean;
  /** The user explicitly asked for deep analysis or "think hard". */
  explicitDeep?: boolean;
  /** Explicit format or brevity instruction present in the request text. */
  explicitFormat?: boolean;
  /** Whether attached evidence or sources are in scope. */
  evidenceInScope?: boolean;
}

export interface ResolverInput {
  capability: ReasoningCapability;
  /** Explicit turn override from the composer, if any. */
  turnOverride?: EffortRequest;
  /** Per-chat-per-model preference. */
  chatPreference?: EffortRequest;
  /** Account-level model default. */
  accountDefault?: EffortRequest;
  workScope: WorkScope;
  detail: Detail;
  task: TaskCharacteristics;
  /** Response token headroom available for visible output. */
  responseAllowance: number;
  /** Maximum reasoning tokens the provider accounting would allow. */
  reasoningAllowance?: number | null;
}

export interface Resolution {
  requested: EffortRequest;
  effective: Effort | null;
  wire: { field: string; value: string | number | boolean } | null;
  explanation: string;
  capabilityKind: ReasoningCapability["kind"];
  fixedModel: boolean;
  incompatible: string | null;
  responseTokens: number;
  reasoningTokens: number | null;
  /** Total output budget to serialize on the wire when reasoning shares the
   * provider's output ceiling: visible target + reasoning budget, clamped
   * to the response allowance. Equals responseTokens when no reasoning
   * budget applies. */
  wireMaxOutputTokens: number;
  /** Whether the Auto decision was overridden by an explicit choice. */
  autoResolved: boolean;
  /** Detail guidance actually applied after user-format precedence. */
  effectiveDetail: Detail;
  detailOverriddenByUser: boolean;
}

const DETAIL_TOKEN_TARGETS: Record<Detail, number> = {
  // Visible-answer targets. Reasoning budgets are separate (see
  // REASONING_TOKEN_TARGETS): elevated effort must EXPAND the total output
  // ceiling, never cannibalize prose into a 1,024-token cap.
  brief: 1024,
  standard: 2560,
  comprehensive: 8192,
  adaptive: 3072,
};

/**
 * Reasoning budget targets by effort level. On providers where reasoning
 * shares the output ceiling (Anthropic thinking, OpenAI reasoning models)
 * this many tokens of the total output budget belong to deliberation; the
 * visible answer target is preserved IN ADDITION via wireMaxOutputTokens.
 */
const REASONING_TOKEN_TARGETS: Record<"low" | "medium" | "high" | "max", number> = {
  low: 1024,
  medium: 4096,
  high: 10_240,
  max: 24_576,
};

function clampTokens(n: number, max: number): number {
  return Math.max(256, Math.min(max, Math.round(n)));
}

/**
 * Deterministic Auto baseline. Pure function of its inputs; no clock, no
 * randomness, no network. Explicit selections always take precedence.
 */
export function resolveReasoning(input: ResolverInput): Resolution {
  const { capability, task } = input;
  const requested = input.turnOverride ?? input.chatPreference ?? input.accountDefault ?? "auto";
  const explicit = requested !== "auto";

  let effective: Effort | null = null;
  let explanation = "";
  let autoResolved = false;

  if (!explicit) {
    autoResolved = true;
    if (capability.kind === "none" || capability.kind === "fixed") {
      effective = null;
      explanation =
        capability.kind === "fixed"
          ? "This model uses fixed reasoning effort; no level was selected."
          : "This model has no adjustable reasoning; answering directly.";
    } else if (capability.kind === "enum" && capability.unverified === true) {
      // Unverified capability (audit effort): Auto may NOT synthesize a
      // level that looks like a confirmed native choice. With no wire field
      // sent, the effective level must stay null so the stored message and
      // UI say "provider default (unverified)" instead of "medium".
      effective = null;
      explanation = "Model reasoning capability is unverified; using provider default.";
    } else if (capability.kind === "enum") {
      const levels = capability.levels;
      if (task.extraction) {
        effective = pickByOrder(levels, ["low", "medium", "high", "max"]);
        explanation = "Auto chose low: the request is direct extraction or restatement.";
      } else if (task.complex || task.explicitDeep || task.evidenceInScope) {
        // Highest = lowest under a high-first order.
        effective = pickByOrder(levels, ["high", "max", "medium", "low"]);
        explanation = "Auto chose high: the task involves complex design, conflicting evidence, or explicit deep analysis.";
      } else {
        effective = pickByOrder(levels, ["medium", "low", "high", "max"]);
        explanation = "Auto chose medium: the request is a bounded explanation.";
      }
      if (effective && !levels.includes(effective)) effective = levels[0] ?? null;
    } else {
      // numeric_budget: use the preset matching the auto target, else middle.
      const target: Effort = task.extraction ? "low" : task.complex || task.explicitDeep ? "high" : "medium";
      const preset = capability.presets.find((p) => p.effort === target) ?? capability.presets[Math.floor(capability.presets.length / 2)];
      effective = preset?.effort ?? null;
      explanation = `Auto chose ${target} via the model's numeric reasoning presets.`;
    }
  } else {
    if (capability.kind === "none" || capability.kind === "fixed") {
      effective = null;
    } else if (capability.kind === "enum") {
      if (capability.levels.includes(requested as Effort)) {
        effective = requested as Effort;
      } else {
        effective = null;
      }
    } else {
      const preset = capability.presets.find((p) => p.effort === requested);
      effective = preset?.effort ?? null;
    }
  }

  const mapped = effective ? mapEffortToWire(capability, effective) : { wire: null, incompatible: null };
  const incompatible =
    explicit && effective === null
      ? describeIncompatibility(capability, requested)
      : mapped.incompatible;

  const detailOverriddenByUser = Boolean(task.explicitFormat);
  // Both branches returned input.detail — the user override flag is
  // reported for downstream UI, but there is nothing to switch here.
  const effectiveDetail: Detail = input.detail;
  let responseTokens = DETAIL_TOKEN_TARGETS[input.detail] ?? 3072;
  if (input.detail === "adaptive") {
    if (task.extraction) responseTokens = 1024;
    else if (task.complex || task.explicitDeep) responseTokens = 8192;
    else responseTokens = 3072;
  }
  // Elevated effort scales the VISIBLE answer up (never down): at least
  // 1.5× floor 4096 for high, at least 2× floor 8192 for max — unless the
  // user pinned the format/brevity themselves, in which case their explicit
  // constraint wins over the scaling heuristic.
  if (!detailOverriddenByUser && input.detail !== "brief") {
    if (effective === "high") responseTokens = Math.max(Math.round(responseTokens * 1.5), 4096);
    else if (effective === "max") responseTokens = Math.max(responseTokens * 2, 8192);
  }
  responseTokens = clampTokens(Math.min(responseTokens, input.responseAllowance), input.responseAllowance);

  // Deterministic reasoning budget per effort level, clamped to any
  // declared reasoning allowance. Numeric-budget capabilities express the
  // budget in the model's own unit through the wire preset value instead.
  const reasoningTokens = (() => {
    if (effective == null || effective === "off") return null;
    if (capability.kind === "numeric_budget") {
      const preset = capability.presets.find((p) => p.effort === effective);
      if (preset && Number.isFinite(preset.value) && preset.value > 0) return preset.value;
    }
    const target = REASONING_TOKEN_TARGETS[effective];
    return input.reasoningAllowance != null ? Math.min(input.reasoningAllowance, target) : target;
  })();

  // Total output budget the wire carries when reasoning shares the output
  // ceiling: visible target + reasoning, never above the model's response
  // allowance. Without a reasoning budget the wire carries the visible
  // target unchanged.
  const wireMaxOutputTokens =
    reasoningTokens != null
      ? Math.min(input.responseAllowance, responseTokens + reasoningTokens)
      : responseTokens;

  return {
    requested,
    effective,
    wire: mapped.wire,
    explanation: explanation || (effective ? `Using ${effective} reasoning as requested.` : "No reasoning level applied."),
    capabilityKind: capability.kind,
    fixedModel: capability.kind === "fixed",
    incompatible,
    responseTokens,
    reasoningTokens,
    wireMaxOutputTokens,
    autoResolved,
    effectiveDetail,
    detailOverriddenByUser,
  };
}

/** First level from `order` that the model supports; null when none match. */
function pickByOrder(levels: Effort[], order: Effort[]): Effort | null {
  for (const candidate of order) {
    if (levels.includes(candidate)) return candidate;
  }
  return null;
}

function describeIncompatibility(capability: ReasoningCapability, requested: EffortRequest): string {
  switch (capability.kind) {
    case "none":
      return `This model does not support adjustable reasoning; "${requested}" cannot be applied.`;
    case "fixed":
      return `This model uses fixed reasoning effort; "${requested}" is not an available level.`;
    case "enum":
      return `Level "${requested}" is not supported by this model (supported: ${capability.levels.join(", ")}).`;
    case "numeric_budget":
      return `Level "${requested}" has no preset for this model's numeric reasoning budget.`;
  }
}

/** Convert a Resolution into the contracts EffortSelection shape. */
export function toEffortSelection(resolution: Resolution): EffortSelection {
  return {
    requested: resolution.requested,
    effective: resolution.effective,
    wire: resolution.wire,
    explanation: resolution.explanation,
    capabilityKind: resolution.capabilityKind,
    fixedModel: resolution.fixedModel,
    incompatible: resolution.incompatible,
    responseTokens: resolution.responseTokens,
    reasoningTokens: resolution.reasoningTokens,
    wireMaxOutputTokens: resolution.wireMaxOutputTokens,
  };
}

/** Convenience: resolve against a full ModelCapability record. */
export function resolveForModel(
  model: ModelCapability,
  input: Omit<ResolverInput, "capability">,
): Resolution {
  return resolveReasoning({ ...input, capability: model.reasoning });
}
