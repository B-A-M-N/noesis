import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { defaultBudgetFor } from "@noesis/runtime";
import type { Repository } from "../db/repository.js";
import { buildAcceptedInput } from "../runs/accepted-input.js";

/**
 * Domain owner for image run claims: idempotent claim transactions that
 * create exactly one durable worker run per `(userId, idempotencyKey)` for
 * image generation and masked editing. No HTTP types and no provider I/O;
 * route handlers map the discriminated results onto responses.
 */

export function imageRequestDigest(op: string, payload: unknown): string {
  return createHash("sha256").update(JSON.stringify({ op, payload })).digest("hex");
}

export type ImageRunClaim =
  | { kind: "accepted"; runId: string }
  | { kind: "replayed"; response: Record<string, unknown> }
  | { kind: "in_flight"; runId: string }
  | { kind: "conflict"; message: string }
  | { kind: "not_found"; message: string }
  | { kind: "scope_error"; code: 404 | 409 | 422; message: string };

export interface ImageRunModelRef {
  connectionId: string;
  modelId: string;
  /** Revision captured at acceptance; execution rechecks against this. */
  connectionConfigRevision: number | null;
}

interface GenerateClaimInput {
  userId: string;
  idempotencyKey: string;
  requestDigest: string;
  title: string | undefined;
  prompt: string;
  size: string;
  chatId: string | null;
  branchId: string | null;
  projectId: string | null;
  model: ImageRunModelRef;
}

/**
 * Atomically pre-claim (userId, idempotencyKey) and create the durable run
 * BEFORE any provider I/O so overlapping same-key requests share ONE run and
 * ONE provider call. Standalone generation gets a durable owning chat+branch
 * (preserving any validated projectId) so the run is tracked under RunWorker.
 */
export function claimImageGenerateRun(
  db: Database.Database,
  repo: Repository,
  input: GenerateClaimInput,
): ImageRunClaim {
  const claimTx = db.transaction((): ImageRunClaim => {
    const existing = repo.owner.findByIdempotency(input.userId, input.idempotencyKey);
    if (existing) {
      if (existing.request_digest !== input.requestDigest) {
        return { kind: "conflict", message: "Idempotency key reused with a different payload" };
      }
      const parsed = JSON.parse(existing.response_json) as Record<string, unknown>;
      if (parsed["pending"] && typeof parsed["runId"] === "string") {
        return { kind: "in_flight", runId: parsed["runId"] as string };
      }
      return { kind: "replayed", response: parsed };
    }

    let chatId = input.chatId;
    let branchId = input.branchId;
    let projectId = input.projectId;
    if (chatId || branchId) {
      const scope = repo.conversations.getChat(chatId ?? "");
      if (!scope) return { kind: "scope_error", code: 404, message: "Chat not found" };
      const branches = repo.conversations.listBranches(chatId!);
      if (branchId && !branches.some((b) => b.id === branchId)) {
        return { kind: "scope_error", code: 409, message: "Branch does not belong to the specified chat" };
      }
      branchId = branchId ?? scope.active_branch_id ?? branches[0]?.id ?? null;
      projectId = scope.project_id ?? null;
    } else {
      if (projectId != null) {
        const proj = db.prepare("SELECT id FROM projects WHERE id = ?").get(projectId);
        if (!proj) return { kind: "scope_error", code: 404, message: "Project not found" };
      }
      const created = repo.conversations.createChat(
        input.title?.trim() || input.prompt.trim().slice(0, 60) || "Generated image",
        projectId,
        { temporary: false },
      );
      chatId = created.id;
      branchId = created.active_branch_id ?? repo.conversations.listBranches(chatId)[0]!.id;
    }
    if (!chatId || !branchId) return { kind: "scope_error", code: 404, message: "Branch not found" };

    const run = repo.runs.createRun({
      chatId,
      branchId,
      parentMessageId: null,
      workScope: "chat",
      connectionId: input.model.connectionId,
      modelId: input.model.modelId,
      connectionConfigRevision: input.model.connectionConfigRevision,
      budget: { ...defaultBudgetFor("chat"), maxModelCalls: 1 },
      frozenInput: buildAcceptedInput({ operation: "image_generate", payload: {
        userId: input.userId,
        idempotencyKey: input.idempotencyKey,
        requestDigest: input.requestDigest,
        connectionId: input.model.connectionId,
        modelId: input.model.modelId,
        connectionConfigRevision: input.model.connectionConfigRevision,
        prompt: input.prompt,
        size: input.size,
        title: input.title,
        chatId,
        branchId,
        projectId,
      } }),
    });
    repo.owner.saveIdempotency(input.userId, input.idempotencyKey, input.requestDigest, { pending: true, runId: run.id });
    return { kind: "accepted", runId: run.id };
  });
  return claimTx();
}

