import { describe, it, expect, beforeEach } from "vitest";
import {
  SampleExportService,
  DEFAULT_CONFIG,
  OLD_DOC_CLAIM,
  DESTINATION_CONTRACT,
} from "./fixtures/sample-export-service.js";

/**
 * Integrated release exercise (Part I §8) against the deterministic sample
 * export service. Verifies that the failure window, retry defect, and
 * contradictory documentation are all identifiable from the fixture.
 */
describe("sample export service release exercise", () => {
  let service: SampleExportService;

  beforeEach(() => {
    service = new SampleExportService(DEFAULT_CONFIG);
  });

  it("beginExport creates a persisted operation ID", () => {
    const op = service.beginExport("s3://bucket/exports", "hash-abc");
    expect(op.id).toMatch(/^op_/);
    expect(op.destination).toBe("s3://bucket/exports");
    expect(op.payloadHash).toBe("hash-abc");
    expect(op.committedAt).toBeNull();
  });

  it("commit records the operation and acknowledges", () => {
    const op = service.beginExport("s3://bucket/exports", "hash-abc");
    const result = service.commit(op.id);
    expect(result.ok).toBe(true);
    expect(result.duplicated).toBe(false);
    const stored = service.getOperation(op.id);
    expect(stored?.committedAt).not.toBeNull();
    expect(stored?.acknowledgedAt).not.toBeNull();
  });

  it("deduplicates identical payloads within the window", () => {
    const op1 = service.beginExport("s3://bucket/exports", "hash-abc");
    service.commit(op1.id);
    const op2 = service.beginExport("s3://bucket/exports", "hash-abc");
    const result = service.commit(op2.id);
    expect(result.ok).toBe(true);
    expect(result.duplicated).toBe(true);
  });

  it("does not deduplicate identical payloads outside the window", () => {
    const shortWindow = new SampleExportService({ ...DEFAULT_CONFIG, deduplicationWindowMs: 0 });
    const op1 = shortWindow.beginExport("s3://bucket/exports", "hash-abc");
    shortWindow.commit(op1.id);
    const op2 = shortWindow.beginExport("s3://bucket/exports", "hash-abc");
    const result = shortWindow.commit(op2.id);
    expect(result.ok).toBe(true);
    expect(result.duplicated).toBe(false);
  });

  it("retryAfterTimeout creates a NEW operation ID (the defect)", () => {
    const op1 = service.beginExport("s3://bucket/exports", "hash-abc");
    service.commit(op1.id);
    const retried = service.retryAfterTimeout(op1.id, "s3://bucket/exports", "hash-abc");
    // The defect: a fresh ID instead of reusing op1.id.
    expect(retried.id).not.toBe(op1.id);
    expect(retried.payloadHash).toBe("hash-abc");
  });

  it("lost acknowledgment produces an uncertain outcome", () => {
    const lostAck = new SampleExportService({ ...DEFAULT_CONFIG, simulateLostAck: true });
    const op = lostAck.beginExport("s3://bucket/exports", "hash-abc");
    const result = lostAck.commit(op.id);
    // From the caller's view: not ok (timeout), but the commit may have landed.
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/acknowledgment lost/i);
    // Yet the operation was committed internally.
    const stored = lostAck.getOperation(op.id);
    expect(stored?.committedAt).not.toBeNull();
  });

  it("old documentation contradicts the destination contract", () => {
    // The old doc claims retries are safe and dedup is automatic.
    expect(OLD_DOC_CLAIM).toMatch(/safe/i);
    expect(OLD_DOC_CLAIM).toMatch(/deduplication/i);
    // The contract says there is NO guarantee a timed-out request did not commit.
    expect(DESTINATION_CONTRACT).toMatch(/no guarantee/i);
    expect(DESTINATION_CONTRACT).toMatch(/does NOT support lookup/i);
    // These are contradictory: the doc claims safety the contract does not provide.
  });

  it("destination contract has a limited deduplication interval", () => {
    expect(DESTINATION_CONTRACT).toMatch(/5-minute window/i);
    expect(DEFAULT_CONFIG.deduplicationWindowMs).toBe(300_000);
  });

  it("the failure window is identifiable: commit lands, ack lost, retry duplicates", () => {
    const lostAck = new SampleExportService({ ...DEFAULT_CONFIG, simulateLostAck: true });
    const op1 = lostAck.beginExport("s3://bucket/exports", "hash-abc");
    const commitResult = lostAck.commit(op1.id);
    // Caller sees a failure (timeout).
    expect(commitResult.ok).toBe(false);
    // But the commit landed internally.
    expect(lostAck.getOperation(op1.id)?.committedAt).not.toBeNull();
    // Retrying creates a new ID.
    const op2 = lostAck.retryAfterTimeout(op1.id, "s3://bucket/exports", "hash-abc");
    expect(op2.id).not.toBe(op1.id);
    // If the destination dedup window has passed or does not cover this,
    // the second commit creates a distinct object — a duplicate export.
  });
});
