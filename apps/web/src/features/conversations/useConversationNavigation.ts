import { useCallback, useMemo, useRef } from "react";

/**
 * Owns a monotonic view generation counter so stale async chat loads,
 * delayed turn acknowledgements, or background reconciles from an earlier
 * chat/branch/project can never overwrite a newer active view.
 */
export function useConversationNavigation() {
  const genRef = useRef(0);

  const nextGeneration = useCallback(() => {
    genRef.current += 1;
    return genRef.current;
  }, []);

  const currentGeneration = useCallback(() => genRef.current, []);

  const isCurrent = useCallback((gen: number) => genRef.current === gen, []);

  return useMemo(
    () => ({
      nextGeneration,
      currentGeneration,
      isCurrent,
    }),
    [nextGeneration, currentGeneration, isCurrent],
  );
}
