import type { Effort, EffortRequest, ReasoningCapability, ReasoningWire } from "@noesis/contracts";

/**
 * Deterministic mapping from a requested effort level to the wire field/value
 * for a given capability description. Pure: same inputs always produce the
 * same serialized outbound fields.
 */
export function mapEffortToWire(
  capability: ReasoningCapability,
  requested: EffortRequest,
): { wire: ReasoningWire | null; incompatible: string | null } {
  if (capability.kind === "none") {
    if (requested === "auto") return { wire: null, incompatible: null };
    return {
      wire: null,
      incompatible: `This model does not support adjustable reasoning; "${requested}" cannot be applied.`,
    };
  }

  if (capability.kind === "fixed") {
    if (requested === "auto") return { wire: null, incompatible: null };
    return {
      wire: null,
      incompatible: `This model uses fixed reasoning effort; "${requested}" is not an available level.`,
    };
  }

  if (capability.kind === "enum") {
    const levels = capability.levels;
    if (requested === "auto") {
      // Auto resolves elsewhere; no wire commitment here.
      return { wire: null, incompatible: null };
    }
    if (!levels.includes(requested as Effort)) {
      return {
        wire: null,
        incompatible: `Level "${requested}" is not supported by this model (supported: ${levels.join(", ")}).`,
      };
    }
    return { wire: { field: "reasoning.effort", value: requested }, incompatible: null };
  }

  // numeric_budget
  if (requested === "auto") return { wire: null, incompatible: null };
  const preset = capability.presets.find((p) => p.effort === requested);
  if (!preset) {
    return {
      wire: null,
      incompatible: `Level "${requested}" has no preset for this model's numeric reasoning budget.`,
    };
  }
  if (preset.value < capability.min || preset.value > capability.max) {
    return {
      wire: null,
      incompatible: `Preset value ${preset.value} is outside this model's bounds (${capability.min}–${capability.max}).`,
    };
  }
  return { wire: { field: "reasoning.effort", value: preset.value }, incompatible: null };
}

/** Capability summary used by the UI to decide what to show. */
export function effortCapabilitiesFor(capability: ReasoningCapability): {
  selectable: EffortRequest[];
  fixedModel: boolean;
  native: boolean;
} {
  switch (capability.kind) {
    case "enum":
      return {
        selectable: ["auto", ...capability.levels.filter((l) => l !== "off"), "off"],
        fixedModel: false,
        native: true,
      };
    case "numeric_budget":
      return {
        selectable: ["auto", ...capability.presets.map((p) => p.effort)],
        fixedModel: false,
        native: true,
      };
    case "fixed":
      return { selectable: ["auto"], fixedModel: true, native: false };
    case "none":
      return { selectable: ["auto"], fixedModel: false, native: false };
  }
}
