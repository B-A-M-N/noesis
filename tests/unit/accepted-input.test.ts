import { describe, it, expect } from "vitest";
import {
  buildAcceptedInput,
  decodeAcceptedInput,
  ACCEPTED_INPUT_VERSION,
} from "../../apps/server/src/runs/accepted-input.js";
import { compileBehavioralPolicy } from "@noesis/runtime";

/**
 * AcceptedInputV2 contract (§A): one versioned, runtime-validated accepted
 * operation shape. The factory refuses to build unbound executable jobs;
 * the decoder fails closed on every shape it cannot prove executable — a
 * legacy decoder preserves history but never invents permission to execute.
 */
describe("AcceptedInputV2 contract", () => {
  const turnPayload = {
    operation: "turn" as const,
    userId: "u1",
    idempotencyKey: "key1",
    requestDigest: "d1",
    chatId: "c1",
    branchId: "b1",
    projectId: null,
    connectionId: "conn1",
    modelId: "m1",
    connectionConfigRevision: 4,
    workScope: "chat" as const,
    text: "hello",
    effortSelection: null,
    detail: "adaptive" as const,
    sourceRefs: [],
    sourceScopeIds: [],
    sourceVersionIds: [],
    attachmentIds: [],
    attachmentRefs: [],
    imageSelections: [],
    frozenInstructions: [],
  };

  it("decodes a valid V2 turn job as executable", () => {
    const stored = buildAcceptedInput({ operation: "turn", payload: { ...turnPayload } });
    expect(stored["version"]).toBe(ACCEPTED_INPUT_VERSION);
    const decoded = decodeAcceptedInput(JSON.stringify(stored));
    expect(decoded.executable).toBe(true);
    if (decoded.executable) {
      expect(decoded.job.operation).toBe("turn");
      expect(decoded.job.connectionConfigRevision).toBe(4);
      // Defaults materialize: an omitted liveTools field cannot bypass the contract.
      if (decoded.job.operation === "turn") {
        expect(decoded.job.liveTools).toBe(true);
        expect(decoded.job.frozenInstructions).toEqual([]);
      }
    }
  });

  it("§behavioral: an accepted policy snapshot round-trips through the ONE decode path", () => {
    // Build the snapshot from the compiler — the only shape the contract
    // accepts (frozen text + per-module versions + digest).
    const snapshot = compileBehavioralPolicy({ profileId: "evidence_first", explicitlySelected: true }).accepted;
    const stored = buildAcceptedInput({
      operation: "turn",
      payload: { ...turnPayload, behavioralPolicy: snapshot },
    });
    const decoded = decodeAcceptedInput(JSON.stringify(stored));
    expect(decoded.executable).toBe(true);
    if (decoded.executable && decoded.job.operation === "turn") {
      expect(decoded.job.behavioralPolicy).toEqual(snapshot);
      // Content immutability survives the storage round-trip.
      expect(decoded.job.behavioralPolicy!.policyText).toBe(snapshot.policyText);
    }
  });

  it("§behavioral: a legacy row without a snapshot decodes with behavioralPolicy null", () => {
    const stored = buildAcceptedInput({ operation: "turn", payload: { ...turnPayload } });
    const decoded = decodeAcceptedInput(JSON.stringify(stored));
    expect(decoded.executable).toBe(true);
    if (decoded.executable && decoded.job.operation === "turn") {
      expect(decoded.job.behavioralPolicy).toBeNull();
    }
  });

  it("§behavioral: a corrupt snapshot decodes non-executable, never partially", () => {
    const stored = buildAcceptedInput({
      operation: "turn",
      payload: { ...turnPayload, behavioralPolicy: { profileId: "evidence_first", moduleIds: "not-an-array" } },
    });
    const decoded = decodeAcceptedInput(JSON.stringify(stored));
    // Fail closed: a snapshot that cannot be proven valid never executes.
    expect(decoded.executable).toBe(false);
  });

  it("the factory refuses to build an unbound executable job (no destination revision)", () => {
    const unbound = { ...turnPayload, connectionConfigRevision: null };
    expect(() => buildAcceptedInput({ operation: "turn", payload: unbound as unknown as Record<string, unknown> })).toThrow(
      /missing connectionConfigRevision/,
    );
  });

  it("a legacy persisted job without a revision is non-executable (fail closed, resubmit action)", () => {
    const legacy = JSON.stringify({ text: "old", chatId: "c1", branchId: "b1" });
    const decoded = decodeAcceptedInput(legacy);
    expect(decoded.executable).toBe(false);
    expect(decoded).toMatchObject({ executable: false, reason: "legacy_unbound" });
    if (!decoded.executable && decoded.reason === "legacy_unbound") {
      expect(decoded.message).toMatch(/resend/);
    }
  });

  it("an unreadable accepted input is non-executable, never executable-by-default", () => {
    expect(decodeAcceptedInput(null).executable).toBe(false);
    expect(decodeAcceptedInput("not json").executable).toBe(false);
    expect(decodeAcceptedInput("[1,2,3]").executable).toBe(false);
    const decoded = decodeAcceptedInput(JSON.stringify({ operation: "turn", connectionConfigRevision: 3, text: 42 }));
    // Structurally recognizable but schema-invalid: refuse.
    expect(decoded.executable).toBe(false);
    expect(decoded).toMatchObject({ executable: false, reason: "unknown_shape" });
  });

  it("an unbound image job decodes non-executable with the image wording", () => {
    const legacy = JSON.stringify({ operation: "image_generate", prompt: "p", chatId: "c1" });
    const decoded = decodeAcceptedInput(legacy);
    expect(decoded.executable).toBe(false);
    if (!decoded.executable) {
      expect(decoded.reason).toBe("legacy_unbound");
      expect(decoded.message).toMatch(/image job/);
    }
  });

  it("discriminated variants carry operation-specific payloads", () => {
    const gen = buildAcceptedInput({
      operation: "image_generate",
      payload: {
        userId: "u1",
        idempotencyKey: "k",
        requestDigest: "d",
        chatId: "c1",
        branchId: "b1",
        projectId: null,
        connectionId: "conn1",
        modelId: "m1",
        connectionConfigRevision: 2,
        prompt: "a cat",
      },
    });
    const decoded = decodeAcceptedInput(JSON.stringify(gen));
    expect(decoded.executable).toBe(true);
    if (decoded.executable) {
      expect(decoded.job.operation).toBe("image_generate");
      if (decoded.job.operation === "image_generate") {
        expect(decoded.job.prompt).toBe("a cat");
      }
    }
  });
});
