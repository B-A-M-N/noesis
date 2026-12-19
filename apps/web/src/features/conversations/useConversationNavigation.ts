import { useCallback, useMemo, useRef } from "react";

/**
 * Single owner deciding which navigation may publish (§1/§2).
 *
 * One monotonically increasing foreground navigation token. There are no
 * parallel counters:
 *
 * - `begin()` — the user act that intends to change the visible view
 *   (selecting a chat, history traversal, new/import/delete, project switch,
 *   sign-out). It advances the token, so every earlier in-flight continuation
 *   becomes non-current immediately.
 * - `capture()` — an in-place action (sending a turn, compare, edit-resend)
 *   that must settle against the view it started in. It reads the current
 *   token WITHOUT advancing it: a later navigation invalidates it, but the
 *   action itself does not invalidate anything.
 * - `isCurrent(token)` — the only publish gate. Every state/URL/subscription
 *   change resulting from an async continuation must re-check it after each
 *   await and inside deferred updates.
 *
 * Background work (bootstrap loads, sidebar refresh, reconciliation) never
 * allocates or advances the token and must never claim navigation; it checks
 * committed chat/branch identity instead.
 */
export function useConversationNavigation() {
  const tokenRef = useRef(0);

  /** Begin a foreground navigation: invalidates every outstanding token. */
  const begin = useCallback(() => {
    tokenRef.current += 1;
    return tokenRef.current;
  }, []);

  /** Capture the current token for an in-place action without invalidating. */
  const capture = useCallback(() => tokenRef.current, []);

  /** True only while `token` is still the live foreground token. */
  const isCurrent = useCallback((token: number) => tokenRef.current === token, []);

  return useMemo(
    () => ({ begin, capture, isCurrent }),
    [begin, capture, isCurrent],
  );
}

export type ConversationNavigation = ReturnType<typeof useConversationNavigation>;
