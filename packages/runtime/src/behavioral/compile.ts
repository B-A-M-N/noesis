/**
 * Behavioral policy compiler (§behavioral: composition + rendering).
 *
 * Composition order (deterministic):
 *   1. Core Doctrine — always, first.
 *   2. Profile modules — deduplicated, in the profile's priority order.
 *   3. Stage emphasis (investigation only) — stage-relevant modules that are
 *      NOT already composed by the profile are appended here, so a stage
 *      always carries its methodology regardless of profile choice. Modules
 *      already present are never injected twice.
 *
 * The output is provider-neutral TEXT. Adapters never see or reinterpret
 * policy: composition happens before provider serialization, and the same
 * composed policy reaches every adapter.
 */
import { createHash } from "node:crypto";
import type { AcceptedBehavioralPolicy, BehavioralProfileId } from "@noesis/contracts";
import { STAGE_MODULE_EMPHASIS } from "@noesis/contracts";
import { CORE_DOCTRINE, DOCTRINE_VERSION } from "./doctrine.js";
import { BEHAVIORAL_MODULES, BEHAVIORAL_REGISTRY_VERSION } from "./modules.js";
import { BEHAVIORAL_PROFILES } from "./profiles.js";

export type InvestigationStage = keyof typeof STAGE_MODULE_EMPHASIS;

/** Every behavioral stage, in canonical order. Investigation acceptance
 * freezes one policy per stage in this list. */
export const INVESTIGATION_STAGES: readonly InvestigationStage[] = [
  "frame",
  "checks",
  "evidence",
  "comparison",
  "critique",
  "synthesis",
  "edits",
];

export interface CompileBehavioralPolicyInput {
  /** Resolved profile id ("default" when nothing selected). */
  profileId: BehavioralProfileId;
  /** Whether the user explicitly selected it (vs owner-default inheritance).
   * True whenever the caller supplied a selection — including an explicit
   * "default" pick — false only for owner-default inheritance. */
  explicitlySelected: boolean;
  /** Freeze stage policies for these investigation stages (chat turns: omit).
   * Each entry becomes a verbatim-frozen entry on the accepted snapshot. */
  stages?: readonly InvestigationStage[];
}

export interface CompiledBehavioralPolicy {
  /** The exact text injected into system context. */
  text: string;
  /** Immutable snapshot identifying what governed this execution. */
  accepted: AcceptedBehavioralPolicy;
}

