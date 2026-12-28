/**
 * Mention-catalog ownership (release review P1: stale async responses).
 *
 * Catalog state is deliberately DOM-free and framework-free so the ordering
 * guarantee is testable in isolation: exactly one owner per workspace
 * catalog, a monotonic generation, and a publish rule that only the newest
 * request may commit. The React hook (`useMcpMentions`) is a thin adapter
 * over this store.
 */

export interface MentionCatalogEntry {
  serverId: string;
  alias: string;
  name: string;
  approvedCount: number;
  selectedToolNames?: string[];
}

export interface MentionCatalogSnapshot {
  mentions: MentionCatalogEntry[];
  catalogVersion: string;
}

/**
 * A fetch may publish only when it is still the newest request.
 *
 * - `begin()` takes the next generation and returns a request handle.
 * - `commit(handle, snapshot)` publishes only if the handle is current.
 * - `invalidate()` bumps the generation without fetching: any in-flight
 *   request becomes stale (a settings mutation, or an unmount).
 */
export class MentionCatalogStore {
  private generation = 0;
  private snapshot: MentionCatalogSnapshot = { mentions: [], catalogVersion: "" };
  private ready = false;

  /** Start a fetch. The returned handle is stale as soon as a newer one starts. */
  begin(): { generation: number } {
    this.generation += 1;
    return { generation: this.generation };
  }

  /** True when this handle is still the newest request. */
  isCurrent(handle: { generation: number }): boolean {
    return handle.generation === this.generation;
  }

  /**
   * Publish a response if its handle is current. Returns whether it
   * published; a superseded handle is a no-op by design.
   */
  commit(handle: { generation: number }, snapshot: MentionCatalogSnapshot): boolean {
    if (!this.isCurrent(handle)) return false;
    this.snapshot = {
      mentions: snapshot.mentions.map((m) => ({ ...m, ...(m.selectedToolNames ? { selectedToolNames: [...m.selectedToolNames] } : {}) })),
      catalogVersion: snapshot.catalogVersion,
    };
    this.ready = true;
    return true;
  }

  /**
   * Mark a failed request ready-without-data — only when current, so a
   * failure can never clear a newer successful catalog.
   */
  fail(handle: { generation: number }): boolean {
    if (!this.isCurrent(handle)) return false;
    this.ready = true;
    return true;
  }

  /** Invalidate in-flight work (settings mutation, unmount). */
  invalidate(): void {
    this.generation += 1;
    this.snapshot = { ...this.snapshot, catalogVersion: "" };
  }

  getSnapshot(): MentionCatalogSnapshot {
    return this.snapshot;
  }

  isReady(): boolean {
    return this.ready;
  }
}
