/**
 * Deterministic sample export service fixture for the integrated release
 * exercise (Part I §8). Kept out of the production bundle.
 *
 * Models a realistic export service with:
 * - A persisted operation ID.
 * - A retry path that creates a new ID after timeout.
 * - Old documentation claiming safety.
 * - A destination contract with a limited deduplication interval.
 *
 * This fixture is used by integration tests to verify that a high-effort
 * response identifies the post-commit failure window, cites the real retry
 * location, and distinguishes an unknown guarantee from a confirmed defect.
 */

export interface ExportOperation {
  id: string;
  destination: string;
  payloadHash: string;
  createdAt: string;
  committedAt: string | null;
  acknowledgedAt: string | null;
}

export interface ExportServiceConfig {
  /** Deduplication window at the destination, in milliseconds. */
  deduplicationWindowMs: number;
  /** Whether the destination supports a lookup-by-operation-id. */
  destinationSupportsLookup: boolean;
  /** Simulated failure: commit succeeds but acknowledgment is lost. */
  simulateLostAck: boolean;
}

export const DEFAULT_CONFIG: ExportServiceConfig = {
  deduplicationWindowMs: 300_000, // 5 minutes
  destinationSupportsLookup: false,
  simulateLostAck: false,
};

/**
 * The export service. Mirrors the structure described in the reference
 * interaction: an upload path, a commit step, and a retry path that
 * generates a fresh operation ID after a timeout.
 */
export class SampleExportService {
  private operations = new Map<string, ExportOperation>();
  private committedIds = new Map<string, string>(); // payloadHash -> operationId within dedup window
  private committedAt = new Map<string, number>(); // operationId -> commit timestamp
  private nextId = 1;

  constructor(private readonly config: ExportServiceConfig = DEFAULT_CONFIG) {}

  /** Begin a new export. Always creates a fresh operation ID. */
  beginExport(destination: string, payloadHash: string): ExportOperation {
    const id = `op_${this.nextId++}`;
    const op: ExportOperation = {
      id,
      destination,
      payloadHash,
      createdAt: new Date().toISOString(),
      committedAt: null,
      acknowledgedAt: null,
    };
    this.operations.set(id, op);
    return op;
  }

  /**
   * Commit the export to the destination. The destination deduplicates
   * identical payloads within its window, but the service cannot observe
   * whether a prior commit landed if the acknowledgment was lost.
   */
  commit(operationId: string): { ok: boolean; duplicated: boolean; reason?: string } {
    const op = this.operations.get(operationId);
    if (!op) return { ok: false, duplicated: false, reason: "unknown operation" };

    // Check the destination's deduplication window.
    const existingCommitted = this.committedIds.get(op.payloadHash);
    if (existingCommitted) {
      const committedTime = this.committedAt.get(existingCommitted);
      if (committedTime && Date.now() - committedTime < this.config.deduplicationWindowMs) {
        return { ok: true, duplicated: true, reason: "destination deduplicated within window" };
      }
    }

    // Simulate the post-commit failure window: commit succeeds, ack lost.
    op.committedAt = new Date().toISOString();
    this.committedIds.set(op.payloadHash, operationId);
    this.committedAt.set(operationId, Date.now());

    if (this.config.simulateLostAck) {
      // The commit landed but the acknowledgment never reached the caller.
      // From the caller's perspective this looks like a timeout.
      return { ok: false, duplicated: false, reason: "acknowledgment lost (simulated)" };
    }

    op.acknowledgedAt = new Date().toISOString();
    return { ok: true, duplicated: false };
  }

  /**
   * Retry path. After a timeout, the caller retries. This creates a NEW
   * operation ID rather than resuming the previous one — the core defect
   * the investigation should identify.
   */
  retryAfterTimeout(previousOperationId: string, destination: string, payloadHash: string): ExportOperation {
    // BUG: creates a fresh ID instead of reusing the persisted one.
    // If the previous commit actually landed, this produces a duplicate
    // export at the destination (outside the dedup window, or if the
    // destination does not deduplicate at all).
    void previousOperationId;
    return this.beginExport(destination, payloadHash);
  }

  /** Look up an operation by ID. Returns null if unknown. */
  getOperation(id: string): ExportOperation | null {
    return this.operations.get(id) ?? null;
  }

  /** List all operations. */
  listOperations(): ExportOperation[] {
    return Array.from(this.operations.values());
  }

  /** Reset state (for testing). */
  reset(): void {
    this.operations.clear();
    this.committedIds.clear();
    this.committedAt.clear();
    this.nextId = 1;
  }
}

/**
 * Old documentation that incorrectly claims the retry path is safe.
 * The investigation should identify this as stale/contradictory evidence.
 */
export const OLD_DOC_CLAIM = `
## Export Retry Safety (v0.9 documentation)

The export service retries are safe: if an upload times out, simply retry
and the destination will handle deduplication automatically. No special
handling is required.
`.trim();

/**
 * The destination contract with a limited deduplication interval.
 * The investigation should cite this to distinguish a confirmed defect
 * from an unknown guarantee.
 */
export const DESTINATION_CONTRACT = `
## Destination API Contract v2.1

- Identical payloads are deduplicated within a 5-minute window.
- Beyond the window, identical payloads create distinct objects.
- The destination does NOT support lookup-by-operation-id.
- There is no guarantee that a timed-out request did not commit.
`.trim();