interface EditClaimInput {
  userId: string;
  idempotencyKey: string;
  requestDigest: string;
  assetId: string;
  prompt: string;
  size: string | undefined;
  expectedHeadRevisionId: string | undefined;
  model: ImageRunModelRef;
  sourceRevisionId: string;
  sourceBlobRef: string;
  sourceMimeType: string;
  sourcePixelHash: string;
  isMasked: boolean;
  maskBlobRef: string | null;
}

/**
 * Idempotent claim for a worker-owned whole-image or regional masked edit.
 * Re-reads the authoritative asset head inside the transaction before
 * creating the run; missing asset or stale head fail the claim atomically.
 */
export function claimImageEditRun(
  db: Database.Database,
  repo: Repository,
  input: EditClaimInput,
): ImageRunClaim {
  const claimTx = db.transaction((): ImageRunClaim => {
    const existing = repo.owner.findByIdempotency(input.userId, input.idempotencyKey);
    if (existing) {
      if (existing.request_digest !== input.requestDigest) {
        return { kind: "conflict", message: "Idempotency key reused with a different payload" };
      }
      const parsed = JSON.parse(existing.response_json) as Record<string, unknown>;
      if (parsed["pending"] && typeof parsed["runId"] === "string") {
        return { kind: "in_flight", runId: parsed["runId"] as string };
      }
      return { kind: "replayed", response: parsed };
    }

    // Re-read authoritative asset head inside the claim transaction before creating a run.
    // §R05: the owning attachment id rides the accepted job so the executor
    // can bind the edit to its source attachment as a live resource dep.
    const freshAsset = db
      .prepare("SELECT id, chat_id, branch_id, project_id, head_revision_id, title, attachment_id FROM image_assets WHERE id = ? AND owner_user_id = ?")
      .get(input.assetId, input.userId) as
      | { id: string; chat_id: string | null; branch_id: string | null; project_id: string | null; head_revision_id: string | null; title: string; attachment_id: string | null }
      | undefined;
    if (!freshAsset) {
      return { kind: "not_found", message: "Image asset not found" };
    }
    if (input.expectedHeadRevisionId !== undefined && freshAsset.head_revision_id !== input.expectedHeadRevisionId) {
      return { kind: "conflict", message: "Image head revision changed; reload before editing" };
    }

    let chatId = freshAsset.chat_id;
    let branchId = freshAsset.branch_id;
    if (!chatId || !branchId) {
      const created = repo.conversations.createChat(freshAsset.title || "Image edit", freshAsset.project_id ?? null, { temporary: false });
      chatId = created.id;
      branchId = created.active_branch_id ?? repo.conversations.listBranches(chatId)[0]!.id;
    }

    const run = repo.runs.createRun({
      chatId,
      branchId,
      parentMessageId: null,
      workScope: "chat",
      connectionId: input.model.connectionId,
      modelId: input.model.modelId,
      connectionConfigRevision: input.model.connectionConfigRevision,
      budget: { ...defaultBudgetFor("chat"), maxModelCalls: 1 },
      frozenInput: buildAcceptedInput({ operation: "image_edit", payload: {
        userId: input.userId,
        idempotencyKey: input.idempotencyKey,
        requestDigest: input.requestDigest,
        connectionId: input.model.connectionId,
        modelId: input.model.modelId,
        connectionConfigRevision: input.model.connectionConfigRevision,
        prompt: input.prompt,
        size: input.size,
        chatId,
        branchId,
        projectId: freshAsset.project_id ?? null,
        assetId: input.assetId,
        // §R05: the source attachment identity travels with the accepted
        // edit so dispatch can bind it as a live resource dependency.
        sourceAttachmentId: freshAsset.attachment_id,
        sourceRevisionId: input.sourceRevisionId,
        sourceBlobRef: input.sourceBlobRef,
        sourceMimeType: input.sourceMimeType,
        sourcePixelHash: input.sourcePixelHash,
        isMasked: input.isMasked,
        maskBlobRef: input.maskBlobRef,
      } }),
    });
    repo.owner.saveIdempotency(input.userId, input.idempotencyKey, input.requestDigest, { pending: true, runId: run.id });
    return { kind: "accepted", runId: run.id };
  });
  return claimTx();
}
