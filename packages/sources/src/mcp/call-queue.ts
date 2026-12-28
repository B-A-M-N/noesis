/** Cancellable global concurrency limiter (G-4 decomposition).
 * Extracted verbatim from McpClientManager (audit queue semantics). */
import { MAX_CONCURRENT_TOOLS } from "./types.js";

export class ConcurrencyLimiter {
  private activeCalls = 0;
  private callQueue: Array<() => void> = [];

  /**
   * Cancellable slot acquisition (audit queue): a waiter whose abort fires
   * while queued must leave the queue and must not consume a slot when it
   * is later granted. Waiters are resolved with an aborted flag; a granted
   * waiter that was cancelled releases the slot immediately for the next
   * caller instead of parking a phantom active call.
   */
  async acquireSlot(signal?: AbortSignal): Promise<void> {
    // Check an already-fired signal directly: an abort that happened before
    // registration can otherwise be missed.
    if (signal?.aborted) throw new Error("Tool call cancelled");
    if (this.activeCalls < MAX_CONCURRENT_TOOLS) {
      this.activeCalls += 1;
      return;
    }
    const { promise, resolve } = Promise.withResolvers<{ granted: boolean }>();
    const entry = { signal, granted: false, release: () => {} };
    // The named grant function is pushed directly: a second anonymous
    // closure pushed before it was dead weight (immediately overwritten)
    // and made the queue's index bookkeeping wrong.
    const grantFn = () => {
      if (entry.signal?.aborted) {
        // Granted after cancellation: hand the slot straight to the next
        // waiter (or drop it) — never mark this call active.
        resolve({ granted: false });
        const next = this.callQueue.shift();
        if (next) next();
        return;
      }
      entry.granted = true;
      this.activeCalls += 1;
      resolve({ granted: true });
    };
    this.callQueue.push(grantFn);
    const onAbort = () => {
      const idx = this.callQueue.indexOf(grantFn);
      if (idx >= 0) {
        // Still queued: leave the line so later callers keep their turn.
        this.callQueue.splice(idx, 1);
        resolve({ granted: false });
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const outcome = await promise;
      if (!outcome.granted) throw new Error("Tool call cancelled");
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  releaseSlot(): void {
    this.activeCalls -= 1;
    const next = this.callQueue.shift();
    if (next) next();
  }
}
