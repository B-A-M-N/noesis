import { useCallback, useEffect, useRef, useState } from "react";
import type { ComposerSubmitPayload, ComposerSubmitResult } from "../../shared/types.js";

// §6: the owning definitions live in shared/types.ts; re-exported for
// in-feature consumers so imports stay local.
export type { ComposerSubmitPayload, ComposerSubmitResult };

function newIdempotencyKey(): string {
  return `turn_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Owns per-intent idempotency key retention across uncertain retries and
 * binds lazy null -> real branch transitions without reusing keys across
 * genuinely different branches or edited intents.
 */
export function useSubmitIntent(branchId: string | null | undefined, projectId: string | null | undefined) {
  const [submitPending, setSubmitPending] = useState(false);
  const pendingKeyRef = useRef<{ baseSnapshot: string; boundBranchId: string | null; key: string } | null>(null);
  const prevBranchRef = useRef<string | null | undefined>(branchId);

  useEffect(() => {
    const prev = prevBranchRef.current;
    prevBranchRef.current = branchId;
    if (prev != null && prev !== branchId) {
      pendingKeyRef.current = null;
    }
  }, [branchId, projectId]);

  const bindLazyTransition = useCallback(
    (prevBranch: string | null | undefined, nextBranch: string | null | undefined) => {
      if (prevBranch == null && nextBranch != null && pendingKeyRef.current?.boundBranchId === null) {
        pendingKeyRef.current.boundBranchId = nextBranch;
        return true;
      }
      return false;
    },
    [],
  );

  const resolveKey = useCallback(
    (baseSnapshot: string): string => {
      const currentBranch = branchId ?? null;
      const canReuse = Boolean(
        pendingKeyRef.current &&
          pendingKeyRef.current.baseSnapshot === baseSnapshot &&
          (pendingKeyRef.current.boundBranchId === null || pendingKeyRef.current.boundBranchId === currentBranch),
      );
      const key = canReuse ? pendingKeyRef.current!.key : newIdempotencyKey();
      pendingKeyRef.current = {
        baseSnapshot,
        boundBranchId: canReuse ? (pendingKeyRef.current!.boundBranchId ?? currentBranch) : currentBranch,
        key,
      };
      // H: remember the bound branch for the draft hook's adopt decision;
      // pendingKeyRef itself is cleared at settlement.
      lastBoundBranchRef.current = pendingKeyRef.current.boundBranchId;
      return key;
    },
    [branchId],
  );

  /**
   * H: the branch the most recent submit bound (created for it). Survives
   * settlement so the draft hook can adopt the transition into that branch —
   * the composer's own unsent text continues into the conversation the send
   * created, whether the submit was accepted or is being retried.
   */
  const lastBoundBranchRef = useRef<string | null>(null);

  const settleKey = useCallback((result: ComposerSubmitResult) => {
    if (result.outcome === "accepted" || result.outcome === "rejected") {
      pendingKeyRef.current = null;
    } else if (result.outcome === "uncertain" && result.resolvedBranchId && pendingKeyRef.current) {
      pendingKeyRef.current.boundBranchId = result.resolvedBranchId;
    }
  }, []);

  return {
    submitPending,
    setSubmitPending,
    bindLazyTransition,
    resolveKey,
    settleKey,
    /** H: read-only access for the draft hook's adopt decision. */
    pendingKeyRef,
    lastBoundBranchRef,
  };
}
