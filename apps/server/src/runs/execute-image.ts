import type Database from "better-sqlite3";
import { OpenAiImagesAdapter } from "@noesis/providers";
import { newId } from "@noesis/sources";
import { Repository } from "../db/repository.js";
import type { SecretVault } from "../storage/vault.js";
import type { BlobStore } from "../storage/blobs.js";
import {
  compositeAndVerifyMaskedEdit,
  decodeAndValidateImage,
  toOpenAiAlphaMaskPng,
} from "../storage/images.js";
import {
  markAttemptDispatched,
  markAttemptUncertain,
  reserveModelAttempt,
  settleAttemptReceipt,
  type LeaseToken,
} from "./dispatch-attempt.js";

export interface ImageRunOutcome {
  ok: boolean;
  statusCode: number;
  response: Record<string, unknown>;
}

const settledOutcomes = new Map<string, ImageRunOutcome>();
const waiters = new Map<string, Array<(outcome: ImageRunOutcome) => void>>();

function resolveWaiters(runId: string, outcome: ImageRunOutcome): void {
  settledOutcomes.set(runId, outcome);
  // Keep bounded cache of recent settled outcomes for late joiners.
  if (settledOutcomes.size > 500) {
    const oldest = settledOutcomes.keys().next().value;
    if (oldest) settledOutcomes.delete(oldest);
  }
  const list = waiters.get(runId);
  if (list) {
    waiters.delete(runId);
    for (const fn of list) fn(outcome);
  }
}

/** Await settlement of an enqueued image run (shared by initial request and overlapping same-key retries). */
export function waitForImageRun(runId: string, db: Database.Database): Promise<ImageRunOutcome> {
  const cached = settledOutcomes.get(runId);
  if (cached) return Promise.resolve(cached);

  const row = db
    .prepare("SELECT state, error, frozen_input_json FROM runs WHERE id = ?")
    .get(runId) as { state: string; error: string | null; frozen_input_json: string | null } | undefined;
  if (row && ["completed", "failed", "cancelled", "partial"].includes(row.state)) {
    const frozen = row.frozen_input_json ? (JSON.parse(row.frozen_input_json) as Record<string, unknown>) : {};
    const idemKey = typeof frozen["idempotencyKey"] === "string" ? frozen["idempotencyKey"] : null;
    const userId = typeof frozen["userId"] === "string" ? frozen["userId"] : null;
    if (row.state === "completed" && idemKey && userId) {
      const idem = db
        .prepare("SELECT response_json FROM idempotency WHERE user_id = ? AND key = ?")
        .get(userId, idemKey) as { response_json: string } | undefined;
      if (idem) {
        const parsed = JSON.parse(idem.response_json) as Record<string, unknown>;
        if (!parsed["pending"]) {
          return Promise.resolve({ ok: true, statusCode: 201, response: parsed });
        }
      }
    }
    return Promise.resolve({
      ok: false,
      statusCode: 422,
      response: { error: { code: "image_failed", message: row.error ?? "Image operation did not complete" } },
    });
  }

  return new Promise<ImageRunOutcome>((resolve) => {
    const list = waiters.get(runId) ?? [];
    list.push(resolve);
    waiters.set(runId, list);
  });
}

export interface ExecuteImageDeps {
  db: Database.Database;
  vault: SecretVault;
  blobs: BlobStore;
}

interface FrozenImageJob {
  operation: "image_generate" | "image_edit";
  userId: string;
  idempotencyKey: string;
  requestDigest: string;
  connectionId: string;
  modelId: string;
  prompt: string;
  size?: string;
  title?: string;
  chatId: string | null;
  branchId: string | null;
  projectId: string | null;
  // Edit-only fields
  assetId?: string;
  sourceRevisionId?: string;
  sourceBlobRef?: string;
  sourceMimeType?: string;
  sourcePixelHash?: string;
  isMasked?: boolean;
  maskBlobRef?: string | null;
}

