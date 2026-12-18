import type { Effort, ReasoningCapability, ReasoningWire } from "@noesis/contracts";

/**
 * Deterministic mapping from an effective effort level to the wire
 * field/value for a given capability. Re-exported semantics: the runtime
 * resolver owns precedence; this owns serialization only.
 */
export function mapEffortToWire(
  capability: ReasoningCapability,
  effective: Effort,
): { wire: ReasoningWire | null; incompatible: string | null } {
  if (capability.kind === "none") {
    return { wire: null, incompatible: "This model does not support adjustable reasoning." };
  }
  if (capability.kind === "fixed") {
    return { wire: null, incompatible: "This model uses fixed reasoning effort." };
  }
  if (capability.kind === "enum") {
    if (!capability.levels.includes(effective)) {
      return { wire: null, incompatible: `Level "${effective}" is not supported (supported: ${capability.levels.join(", ")}).` };
    }
    if (effective === "off") return { wire: { field: "reasoning.effort", value: "none" }, incompatible: null };
    return { wire: { field: "reasoning.effort", value: effective }, incompatible: null };
  }
  const preset = capability.presets.find((p) => p.effort === effective);
  if (!preset) {
    return { wire: null, incompatible: `Level "${effective}" has no preset for this model's numeric reasoning budget.` };
  }
  if (preset.value < capability.min || preset.value > capability.max) {
    return { wire: null, incompatible: `Preset value ${preset.value} is outside bounds (${capability.min}–${capability.max}).` };
  }
  return { wire: { field: "reasoning.effort", value: preset.value }, incompatible: null };
}
