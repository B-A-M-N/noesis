/** Streaming coalescer (G-3): buffers rapid deltas and flushes them as one
 * event per interval instead of one row per token. Extracted verbatim from
 * execute-turn.ts; re-exported there so all importers are unchanged. */

export class DeltaCoalescer {
  private buffer = "";
  private timer: NodeJS.Timeout | null = null;
  private closed = false;
  constructor(
    private readonly runId: string,
    private readonly messageId: string,
    private readonly append: (runId: string, type: string, payload: unknown) => void,
  ) {}

  push(text: string): void {
    if (this.closed) return;
    this.buffer += text;
    if (this.buffer.length >= 512) {
      this.flushNow();
      return;
    }
    if (this.timer == null) {
      this.timer = setTimeout(() => this.flushNow(), 100);
      this.timer.unref?.();
    }
  }

  private flushNow(): void {
    if (this.timer != null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.buffer.length === 0) return;
    const text = this.buffer;
    this.buffer = "";
    this.append(this.runId, "response.delta", { messageId: this.messageId, text });
  }

  /** Mandatory synchronous flush: tool calls, stage boundaries, finalize. */
  flush(): void {
    this.flushNow();
  }

  close(): void {
    this.flushNow();
    this.closed = true;
  }

  /**
   * Fenced-out shutdown: drop buffered text WITHOUT writing it. A worker that
   * lost its lease must not flush stale deltas into the run now owned by
   * another worker (they would corrupt the new owner's event stream).
   */
  discard(): void {
    if (this.timer != null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.buffer = "";
    this.closed = true;
  }
}
