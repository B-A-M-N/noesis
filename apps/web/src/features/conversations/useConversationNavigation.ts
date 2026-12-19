import { useCallback, useMemo, useRef } from "react";

/**
 * Single owner deciding which navigation may publish (§1).
 *
 * Two coordinated mechanisms, no parallel generation counter:
 * - **Generation**: monotonic counter advanced by every user-intent navigation.
 *   Async continuations capture the generation when the user acts and verify it
 *   before touching visible view state.
 * - **Tickets**: a per-action ticket captured at user-act time. Any later user
 *   navigation invalidates all outstanding tickets immediately, so a delayed
 *   response (held at a route barrier for seconds) cannot supersede a newer
 *   selection. Background refreshes do not take tickets and cannot invalidate.
 */
export function useConversationNavigation() {
  const genRef = useRef(0);
  const ticketRef = useRef(0);

  const nextGeneration = useCallback(() => {
    genRef.current += 1;
    // A new user navigation invalidates every outstanding action ticket.
    ticketRef.current += 1;
    return genRef.current;
  }, []);

  const currentGeneration = useCallback(() => genRef.current, []);

  const isCurrent = useCallback((gen: number) => genRef.current === gen, []);

  /**
   * Capture a ticket at the moment the user acts. Taking a ticket IS a user
   * navigation: it invalidates every earlier outstanding ticket immediately,
   * so a delayed response from a previous action can never supersede it.
   */
  const takeTicket = useCallback(() => {
    ticketRef.current += 1;
    return ticketRef.current;
  }, []);

  /** True when the ticket is still the live one (no later user navigation happened). */
  const ticketValid = useCallback((ticket: number) => ticketRef.current === ticket, []);

  return useMemo(
    () => ({
      nextGeneration,
      currentGeneration,
      isCurrent,
      takeTicket,
      ticketValid,
    }),
    [nextGeneration, currentGeneration, isCurrent, takeTicket, ticketValid],
  );
}

export type ConversationNavigation = ReturnType<typeof useConversationNavigation>;
