/**
 * Behavioral profile resolution (§behavioral 6): ONE resolution mechanism
 * used by BOTH preview and dispatch, so what the user sees and what a run
 * executes can never disagree.
 *
 * Resolution order (deterministic):
 *   1. Per-turn explicit selection (the turn request's `behavioralProfile`)
 *      — validated against the registry, never silently renamed.
 *   2. Owner-level default (settings.behavioral_profile).
 *   3. "default" profile (core doctrine only) — the documented behavior for
 *      conversations without any selection.
 *
 * Selection NEVER changes when the model/connection changes: profiles are
 * orthogonal to model identity by design. Live profile configuration is read
 * ONLY here, at acceptance/preview time; execution reads the frozen snapshot.
 */
import type Database from "better-sqlite3";
import {
  AcceptedBehavioralPolicy,
  BehavioralProfileId,
  type BehavioralProfileSelection,
} from "@noesis/contracts";
import {
  acceptedPolicyDigest,
  behavioralDigest,
  compileBehavioralPolicy,
  type InvestigationStage,
} from "@noesis/runtime";

export interface ResolvedBehavioralPolicy {
  /** The exact system-context text for this execution. */
  text: string;
  /** The immutable snapshot to freeze at acceptance. */
  accepted: AcceptedBehavioralPolicy;
  /** Frozen per-stage policies (investigation turns only). */
  stageTexts: Partial<Record<InvestigationStage, string>>;
}

/** The owner's persisted default profile, or "default" when unset. */
export function readOwnerDefaultProfile(db: Database.Database, userId: string): BehavioralProfileId {
  const row = db
    .prepare("SELECT behavioral_profile FROM settings WHERE user_id = ?")
    .get(userId) as { behavioral_profile?: string } | undefined;
  const raw = row?.behavioral_profile ?? "default";
  return BehavioralProfileId.safeParse(raw).success ? (raw as BehavioralProfileId) : "default";
}

/** Resolve the effective policy for a turn. Called at acceptance AND at
 * preview — never during execution (execution uses the frozen snapshot).
 *
 * `stages` freezes the per-stage investigation policies INTO the snapshot
 * at acceptance time (review P0: stage emphasis must be frozen, not
 * recomputed at dispatch). */
export function resolveBehavioralPolicy(
  db: Database.Database,
  userId: string,
  perTurn: BehavioralProfileSelection | null | undefined,
  stages?: readonly InvestigationStage[],
): ResolvedBehavioralPolicy {
  let profileId: BehavioralProfileId;
  let explicitlySelected = false;
  if (perTurn && BehavioralProfileId.safeParse(perTurn.profileId).success) {
    // Explicit selection = the caller SUPPLIED a selection — including an
    // explicit "default" pick (core doctrine only). Which profile was chosen
    // says nothing about how it was chosen (review correction).
    profileId = perTurn.profileId;
    explicitlySelected = true;
  } else {
    profileId = readOwnerDefaultProfile(db, userId);
  }
  const compiled = compileBehavioralPolicy({ profileId, explicitlySelected, stages });
  const stageTexts: Partial<Record<InvestigationStage, string>> = {};
  for (const sp of compiled.accepted.stagePolicies ?? []) {
    stageTexts[sp.stage] = sp.text;
  }
  return { text: compiled.text, accepted: compiled.accepted, stageTexts };
}

/** Snapshot integrity: the frozen text must hash to its stored digest. */
export function snapshotIntegrity(accepted: AcceptedBehavioralPolicy): boolean {
  return accepted.policyText !== undefined && behavioralDigest(accepted.policyText) === accepted.contentDigest;
}

/** Verify a stored snapshot against the current registry. A digest mismatch
 * after a registry bump means the accepted text would differ today; the run
 * still executes its frozen text — this check is observability, not a gate. */
export function snapshotMatchesRegistry(accepted: AcceptedBehavioralPolicy): boolean {
  return acceptedPolicyDigest(accepted) === accepted.contentDigest;
}
