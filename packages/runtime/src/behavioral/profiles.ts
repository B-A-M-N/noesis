/**
 * Built-in behavioral profiles (§behavioral C): named compositions of
 * modules. A profile adjusts operating priorities WITHIN the selected work
 * scope's methodology — it never replaces WorkScope, Detail, Reasoning, or
 * authorization.
 *
 * Profile names describe engineering emphasis, not model brands. Any
 * supported provider can execute any profile.
 */
import type { BehavioralModuleId, BehavioralProfileId } from "@noesis/contracts";
import { BEHAVIORAL_MODULES } from "./modules.js";

export interface BehavioralProfile {
  id: BehavioralProfileId;
  version: string;
  /** One-line emphasis; shown in selectors and run details. */
  summary: string;
  /** Modules composed, in priority order. Deduplicated at compile time. */
  moduleIds: readonly BehavioralModuleId[];
  /** The "default" profile adds no extra modules: the Core Doctrine alone
   * is the documented behavior for conversations without an explicit
   * selection (backward compatible). */
  readonly doctrineOnly?: boolean;
}

export const BEHAVIORAL_PROFILES: Record<BehavioralProfileId, BehavioralProfile> = {
  default: {
    id: "default",
    version: "1.0.0",
    summary: "Core doctrine only — the baseline engineering methodology.",
    moduleIds: [],
    doctrineOnly: true,
  },
  engineering_standard: {
    id: "engineering_standard",
    version: "1.0.0",
    summary: "Balanced engineering methodology: decomposition, verification, review.",
    moduleIds: ["task_decomposition", "verification", "technical_review"],
  },
  evidence_first: {
    id: "evidence_first",
    version: "1.0.0",
    summary: "Research, grounding, and verification before conclusions.",
    moduleIds: ["research_grounding", "verification", "tool_discipline"],
  },
  adversarial_review: {
    id: "adversarial_review",
    version: "1.0.0",
    summary: "Independent challenge and technical scrutiny.",
    moduleIds: ["adversarial_critique", "technical_review", "verification"],
  },
  implementation_delivery: {
    id: "implementation_delivery",
    version: "1.0.0",
    summary: "Dependency-aware plans and deliverable validation.",
    moduleIds: ["implementation_planning", "task_decomposition", "deliverable_validation"],
  },
};

/** Profile → module list with ids resolved and validated. Used by the
 * compiler and by the settings UI. */
export function profileModules(profileId: BehavioralProfileId): BehavioralModuleId[] {
  return [...BEHAVIORAL_PROFILES[profileId].moduleIds];
}

/** Validate that every profile module id exists in the registry. Exported
 * for tests; cheap enough to also assert at compile time in dev. */
export function validateProfiles(): string[] {
  const errors: string[] = [];
  for (const profile of Object.values(BEHAVIORAL_PROFILES)) {
    for (const id of profile.moduleIds) {
      if (!BEHAVIORAL_MODULES[id]) errors.push(`${profile.id}: unknown module ${id}`);
    }
  }
  return errors;
}