/** Deduplicate preserving first occurrence. */
function dedupe(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** SHA-256 hex of the rendered text — the accepted snapshot's contentDigest. */
export function behavioralDigest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Render the module blocks (no doctrine). Exported for tests. */
export function renderModules(ids: readonly string[]): string {
  return ids
    .map((id) => {
      const mod = BEHAVIORAL_MODULES[id as keyof typeof BEHAVIORAL_MODULES];
      return mod ? mod.text : "";
    })
    .filter((t) => t.length > 0)
    .join("\n\n");
}

/** Render the policy text for one base+extra module composition. Shared by
 * the base compile and every stage compile so the shape stays identical. */
function renderPolicyText(profileId: BehavioralProfileId, moduleIds: readonly string[]): string {
  const profile = BEHAVIORAL_PROFILES[profileId] ?? BEHAVIORAL_PROFILES["default"];
  const moduleBlock = renderModules(moduleIds);
  const sections = [CORE_DOCTRINE];
  if (moduleBlock) sections.push(`Operating priorities (${profile.id} profile):`, moduleBlock);
  return sections.join("\n\n");
}

/** Compose the base policy (and, for investigation turns, one frozen policy
 * per requested stage). The base text and every stage text are stored
 * VERBATIM on the snapshot — the immutability guarantee is content-based. */
export function compileBehavioralPolicy(
  input: CompileBehavioralPolicyInput,
): CompiledBehavioralPolicy {
  const profile = BEHAVIORAL_PROFILES[input.profileId] ?? BEHAVIORAL_PROFILES["default"];
  const base = profile.doctrineOnly ? [] : [...profile.moduleIds];
  const moduleIds = dedupe(base);

  const text = renderPolicyText(profile.id, moduleIds);
  const moduleVersions = moduleIds.map((id) => BEHAVIORAL_MODULES[id as keyof typeof BEHAVIORAL_MODULES].version);

  const stagePolicies: AcceptedBehavioralPolicy["stagePolicies"] = (input.stages ?? []).map(
    (stage) => {
      // Stage emphasis appends only modules NOT already in the base set —
      // dedup keeps a module from being injected twice in one stage request.
      const stageExtra = STAGE_MODULE_EMPHASIS[stage].filter((id) => !moduleIds.includes(id));
      const stageModuleIds = dedupe([...moduleIds, ...stageExtra]);
      const stageText = renderPolicyText(profile.id, stageModuleIds);
      return {
        stage,
        moduleIds: stageExtra as AcceptedBehavioralPolicy["moduleIds"],
        text: stageText,
        digest: behavioralDigest(stageText),
      };
    },
  );

  const accepted: AcceptedBehavioralPolicy = {
    profileId: profile.id,
    explicitlySelected: input.explicitlySelected,
    registryVersion: BEHAVIORAL_REGISTRY_VERSION,
    doctrineVersion: DOCTRINE_VERSION,
    profileVersion: profile.version,
    moduleIds: moduleIds as AcceptedBehavioralPolicy["moduleIds"],
    moduleVersions,
    policyText: text,
    contentDigest: behavioralDigest(text),
    ...(stagePolicies.length > 0 ? { stagePolicies } : {}),
  };
  return { text, accepted };
}

/** Snapshot INTEGRITY: verify the stored text hashes to its stored digest.
 * Registry-independent — valid forever, by construction. */
export function verifyPolicyIntegrity(accepted: AcceptedBehavioralPolicy): boolean {
  // A snapshot stripped of its frozen text cannot verify (the caller treats
  // a missing text + present digest as base-tampered).
  return accepted.policyText !== undefined && behavioralDigest(accepted.policyText) === accepted.contentDigest;
}

/** Current-registry DRIFT check: recompose from the accepted module set and
 * the CURRENT doctrine/module definitions. Compare the result with the
 * frozen digest to detect drift — observability, never a gate: the run
 * still executes its frozen `policyText`. Stage digests are verified
 * separately by `stagePolicyIntegrity`. */
export function acceptedPolicyDigest(accepted: AcceptedBehavioralPolicy): string {
  const text = renderPolicyText(accepted.profileId, accepted.moduleIds);
  return behavioralDigest(text);
}

/** Per-stage integrity for investigation snapshots: every frozen stage text
 * must hash to its own digest. */
export function stagePolicyIntegrity(accepted: AcceptedBehavioralPolicy): boolean {
  return (accepted.stagePolicies ?? []).every((sp) => behavioralDigest(sp.text) === sp.digest);
}

/** The exact policy TEXT a stored snapshot identified at acceptance.
 * Immutability by content: the text itself is frozen on the snapshot, so
 * execution NEVER re-renders from the (possibly edited) module registry.
 * The function remains for legacy snapshots predating `policyText`, which
 * store only the recipe. */
export function reconstructBehavioralText(accepted: AcceptedBehavioralPolicy): string {
  return accepted.policyText ?? renderPolicyText(accepted.profileId, accepted.moduleIds);
}

export interface BehavioralIntegrityResult {
  /** All frozen texts (base + every stage) hash to their stored digests. */
  intact: boolean;
  /** Which frozen text failed, for run metadata. Null when intact. */
  tampered: "base" | "stage" | null;
  /** Stage id when `tampered === "stage"`. */
  tamperedStage: string | null;
  /** Informational registry drift: recomposing the accepted module set
   * from CURRENT definitions no longer reproduces the frozen digest. A
   * legitimate registry change must NOT invalidate an intact snapshot —
   * this only reports that the live definitions have moved on. */
  registryDrift: boolean;
}

/** Execution-boundary verification (review P1 acceptance audit): the
 * executors call this instead of trusting a structurally-valid snapshot.
 * Base text AND every frozen stage text are hash-verified; a corrupted
 * snapshot is rejected rather than executed. Registry drift is computed
 * separately and is purely informational. */
export function verifyAcceptedPolicy(accepted: AcceptedBehavioralPolicy): BehavioralIntegrityResult {
  if (accepted.contentDigest !== undefined) {
    // Modern snapshot: the frozen base digest is the acceptance authority.
    // A snapshot stripped of `policyText` (e.g. tampered DB row) has nothing
    // to verify the frozen content against and must NOT pass as intact.
    if (accepted.policyText === undefined || !verifyPolicyIntegrity(accepted)) {
      return { intact: false, tampered: "base", tamperedStage: null, registryDrift: false };
    }
  }
  const stages = accepted.stagePolicies ?? [];
  for (const sp of stages) {
    if (behavioralDigest(sp.text) !== sp.digest) {
      return { intact: false, tampered: "stage", tamperedStage: sp.stage, registryDrift: false };
    }
  }
  // Registry drift (review round 2): recompose from the accepted module set
  // plus each stage's emphasized set using CURRENT definitions, and compare
  // against every frozen digest. A change to ANY module — base or
  // stage-emphasis — reports drift; the frozen snapshot itself stays intact
  // and executable either way (drift is informational).
  let registryDrift = false;
  if (accepted.contentDigest !== undefined) {
    const currentBase = behavioralDigest(renderPolicyText(accepted.profileId, accepted.moduleIds));
    if (currentBase !== accepted.contentDigest) {
      registryDrift = true;
    } else {
      for (const sp of stages) {
        // Recompose the stage's full set: base modules (minus those the stage
        // render already covered) + the stage's emphasized extras — mirroring
        // the acceptance-time composition in compileBehavioralPolicy.
        const stageModuleIds = dedupe([...accepted.moduleIds, ...sp.moduleIds]);
        if (behavioralDigest(renderPolicyText(accepted.profileId, stageModuleIds)) !== sp.digest) {
          registryDrift = true;
          break;
        }
      }
    }
  }
  return { intact: true, tampered: null, tamperedStage: null, registryDrift };
}

/** Gate for executors: returns the frozen text after verifying integrity,
 * or null when the snapshot is corrupted (caller treats it as a rejected
 * run input — never silently executes tampered instructions). Legacy
 * snapshots without `policyText` fall back to the recipe render (pre-
 * content-freeze acceptance era) and skip base verification. */
export function frozenPolicyTextForExecution(accepted: AcceptedBehavioralPolicy): string | null {
  const verification = verifyAcceptedPolicy(accepted);
  if (!verification.intact) return null;
  return reconstructBehavioralText(accepted);
}

export { CORE_DOCTRINE, DOCTRINE_VERSION, BEHAVIORAL_REGISTRY_VERSION };
