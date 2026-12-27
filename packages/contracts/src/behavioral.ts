/**
 * Behavioral profiles (§behavioral): a provider-independent policy layer that
 * controls HOW models approach work. Noesis owns the methodology; the model
 * is a replaceable reasoning engine.
 *
 * Architecture (one concern per file, no god object):
 * - `behavioral.ts` (this file): the versioned CONTRACT — doctrine identity,
 *   module references, profile definitions, and the accepted snapshot shape.
 * - `packages/runtime/src/behavioral/`: doctrine text, module texts,
 *   profile→module composition, and policy compilation (rendering).
 *
 * Invariants:
 * - Profiles are INSPIRATIONS (engineering principles), never provider
 *   branding. Any supported model can execute any profile.
 * - Policy composes BEFORE provider serialization: the same composed policy
 *   reaches every adapter; adapters translate only native controls.
 * - A profile never grants tool permissions, overrides authorization, or
 *   replaces WorkScope/Detail/Reasoning semantics. It adjusts operating
 *   priorities WITHIN the selected work scope's methodology.
 * - Selection is frozen at acceptance: an accepted run executes against the
 *   exact policy snapshot accepted with the turn (AcceptedBehavioralPolicy),
 *   never a later live edit.
 */
import { z } from "zod";

/** Semantic version of a behavioral module or doctrine text. */
export const BehavioralVersion = z.string().regex(/^\d+\.\d+\.\d+$/);
export type BehavioralVersion = z.infer<typeof BehavioralVersion>;

/** Module identity references the registry; text lives in one place (runtime). */
export const BehavioralModuleId = z.enum([
  "task_decomposition",
  "research_grounding",
  "verification",
  "adversarial_critique",
  "technical_review",
  "implementation_planning",
  "deliverable_validation",
  "tool_discipline",
]);
export type BehavioralModuleId = z.infer<typeof BehavioralModuleId>;

/** Built-in profiles. Extensible, but composition is data, not code paths. */
export const BehavioralProfileId = z.enum([
  "default",
  "engineering_standard",
  "evidence_first",
  "adversarial_review",
  "implementation_delivery",
]);
export type BehavioralProfileId = z.infer<typeof BehavioralProfileId>;

/** Investigation stages with a behavioral emphasis (shared with compile). */
export const BehavioralStageId = z.enum([
  "frame",
  "checks",
  "evidence",
  "comparison",
  "critique",
  "synthesis",
  "edits",
]);
export type BehavioralStageId = z.infer<typeof BehavioralStageId>;

/** Frozen per-stage policy (investigation runs only). Each stage's text is
 * the EXACT bytes that stage received — reconstructed text can drift when
 * module definitions evolve, so stage emphasis is frozen verbatim too. */
export const BehavioralStagePolicy = z.object({
  stage: BehavioralStageId,
  /** Extra modules this stage emphasized (already in base are NOT repeated
   * at render time; they are recorded here for auditability). */
  moduleIds: z.array(BehavioralModuleId),
  /** The exact stage system-context text (doctrine + base + stage emphasis). */
  text: z.string().min(1),
  /** SHA-256 of `text` (lowercase hex). */
  digest: z.string().regex(/^[0-9a-f]{64}$/),
})
  .refine((s) => new Set(s.moduleIds).size === s.moduleIds.length, {
    message: "stage moduleIds must be unique",
  });
export type BehavioralStagePolicy = z.infer<typeof BehavioralStagePolicy>;

/** The compiled policy snapshot frozen at acceptance. Immutable by contract:
 * editing a profile later never retroactively alters accepted work.
 *
 * Immutability is enforced by content, not by recipe: `policyText` stores the
 * exact bytes the provider received. `moduleIds`/versions explain HOW it was
 * assembled; `contentDigest` verifies the stored text; `stagePolicies`
 * freeze investigation-stage variations. Execution renders from the stored
 * text — never from the (possibly edited) module registry. */
export const AcceptedBehavioralPolicy = z.object({
  /** Profile the turn resolved to ("default" when nothing was selected). */
  profileId: BehavioralProfileId,
  /** Whether the user explicitly selected it for this turn (vs inherited).
   * True whenever the caller supplied a selection — including an explicit
   * "default" pick — false only for owner-default inheritance. */
  explicitlySelected: z.boolean(),
  /** Registry version at acceptance (bumps when any module/doctrine changes). */
  registryVersion: BehavioralVersion,
  /** Doctrine version at acceptance. */
  doctrineVersion: BehavioralVersion,
  /** Profile definition version at acceptance. */
  profileVersion: BehavioralVersion,
  /** Exact module set the policy composes, deduplicated, in composition order. */
  moduleIds: z.array(BehavioralModuleId).max(8),
  /** Per-module versions at acceptance, mirroring the composition order. */
  moduleVersions: z.array(BehavioralVersion),
  /** The EXACT rendered policy text the provider received. Frozen verbatim —
   * the central immutability guarantee. Optional only to model legacy
   * pre-content-freeze snapshots; a MODERN snapshot (one carrying
   * `contentDigest`) with a missing `policyText` is base-tampered at the
   * execution boundary (verifyAcceptedPolicy). */
  policyText: z.string().min(1).optional(),
  /** SHA-256 of `policyText` (lowercase hex). */
  contentDigest: z.string().regex(/^[0-9a-f]{64}$/),
  /** Investigation runs only: one frozen policy per stage that received one. */
  stagePolicies: z.array(BehavioralStagePolicy).max(7).optional(),
})
  // Module list must be duplicate-free (composition order is meaningful).
  .refine((p) => new Set(p.moduleIds).size === p.moduleIds.length, {
    message: "moduleIds must be unique",
  })
  // Version arrays must mirror the composition order exactly.
  .refine((p) => p.moduleVersions.length === p.moduleIds.length, {
    message: "moduleVersions must mirror moduleIds",
  });
export type AcceptedBehavioralPolicy = z.infer<typeof AcceptedBehavioralPolicy>;

/** Per-turn selection as it arrives on the wire / persists as owner default. */
export const BehavioralProfileSelection = z.object({
  profileId: BehavioralProfileId,
});
export type BehavioralProfileSelection = z.infer<typeof BehavioralProfileSelection>;

/** Stage→module mapping for investigation pipelines. Composition happens in
 * the runtime compiler; this table documents the default emphasis and is
 * enforced by tests, not by runtime branching. */
export const STAGE_MODULE_EMPHASIS: Record<
  "frame" | "checks" | "evidence" | "comparison" | "critique" | "synthesis" | "edits",
  BehavioralModuleId[]
> = {
  frame: ["task_decomposition"],
  checks: ["task_decomposition", "verification"],
  evidence: ["research_grounding", "verification"],
  comparison: ["verification", "task_decomposition"],
  critique: ["adversarial_critique", "technical_review"],
  synthesis: ["verification", "deliverable_validation"],
  edits: ["implementation_planning", "technical_review"],
};
