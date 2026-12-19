import { useCallback, useEffect, useRef, useState } from "react";

export interface ComposerSubmitPayload {
  text: string;
  effort: string;
  detail: string;
  workScope: string;
  attachmentIds: string[];
  useSubagents: boolean;
  idempotencyKey: string;
}

export type ComposerSubmitResult =
  | { outcome: "accepted"; resolvedBranchId?: string | null }
  | { outcome: "rejected"; message: string; resolvedBranchId?: string | null }
  | { outcome: "uncertain"; message: string; resolvedBranchId?: string | null };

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
      return key;
    },
    [branchId],
  );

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
  };
}