/**
 * Single durable execution owner for image generation and regional/whole-image
 * edits. Invoked strictly by RunWorker under its lease, reusing
 * reserveModelAttempt, markAttemptDispatched, settleAttemptReceipt, and
 * finalizeRunFenced.
 */
export async function executeImageRun(
  deps: ExecuteImageDeps,
  runId: string,
  signal: AbortSignal,
  lease: LeaseToken,
): Promise<void> {
  const repo = new Repository(deps.db);
  const run = repo.getRun(runId);
  if (!run) return;
  const frozen = (run.frozen_input_json ? JSON.parse(run.frozen_input_json) : {}) as FrozenImageJob;

  const fail = (message: string, statusCode = 422): void => {
    repo.finalizeRunFenced({
      runId,
      state: signal.aborted ? "cancelled" : "failed",
      error: message,
      leaseOwner: lease.owner,
      fencingGeneration: lease.fencingGeneration,
    });
    resolveWaiters(runId, {
      ok: false,
      statusCode,
      response: { error: { code: signal.aborted ? "cancelled" : "unprocessable", message } },
    });
  };

  const conn = repo.getConnection(frozen.connectionId) as Record<string, unknown> | null;
  if (!conn || conn["enabled"] === 0) {
    fail("Image provider connection is unavailable or disabled");
    return;
  }
  const secretRef = conn["secret_ref"] as string | null | undefined;
  const apiKey = secretRef ? deps.vault.decrypt(secretRef) : undefined;
  const baseUrl = String(conn["base_url"]);

  const resv = reserveModelAttempt(deps.db, { executingRunId: runId, lease });
  if (!resv.ok) {
    fail(resv.message);
    return;
  }
  const attemptId = resv.attemptId;
  markAttemptDispatched(deps.db, attemptId);

  const adapter = new OpenAiImagesAdapter({ baseUrl, apiKey });

  if (frozen.operation === "image_generate") {
    let providerOut;
    try {
      providerOut = await adapter.generate(
        { model: frozen.modelId, prompt: frozen.prompt, size: frozen.size },
        signal,
      );
    } catch (err) {
      markAttemptUncertain(deps.db, attemptId, String(err));
      fail((err as { message?: string })?.message ?? String(err));
      return;
    }

    const decoded = await decodeAndValidateImage(providerOut.bytes, "image/png", "generated.png");
    if (decoded.kind !== "valid_image") {
      settleAttemptReceipt(deps.db, {
        attemptId,
        rootRunId: runId,
        executingRunId: runId,
        userId: frozen.userId,
        connectionId: frozen.connectionId,
        modelId: frozen.modelId,
        finishReason: "error",
        usage: null,
      });
      fail(decoded.kind === "invalid_image" ? decoded.message : "Provider returned invalid image data");
      return;
    }

    const blobHash = deps.blobs.put(decoded.storedBytes);
    const normHash = decoded.orientationApplied
      ? blobHash
      : decoded.hasMetadata
        ? deps.blobs.put(decoded.normalizedPng)
        : blobHash;
    const attachmentId = newId("att");
    const assetId = newId("img");
    const revisionId = newId("irev");
    const now = new Date().toISOString();
    const title = frozen.title?.trim() || frozen.prompt.trim().slice(0, 60) || "Generated image";

    const response: Record<string, unknown> = {
      assetId,
      revisionId,
      attachmentId,
      runId,
      width: decoded.width,
      height: decoded.height,
      mimeType: decoded.storedMimeType,
      pixelHash: decoded.pixelHash,
      requestId: providerOut.requestId,
      revisedPrompt: providerOut.revisedPrompt,
    };

    const tx = deps.db.transaction(() => {
      deps.db
        .prepare(
          `INSERT INTO attachments (
             id, chat_id, project_id, owner_user_id, branch_id, message_id,
             filename, mime_type, byte_size, blob_ref, source_id, source_version_id,
             width, height, pixel_hash, normalized_blob_ref, created_at
           ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)`,
        )
        .run(
          attachmentId,
          frozen.chatId,
          frozen.projectId,
          frozen.userId,
          frozen.branchId,
          `${title}.png`,
          decoded.storedMimeType,
          decoded.storedBytes.byteLength,
          blobHash,
          decoded.width,
          decoded.height,
          decoded.pixelHash,
          normHash,
          now,
        );
      deps.db
        .prepare(
          `INSERT INTO image_assets (
             id, owner_user_id, chat_id, project_id, branch_id, attachment_id,
             head_revision_id, title, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(assetId, frozen.userId, frozen.chatId, frozen.projectId, frozen.branchId, attachmentId, revisionId, title, now, now);
      deps.db
        .prepare(
          `INSERT INTO image_revisions (
             id, asset_id, parent_revision_id, operation, status, blob_ref, mask_blob_ref,
             mime_type, width, height, pixel_hash, prompt, model_id, connection_id, run_id,
             metadata_json, created_at
           ) VALUES (?, ?, NULL, 'generate', 'accepted', ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          revisionId,
          assetId,
          blobHash,
          decoded.storedMimeType,
          decoded.width,
          decoded.height,
          decoded.pixelHash,
          frozen.prompt,
          frozen.modelId,
          frozen.connectionId,
          runId,
          JSON.stringify({ size: frozen.size, requestId: providerOut.requestId, revisedPrompt: providerOut.revisedPrompt }),
          now,
        );
      deps.db
        .prepare("UPDATE idempotency SET response_json = ? WHERE user_id = ? AND key = ?")
        .run(JSON.stringify(response), frozen.userId, frozen.idempotencyKey);
    });
    tx();

    settleAttemptReceipt(deps.db, {
      attemptId,
      rootRunId: runId,
      executingRunId: runId,
      userId: frozen.userId,
      connectionId: frozen.connectionId,
      modelId: frozen.modelId,
      finishReason: "stop",
      usage: providerOut.usage
        ? {
            inputTokens: providerOut.usage.inputTokens ?? 0,
            outputTokens: providerOut.usage.outputTokens ?? 0,
            reasoningTokens: null,
          }
        : null,
    });
    repo.finalizeRunFenced({
      runId,
      state: "completed",
      leaseOwner: lease.owner,
      fencingGeneration: lease.fencingGeneration,
    });
    resolveWaiters(runId, { ok: true, statusCode: 201, response });
    return;
  }

  // --- image_edit ---
  const sourceBytes = frozen.sourceBlobRef ? deps.blobs.get(frozen.sourceBlobRef) : null;
  if (!sourceBytes || !frozen.assetId || !frozen.sourceRevisionId) {
    fail("Source revision bytes are missing");
    return;
  }
  const decodedSource = await decodeAndValidateImage(sourceBytes, frozen.sourceMimeType ?? "image/png", "source.png");
  if (decodedSource.kind !== "valid_image") {
    fail("Source image revision could not be decoded");
    return;
  }
  const internalMaskPng = frozen.maskBlobRef ? deps.blobs.get(frozen.maskBlobRef) : null;
  const providerMaskPng = internalMaskPng ? await toOpenAiAlphaMaskPng(internalMaskPng) : null;

  let providerOut;
  try {
    providerOut = await adapter.edit(
      {
        model: frozen.modelId,
        prompt: frozen.prompt,
        imagePng: decodedSource.normalizedPng,
        maskPng: providerMaskPng,
        size: frozen.size,
      },
      signal,
    );
  } catch (err) {
    markAttemptUncertain(deps.db, attemptId, String(err));
    fail((err as { message?: string })?.message ?? String(err));
    return;
  }

  const rawCandidate = await decodeAndValidateImage(providerOut.bytes, "image/png", "candidate.png");
  if (rawCandidate.kind !== "valid_image") {
    settleAttemptReceipt(deps.db, {
      attemptId,
      rootRunId: runId,
      executingRunId: runId,
      userId: frozen.userId,
      connectionId: frozen.connectionId,
      modelId: frozen.modelId,
      finishReason: "error",
      usage: null,
    });
    fail(rawCandidate.kind === "invalid_image" ? rawCandidate.message : "Provider returned invalid candidate image");
    return;
  }

  let finalPng: Buffer;
  let finalWidth: number;
  let finalHeight: number;
  let finalPixelHash: string;
  let changedInsideMask = true;
  let protectedPixelsVerified = false;

  if (internalMaskPng) {
    const comp = await compositeAndVerifyMaskedEdit(decodedSource.normalizedPng, rawCandidate.normalizedPng, internalMaskPng);
    finalPng = comp.candidatePng;
    finalWidth = comp.width;
    finalHeight = comp.height;
    finalPixelHash = comp.pixelHash;
    changedInsideMask = comp.changedInsideMask;
    protectedPixelsVerified = comp.protectedPixelsVerified;
  } else {
    finalPng = rawCandidate.normalizedPng;
    finalWidth = rawCandidate.width;
    finalHeight = rawCandidate.height;
    finalPixelHash = rawCandidate.pixelHash;
    changedInsideMask = finalPixelHash !== frozen.sourcePixelHash;
  }

  const blobHash = deps.blobs.put(finalPng);
  const revisionId = newId("irev");
  const now = new Date().toISOString();
  const response: Record<string, unknown> = {
    assetId: frozen.assetId,
    revisionId,
    parentRevisionId: frozen.sourceRevisionId,
    runId,
    status: "candidate",
    width: finalWidth,
    height: finalHeight,
    pixelHash: finalPixelHash,
    changedInsideMask,
    protectedPixelsVerified,
    requestId: providerOut.requestId,
  };

  const tx = deps.db.transaction(() => {
    deps.db
      .prepare(
        `INSERT INTO image_revisions (
           id, asset_id, parent_revision_id, operation, status, blob_ref, mask_blob_ref,
           mime_type, width, height, pixel_hash, prompt, model_id, connection_id, run_id,
           metadata_json, created_at
         ) VALUES (?, ?, ?, 'edit', 'candidate', ?, ?, 'image/png', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        revisionId,
        frozen.assetId,
        frozen.sourceRevisionId,
        blobHash,
        frozen.maskBlobRef ?? null,
        finalWidth,
        finalHeight,
        finalPixelHash,
        frozen.prompt,
        frozen.modelId,
        frozen.connectionId,
        runId,
        JSON.stringify({
          isMasked: Boolean(frozen.isMasked),
          changedInsideMask,
          protectedPixelsVerified,
          requestId: providerOut.requestId,
        }),
        now,
      );
    deps.db.prepare("UPDATE image_assets SET updated_at = ? WHERE id = ?").run(now, frozen.assetId);
    deps.db
      .prepare("UPDATE idempotency SET response_json = ? WHERE user_id = ? AND key = ?")
      .run(JSON.stringify(response), frozen.userId, frozen.idempotencyKey);
  });
  tx();

  settleAttemptReceipt(deps.db, {
    attemptId,
    rootRunId: runId,
    executingRunId: runId,
    userId: frozen.userId,
    connectionId: frozen.connectionId,
    modelId: frozen.modelId,
    finishReason: "stop",
    usage: providerOut.usage
      ? {
          inputTokens: providerOut.usage.inputTokens ?? 0,
          outputTokens: providerOut.usage.outputTokens ?? 0,
          reasoningTokens: null,
        }
      : null,
  });
  repo.finalizeRunFenced({
    runId,
    state: "completed",
    leaseOwner: lease.owner,
    fencingGeneration: lease.fencingGeneration,
  });
  resolveWaiters(runId, { ok: true, statusCode: 201, response });
}
