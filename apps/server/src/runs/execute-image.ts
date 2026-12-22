import type Database from "better-sqlite3";
import { OpenAiImagesAdapter } from "@noesis/providers";
import { newId } from "@noesis/sources";
import { FencedRollbackError, Repository } from "../db/repository.js";
import { decodeAcceptedInput } from "./accepted-input.js";
import type { SecretVault } from "../storage/vault.js";
import type { BlobStore } from "../storage/blobs.js";
import {
  compositeAndVerifyMaskedEdit,
  decodeAndValidateImage,
  toOpenAiAlphaMaskPng,
  type DecodedImage,
} from "../storage/images.js";
import {
  cancelPreDispatchAttempt,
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

const waiters = new Map<string, Set<(outcome: ImageRunOutcome) => void>>();

/**
 * Fenced early failure used before `fail`/`deps` exist (decoder rejection):
 * settles the run partial/failed under the current lease without notifying
 * HTTP waiters of a run that never reached the claim path.
 */
function finalizeFail(
  repo: Repository,
  runId: string,
  lease: LeaseToken,
  nowMs: number,
  signal: AbortSignal,
  message: string,
): void {
  repo.runs.finalizeRunFenced({
    runId,
    state: signal.aborted ? "cancelled" : "failed",
    error: message,
    leaseOwner: lease.owner,
    fencingGeneration: lease.fencingGeneration,
    nowMs,
  });
}

function notifyWaiters(runId: string, outcome: ImageRunOutcome): void {
  const set = waiters.get(runId);
  if (!set) return;
  waiters.delete(runId);
  for (const fn of set) fn(outcome);
}

/** Read the authoritative terminal outcome from durable SQLite state, or null if still in-flight. */
export function readDurableImageOutcome(runId: string, db: Database.Database): ImageRunOutcome | null {
  const row = db
    .prepare("SELECT state, error, frozen_input_json FROM runs WHERE id = ?")
    .get(runId) as { state: string; error: string | null; frozen_input_json: string | null } | undefined;
  if (!row) {
    return {
      ok: false,
      statusCode: 404,
      response: { error: { code: "not_found", message: "Image run not found" } },
    };
  }
  if (row.state === "completed") {
    // Replay provenance (idempotency identity of a settled run) via the one
    // decode path; a legacy shape without a decodable record just has no
    // replayable idempotency identity.
    const decodedReplay = decodeAcceptedInput(row.frozen_input_json);
    const idemKey = decodedReplay.executable ? decodedReplay.job.idempotencyKey : null;
    const userId = decodedReplay.executable ? decodedReplay.job.userId : null;
    if (idemKey && userId) {
      const idem = db
        .prepare("SELECT response_json FROM idempotency WHERE user_id = ? AND key = ?")
        .get(userId, idemKey) as { response_json: string } | undefined;
      if (idem) {
        const parsed = JSON.parse(idem.response_json) as Record<string, unknown>;
        if (!parsed["pending"]) {
          return { ok: true, statusCode: 201, response: parsed };
        }
      }
    }
    return {
      ok: false,
      statusCode: 422,
      response: { error: { code: "image_failed", message: "Image run completed without a committed response" } },
    };
  }
  if (row.state === "cancelled") {
    return {
      ok: false,
      statusCode: 409,
      response: { error: { code: "cancelled", message: row.error ?? "Image operation was cancelled" } },
    };
  }
  if (row.state === "failed" || row.state === "partial") {
    return {
      ok: false,
      statusCode: 422,
      response: { error: { code: "image_failed", message: row.error ?? "Image operation did not complete" } },
    };
  }
  return null;
}

/**
 * Await durable settlement of an enqueued image run (shared by initial request
 * and overlapping same-key retries). Follows SQLite state across cancellation,
 * recovery, failure, restart, and ownership transfer. Removing a listener on
 * caller disconnect or timeout never cancels the shared run.
 */
export function waitForImageRun(
  runId: string,
  db: Database.Database,
  opts?: { timeoutMs?: number; signal?: AbortSignal; pollMs?: number },
): Promise<ImageRunOutcome> {
  const immediate = readDurableImageOutcome(runId, db);
  if (immediate) return Promise.resolve(immediate);

  const timeoutMs = opts?.timeoutMs ?? 120_000;
  const pollMs = opts?.pollMs ?? 120;

  return new Promise<ImageRunOutcome>((resolve) => {
    let settled = false;
    let pollTimer: NodeJS.Timeout | null = null;
    let timeoutTimer: NodeJS.Timeout | null = null;

    const cleanup = () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      const set = waiters.get(runId);
      if (set) {
        set.delete(onNotify);
        if (set.size === 0) waiters.delete(runId);
      }
      opts?.signal?.removeEventListener("abort", onAbort);
    };

    const finish = (outcome: ImageRunOutcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    const onNotify = (outcome: ImageRunOutcome) => {
      // Confirm durable state rather than trusting an unverified notification.
      const durable = readDurableImageOutcome(runId, db);
      if (durable) finish(durable);
      else if (outcome.ok) {
        // Never emit a positive result unless committed in SQLite.
        return;
      }
    };

    const onAbort = () => {
      const durable = readDurableImageOutcome(runId, db);
      if (durable) {
        finish(durable);
        return;
      }
      finish({
        ok: false,
        statusCode: 202,
        response: { pending: true, runId, status: "running" },
      });
    };

    const set = waiters.get(runId) ?? new Set();
    set.add(onNotify);
    waiters.set(runId, set);

    if (opts?.signal) {
      if (opts.signal.aborted) {
        onAbort();
        return;
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    pollTimer = setInterval(() => {
      try {
        const durable = readDurableImageOutcome(runId, db);
        if (durable) finish(durable);
      } catch {
        // DB closed during teardown; stop polling cleanly.
        finish({
          ok: false,
          statusCode: 503,
          response: { error: { code: "unavailable", message: "Server shutting down" } },
        });
      }
    }, pollMs);
    pollTimer.unref?.();

    timeoutTimer = setTimeout(() => {
      const durable = readDurableImageOutcome(runId, db);
      if (durable) {
        finish(durable);
        return;
      }
      finish({
        ok: false,
        statusCode: 202,
        response: { pending: true, runId, status: "running" },
      });
    }, timeoutMs);
    timeoutTimer.unref?.();
  });
}

export interface ExecuteImageDeps {
  db: Database.Database;
  vault: SecretVault;
  blobs: BlobStore;
  now?: () => number;
}

interface FrozenImageJob {
  operation: "image_generate" | "image_edit";
  userId: string;
  idempotencyKey: string;
  requestDigest: string;
  connectionId: string;
  modelId: string;
  /** Mandatory accepted destination revision (decoder invariant, §A). */
  connectionConfigRevision: number;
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
  /** §R05: owning attachment id — the live dependency of an edit. */
  sourceAttachmentId?: string | null;
  sourceMimeType?: string;
  sourcePixelHash?: string;
  isMasked?: boolean;
  maskBlobRef?: string | null;
}

function assertPendingIdempotency(
  db: Database.Database,
  userId: string,
  idempotencyKey: string,
  requestDigest: string,
  runId: string,
): void {
  const row = db
    .prepare("SELECT request_digest, response_json FROM idempotency WHERE user_id = ? AND key = ?")
    .get(userId, idempotencyKey) as { request_digest: string; response_json: string } | undefined;
  if (!row || row.request_digest !== requestDigest) {
    throw new FencedRollbackError("lease_lost");
  }
  const parsed = JSON.parse(row.response_json) as Record<string, unknown>;
  if (!parsed["pending"] || parsed["runId"] !== runId) {
    throw new FencedRollbackError("already_terminal");
  }
}

/**
 * Single durable execution owner for image generation and regional/whole-image
 * edits. Invoked strictly by RunWorker under its lease, reusing
 * reserveModelAttempt, markAttemptDispatched, settleAttemptReceipt, and
 * transactional fenced publication via finalizeRunFenced.
 */
export async function executeImageRun(
  deps: ExecuteImageDeps,
  runId: string,
  signal: AbortSignal,
  lease: LeaseToken,
): Promise<void> {
  const repo = new Repository(deps.db);
  const nowFn = deps.now ?? (() => Date.now());
  const run = repo.runs.getRun(runId);
  if (!run) return;
  // ONE decode path (§A): the accepted-input decoder classifies the job and
  // fails closed for legacy/unbound shapes before any connection lookup.
  const decoded = decodeAcceptedInput(run.frozen_input_json);
  if (!decoded.executable || (decoded.job.operation !== "image_generate" && decoded.job.operation !== "image_edit")) {
    const message = decoded.executable
      ? "This run is not an image operation"
      : decoded.message;
    finalizeFail(repo, runId, lease, nowFn(), signal, message);
    return;
  }
  const frozen = decoded.job as unknown as FrozenImageJob;

  const fail = (message: string, statusCode = 422, attemptToRefund?: string): void => {
    // Confirmed pre-I/O failure: the reserved attempt never reached the
    // transport, so its hold is refunded idempotently (§review round 3
    // item 3). Uncertain outcomes keep the hold (markAttemptUncertain).
    if (attemptToRefund) {
      cancelPreDispatchAttempt(deps.db, attemptToRefund);
    }
    const fin = repo.runs.finalizeRunFenced({
      runId,
      state: signal.aborted ? "cancelled" : "failed",
      error: message,
      leaseOwner: lease.owner,
      fencingGeneration: lease.fencingGeneration,
      nowMs: nowFn(),
    });
    if (!fin.ok) {
      // Lost lease or already terminal: never emit a stale failure to waiters.
      return;
    }
    notifyWaiters(runId, {
      ok: false,
      statusCode: signal.aborted ? 409 : statusCode,
      response: { error: { code: signal.aborted ? "cancelled" : "unprocessable", message } },
    });
  };

  const conn = repo.catalog.getConnection(frozen.connectionId) as Record<string, unknown> | null;
  if (!conn || conn["enabled"] === 0) {
    fail("Image provider connection is unavailable or disabled");
    return;
  }
  // Destination binding is guaranteed by the decoder (§A): a job without an
  // accepted revision never reaches here, so this cast is a narrowing of a
  // decoded-invariant, not a bypass.
  const acceptedImageRevision = frozen.connectionConfigRevision;
  const currentRevision = repo.catalog.getConnectionRevision(frozen.connectionId);
  if (currentRevision != null && currentRevision !== acceptedImageRevision) {
    fail("Image connection was reconfigured after this run was accepted");
    return;
  }
  const secretRef = conn["secret_ref"] as string | null | undefined;
  const apiKey = secretRef ? deps.vault.decrypt(secretRef) : undefined;
  const baseUrl = String(conn["base_url"]);

  // Edit preparation completes BEFORE the final reservation + dispatch
  // transition (§review round 3 item 3): missing bytes, decode failure or
  // mask conversion failure must produce ZERO dispatched attempt rows and
  // ZERO holds. The post-preparation liveness re-check below still runs
  // after the async wait so drift during preparation stops dispatch.
  let editPrep: { decodedSource: DecodedImage; providerMaskPng: Buffer | null } | null = null;
  if (frozen.operation === "image_edit") {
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
    editPrep = { decodedSource, providerMaskPng };
  }

  // §R05: image deps are derived from the ACCEPTED job, not asserted empty.
  // The edit's source attachment (asset ownership) is a live dependency —
  // deleting the attachment must stop the edit at reservation. Generation
  // carries only the user prompt, so its dep set is genuinely empty (the
  // decoder proved independence by construction: prompt + parameters only).
  const imageResourceDeps: Array<{ kind: "attachment"; id: string } | { kind: "source"; id: string }> =
    frozen.operation === "image_edit" && typeof frozen.sourceAttachmentId === "string" && frozen.sourceAttachmentId.length > 0
      ? [{ kind: "attachment" as const, id: frozen.sourceAttachmentId }]
      : [];
  const resv = reserveModelAttempt(deps.db, {
    executingRunId: runId,
    lease,
    connectionId: frozen.connectionId,
    acceptedConnectionRevision: acceptedImageRevision,
    resourceDeps: imageResourceDeps,
  });
  if (!resv.ok) {
    fail(resv.message);
    return;
  }
  const attemptId = resv.attemptId;

  const adapter = new OpenAiImagesAdapter({ baseUrl, apiKey });

  if (frozen.operation === "image_generate") {
    let providerOut;
    try {
      // Final attempt transition immediately before the transport (§C3):
      // no async work between the fence check and the outbound request.
      markAttemptDispatched(deps.db, attemptId);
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

    // Settle confirmed provider usage BEFORE fenced publication so real cost is
    // preserved even if a stale/superseded worker is blocked from publishing.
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

    if (signal.aborted) {
      fail("Image generation was cancelled before publication", 409);
      return;
    }

    // Stage immutable blobs outside the SQLite write transaction.
    const blobHash = deps.blobs.put(decoded.storedBytes);
    const normHash = decoded.orientationApplied
      ? blobHash
      : decoded.hasMetadata
        ? deps.blobs.put(decoded.normalizedPng)
        : blobHash;
    const attachmentId = newId("att");
    const assetId = newId("img");
    const revisionId = newId("irev");
    const nowMs = nowFn();
    const now = new Date(nowMs).toISOString();
    const title = frozen.title?.trim() || frozen.prompt.trim().slice(0, 60) || "Generated image";

    const response: Record<string, unknown> = {
      assetId,
      revisionId,
      attachmentId,
      runId,
      chatId: frozen.chatId,
      branchId: frozen.branchId,
      projectId: frozen.projectId,
      width: decoded.width,
      height: decoded.height,
      mimeType: decoded.storedMimeType,
      pixelHash: decoded.pixelHash,
      requestId: providerOut.requestId,
      revisedPrompt: providerOut.revisedPrompt,
    };

    const fin = repo.runs.finalizeRunFenced({
      runId,
      state: "completed",
      leaseOwner: lease.owner,
      fencingGeneration: lease.fencingGeneration,
      nowMs,
      onAuthorized: () => {
        if (signal.aborted) throw new FencedRollbackError("aborted");
        assertPendingIdempotency(deps.db, frozen.userId, frozen.idempotencyKey, frozen.requestDigest, runId);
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
        const upd = deps.db
          .prepare("UPDATE idempotency SET response_json = ? WHERE user_id = ? AND key = ? AND request_digest = ?")
          .run(JSON.stringify(response), frozen.userId, frozen.idempotencyKey, frozen.requestDigest);
        if (upd.changes !== 1) throw new FencedRollbackError("lease_lost");
      },
    });

    if (!fin.ok) {
      // Stale/superseded worker: every publication write was rolled back.
      // Do NOT emit success or notify waiters with stale data.
      return;
    }
    notifyWaiters(runId, { ok: true, statusCode: 201, response });
    return;
  }

  // --- image_edit ---
  // Preparation already completed before the reservation (§review round 3
  // item 3). Re-verify destination liveness after the async wait (§C3): a
  // disable, rotation or revision drift during preparation stops before
  // dispatch — the reserved attempt is refunded as provably unused.
  const decodedSource = editPrep!.decodedSource;
  const internalMaskPng = frozen.maskBlobRef ? deps.blobs.get(frozen.maskBlobRef) : null;
  const providerMaskPng = editPrep!.providerMaskPng;
  const postPrepRevision = repo.catalog.getConnectionRevision(frozen.connectionId);
  const postPrepConn = repo.catalog.getConnection(frozen.connectionId) as Record<string, unknown> | null;
  if (!postPrepConn || postPrepConn["enabled"] === 0) {
    // Confirmed pre-I/O failure: refund the reserved attempt (zero hold).
    fail("Image provider connection is unavailable or disabled", 422, attemptId);
    return;
  }
  if (postPrepRevision != null && postPrepRevision !== acceptedImageRevision) {
    fail("Image connection was reconfigured after this run was accepted", 422, attemptId);
    return;
  }

  let providerOut;
  try {
    // Final attempt transition immediately before the transport (§C3):
    // preparation and liveness re-verification are complete; no async
    // work remains between the transition and the outbound request.
    markAttemptDispatched(deps.db, attemptId);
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

  // Settle confirmed provider usage BEFORE fenced publication.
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

  if (signal.aborted) {
    fail("Image edit was cancelled before publication", 409);
    return;
  }

  const blobHash = deps.blobs.put(finalPng);
  const revisionId = newId("irev");
  const nowMs = nowFn();
  const now = new Date(nowMs).toISOString();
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

  const fin = repo.runs.finalizeRunFenced({
    runId,
    state: "completed",
    leaseOwner: lease.owner,
    fencingGeneration: lease.fencingGeneration,
    nowMs,
    onAuthorized: () => {
      if (signal.aborted) throw new FencedRollbackError("aborted");
      assertPendingIdempotency(deps.db, frozen.userId, frozen.idempotencyKey, frozen.requestDigest, runId);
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
      const upd = deps.db
        .prepare("UPDATE idempotency SET response_json = ? WHERE user_id = ? AND key = ? AND request_digest = ?")
        .run(JSON.stringify(response), frozen.userId, frozen.idempotencyKey, frozen.requestDigest);
      if (upd.changes !== 1) throw new FencedRollbackError("lease_lost");
    },
  });

  if (!fin.ok) {
    return;
  }
  notifyWaiters(runId, { ok: true, statusCode: 201, response });
}
