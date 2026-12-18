import { z } from "zod";
import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ID, IdempotencyKey, ImageCapabilities } from "@noesis/contracts";
import { OpenAiImagesAdapter } from "@noesis/providers";
import { defaultBudgetFor } from "@noesis/runtime";
import { newId } from "@noesis/sources";
import type { ServerContext } from "../context.js";
import { Repository } from "../db/repository.js";
import {
  boxToMaskPng,
  clampPixelBox,
  compositeAndVerifyMaskedEdit,
  decodeAndValidateImage,
  toOpenAiAlphaMaskPng,
  unionMasksPng,
} from "../storage/images.js";
import {
  markAttemptDispatched,
  markAttemptUncertain,
  reserveModelAttempt,
  settleAttemptReceipt,
} from "../runs/dispatch-attempt.js";
import { conflict, notFound, unprocessable, validate } from "./http.js";

function digest(obj: unknown): string {
  return createHash("sha256").update(JSON.stringify(obj)).digest("hex");
}

const CreateSelectionSchema = z.object({
  label: z.string().min(1).max(80),
  note: z.string().max(2000).default(""),
  kind: z.enum(["point", "rect", "brush", "lasso"]),
  bbox: z.object({
    x: z.number().nonnegative(),
    y: z.number().nonnegative(),
    width: z.number().positive(),
    height: z.number().positive(),
  }),
  geometry: z.record(z.string(), z.unknown()).default({}),
  /** Optional base64-encoded PNG internal mask (0=protected, >0=selected) matching revision dimensions. */
  maskBase64: z.string().max(15_000_000).optional(),
  chatId: ID.nullable().optional(),
  branchId: ID.nullable().optional(),
});

const UpdateSelectionSchema = z.object({
  label: z.string().min(1).max(80).optional(),
  note: z.string().max(2000).optional(),
});

const GenerateImageSchema = z.object({
  modelRefId: ID.optional(),
  connectionId: ID.optional(),
  modelId: z.string().min(1).max(200).optional(),
  prompt: z.string().min(1).max(10_000),
  size: z.string().max(32).optional(),
  title: z.string().max(200).optional(),
  chatId: ID.nullable().optional(),
  branchId: ID.nullable().optional(),
  idempotencyKey: IdempotencyKey,
});

const EditImageSchema = z.object({
  modelRefId: ID.optional(),
  connectionId: ID.optional(),
  modelId: z.string().min(1).max(200).optional(),
  prompt: z.string().min(1).max(10_000),
  sourceRevisionId: ID.optional(),
  expectedHeadRevisionId: ID.optional(),
  selectionIds: z.array(ID).max(12).default([]),
  /** Optional inline base64 internal mask PNG (0=protected, >0=editable). */
  maskBase64: z.string().max(15_000_000).optional(),
  size: z.string().max(32).optional(),
  idempotencyKey: IdempotencyKey,
});

const AcceptRevisionSchema = z.object({
  expectedHeadRevisionId: ID.nullable().optional(),
});

function parseImageCaps(raw: string | null | undefined): z.infer<typeof ImageCapabilities> {
  if (!raw) {
    return ImageCapabilities.parse({});
  }
  try {
    return ImageCapabilities.parse(JSON.parse(raw));
  } catch {
    return ImageCapabilities.parse({});
  }
}

function resolveImageModel(
  ctx: ServerContext,
  repo: Repository,
  input: { modelRefId?: string; connectionId?: string; modelId?: string },
):
  | {
      ok: true;
      connectionId: string;
      modelId: string;
      baseUrl: string;
      apiKey: string | undefined;
      capabilities: z.infer<typeof ImageCapabilities>;
    }
  | { ok: false; message: string } {
  let connectionId = input.connectionId ?? null;
  let modelId = input.modelId ?? null;
  let capJson: string | null = null;

  if (input.modelRefId) {
    const row = ctx.db
      .prepare("SELECT connection_id, model_id, image_capabilities_json FROM models WHERE id = ?")
      .get(input.modelRefId) as
      | { connection_id: string; model_id: string; image_capabilities_json: string | null }
      | undefined;
    if (!row) return { ok: false, message: "Selected image model no longer exists in the catalog" };
    connectionId = row.connection_id;
    modelId = row.model_id;
    capJson = row.image_capabilities_json;
  } else if (connectionId && modelId) {
    const row = ctx.db
      .prepare("SELECT image_capabilities_json FROM models WHERE connection_id = ? AND model_id = ?")
      .get(connectionId, modelId) as { image_capabilities_json: string | null } | undefined;
    capJson = row?.image_capabilities_json ?? null;
  } else {
    return { ok: false, message: "Select a configured image model before generating or editing" };
  }

  const conn = repo.getConnection(connectionId) as Record<string, unknown> | null;
  if (!conn || conn["enabled"] === 0) {
    return { ok: false, message: "Image provider connection is unavailable or disabled" };
  }
  const secretRef = conn["secret_ref"] as string | null | undefined;
  const apiKey = secretRef ? ctx.vault.decrypt(secretRef) : undefined;
  return {
    ok: true,
    connectionId,
    modelId,
    baseUrl: String(conn["base_url"]),
    apiKey,
    capabilities: parseImageCaps(capJson),
  };
}

/**
 * Thin authenticated routes for Stage 2 (region selections & inspection) and
 * Stage 3 (image generation, masked regional editing, candidate accept/reject/restore).
 */
export function registerImageRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  repo: Repository,
  currentUser: (req: FastifyRequest) => string,
): void {
  // List image assets scoped to owner (and optionally chat/project).
  app.get("/api/v1/images", async (request) => {
    const userId = currentUser(request);
    const { chatId, projectId } = request.query as { chatId?: string; projectId?: string };
    const where = ["a.owner_user_id = ?"];
    const params: unknown[] = [userId];
    if (chatId) {
      where.push("a.chat_id = ?");
      params.push(chatId);
    }
    if (projectId) {
      where.push("a.project_id = ?");
      params.push(projectId);
    }
    const rows = ctx.db
      .prepare(
        `SELECT a.*, r.width, r.height, r.mime_type, r.operation AS head_operation, r.status AS head_status
         FROM image_assets a
         LEFT JOIN image_revisions r ON r.id = a.head_revision_id
         WHERE ${where.join(" AND ")}
         ORDER BY a.updated_at DESC`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return { images: rows };
  });

  // Get one image asset with all immutable revisions and selections.
  app.get("/api/v1/images/:assetId", async (request, reply) => {
    const { assetId } = request.params as { assetId: string };
    const userId = currentUser(request);
    const asset = ctx.db
      .prepare("SELECT * FROM image_assets WHERE id = ? AND owner_user_id = ?")
      .get(assetId, userId) as Record<string, unknown> | undefined;
    if (!asset) return notFound(reply, "Image asset not found");
    const revisions = ctx.db
      .prepare("SELECT * FROM image_revisions WHERE asset_id = ? ORDER BY created_at ASC")
      .all(assetId) as Array<Record<string, unknown>>;
    const revIds = revisions.map((r) => String(r["id"]));
    const selections =
      revIds.length > 0
        ? (ctx.db
            .prepare(
              `SELECT * FROM image_selections WHERE owner_user_id = ? AND revision_id IN (${revIds.map(() => "?").join(",")}) ORDER BY created_at ASC`,
            )
            .all(userId, ...revIds) as Array<Record<string, unknown>>)
        : [];
    return { asset, revisions, selections };
  });

  // Serve authorized bytes for a specific immutable image revision.
  app.get("/api/v1/images/revisions/:revisionId/content", async (request, reply) => {
    const { revisionId } = request.params as { revisionId: string };
    const userId = currentUser(request);
    const row = ctx.db
      .prepare(
        `SELECT r.blob_ref, r.mime_type
         FROM image_revisions r
         JOIN image_assets a ON a.id = r.asset_id
         WHERE r.id = ? AND a.owner_user_id = ?`,
      )
      .get(revisionId, userId) as { blob_ref: string; mime_type: string } | undefined;
    if (!row) return notFound(reply, "Image revision not found");
    const bytes = ctx.blobs.get(row.blob_ref);
    if (!bytes) return notFound(reply, "Image bytes missing");
    reply.header("content-type", row.mime_type);
    reply.header("cache-control", "private, max-age=3600");
    reply.header("x-content-type-options", "nosniff");
    return reply.send(Buffer.from(bytes));
  });

  // Save a region selection (point, rect, brush, lasso) tied to a specific immutable revision.
  app.post("/api/v1/images/revisions/:revisionId/selections", async (request, reply) => {
    const { revisionId } = request.params as { revisionId: string };
    const body = validate(CreateSelectionSchema, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const rev = ctx.db
      .prepare(
        `SELECT r.id, r.width, r.height, a.id AS asset_id, a.chat_id, a.branch_id, a.attachment_id
         FROM image_revisions r
         JOIN image_assets a ON a.id = r.asset_id
         WHERE r.id = ? AND a.owner_user_id = ?`,
      )
      .get(revisionId, userId) as
      | {
          id: string;
          width: number;
          height: number;
          asset_id: string;
          chat_id: string | null;
          branch_id: string | null;
          attachment_id: string | null;
        }
      | undefined;
    if (!rev) return notFound(reply, "Image revision not found");

    if (body.bbox.x >= rev.width || body.bbox.y >= rev.height) {
      return unprocessable(reply, "Selection bounding box is outside image bounds");
    }
    const clamped = clampPixelBox(body.bbox, rev.width, rev.height);
    const normBbox = {
      x: clamped.x,
      y: clamped.y,
      width: clamped.width,
      height: clamped.height,
      nx: clamped.x / rev.width,
      ny: clamped.y / rev.height,
      nw: clamped.width / rev.width,
      nh: clamped.height / rev.height,
    };

    let maskBlobRef: string | null = null;
    if (body.maskBase64) {
      const maskBytes = new Uint8Array(Buffer.from(body.maskBase64, "base64"));
      const decoded = await decodeAndValidateImage(maskBytes, "image/png", "mask.png");
      if (decoded.kind !== "valid_image") {
        return unprocessable(reply, "Invalid selection mask PNG");
      }
      if (decoded.width !== rev.width || decoded.height !== rev.height) {
        return unprocessable(reply, `Selection mask dimensions (${decoded.width}x${decoded.height}) must match image (${rev.width}x${rev.height})`);
      }
      maskBlobRef = ctx.blobs.put(maskBytes);
    }

    const id = newId("isel");
    const now = new Date().toISOString();
    ctx.db
      .prepare(
        `INSERT INTO image_selections (
           id, owner_user_id, chat_id, branch_id, attachment_id, revision_id,
           label, note, kind, bbox_json, geometry_json, mask_blob_ref, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        userId,
        body.chatId ?? rev.chat_id,
        body.branchId ?? rev.branch_id,
        rev.attachment_id,
        revisionId,
        body.label,
        body.note,
        body.kind,
        JSON.stringify(normBbox),
        JSON.stringify(body.geometry),
        maskBlobRef,
        now,
        now,
      );
    const created = ctx.db.prepare("SELECT * FROM image_selections WHERE id = ?").get(id);
    return reply.code(201).send({ selection: created });
  });

  app.patch("/api/v1/images/selections/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(UpdateSelectionSchema, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const existing = ctx.db
      .prepare("SELECT id FROM image_selections WHERE id = ? AND owner_user_id = ?")
      .get(id, userId);
    if (!existing) return notFound(reply, "Selection not found");
    const sets: string[] = ["updated_at = ?"];
    const vals: unknown[] = [new Date().toISOString()];
    if (body.label !== undefined) {
      sets.push("label = ?");
      vals.push(body.label);
    }
    if (body.note !== undefined) {
      sets.push("note = ?");
      vals.push(body.note);
    }
    vals.push(id);
    ctx.db.prepare(`UPDATE image_selections SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
    return { selection: ctx.db.prepare("SELECT * FROM image_selections WHERE id = ?").get(id) };
  });

  app.delete("/api/v1/images/selections/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const userId = currentUser(request);
    const res = ctx.db.prepare("DELETE FROM image_selections WHERE id = ? AND owner_user_id = ?").run(id, userId);
    if (res.changes === 0) return notFound(reply, "Selection not found");
    return { ok: true };
  });

  // --- Stage 3: Image Generation (OpenAI Images-compatible, durable attempts & budgets) ---

  app.post("/api/v1/images/generate", async (request, reply) => {
    const body = validate(GenerateImageSchema, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const requestDigest = digest({ op: "image_generate", body });

    const replay = repo.findByIdempotency(userId, body.idempotencyKey);
    if (replay) {
      if (replay.request_digest === requestDigest) {
        return reply.code(201).send(JSON.parse(replay.response_json));
      }
      return conflict(reply, "Idempotency key reused with a different payload");
    }

    const resolved = resolveImageModel(ctx, repo, body);
    if (!resolved.ok) return unprocessable(reply, resolved.message);
    if (!resolved.capabilities.generate) {
      return unprocessable(
        reply,
        `Model "${resolved.modelId}" is not configured for image generation; enable generate capability in Settings → Connections`,
      );
    }
    const size = body.size ?? resolved.capabilities.allowedSizes[0] ?? "1024x1024";
    if (resolved.capabilities.allowedSizes.length > 0 && !resolved.capabilities.allowedSizes.includes(size)) {
      return unprocessable(reply, `Size "${size}" is not in allowed sizes (${resolved.capabilities.allowedSizes.join(", ")})`);
    }

    // Create a tracked run + reserve a durable attempt BEFORE network I/O.
    let chatId = body.chatId ?? null;
    let branchId = body.branchId ?? null;
    let projectId: string | null = null;
    if (chatId) {
      const chat = repo.getChat(chatId);
      if (!chat) return notFound(reply, "Chat not found");
      projectId = chat.project_id ?? null;
      branchId = branchId ?? chat.active_branch_id ?? repo.listBranches(chatId)[0]?.id ?? null;
    }

    const runId = chatId && branchId
      ? repo.createRun({
          chatId,
          branchId,
          parentMessageId: null,
          workScope: "chat",
          connectionId: resolved.connectionId,
          modelId: resolved.modelId,
          budget: { ...defaultBudgetFor("chat"), maxModelCalls: 1 },
          frozenInput: { operation: "image_generate", prompt: body.prompt, size },
        }).id
      : null;

    let attemptId: string | null = null;
    if (runId) {
      const resv = reserveModelAttempt(ctx.db, { executingRunId: runId });
      if (!resv.ok) return unprocessable(reply, resv.message);
      attemptId = resv.attemptId;
      markAttemptDispatched(ctx.db, attemptId);
    }

    const adapter = new OpenAiImagesAdapter({
      baseUrl: resolved.baseUrl,
      apiKey: resolved.apiKey,
    });
    const controller = new AbortController();
    let providerOut;
    try {
      providerOut = await adapter.generate({ model: resolved.modelId, prompt: body.prompt, size }, controller.signal);
    } catch (err) {
      if (attemptId) markAttemptUncertain(ctx.db, attemptId, String(err));
      if (runId) repo.updateRunState(runId, "failed", 0, String(err));
      return unprocessable(reply, (err as { message?: string })?.message ?? String(err));
    }

    // Validate provider-returned image bytes through our authoritative sharp decoder.
    const decoded = await decodeAndValidateImage(providerOut.bytes, "image/png", "generated.png");
    if (decoded.kind !== "valid_image") {
      if (attemptId && runId) {
        settleAttemptReceipt(ctx.db, {
          attemptId,
          rootRunId: runId,
          executingRunId: runId,
          userId,
          connectionId: resolved.connectionId,
          modelId: resolved.modelId,
          finishReason: "error",
          usage: null,
        });
      }
      return unprocessable(reply, decoded.kind === "invalid_image" ? decoded.message : "Provider returned invalid image data");
    }

    if (attemptId && runId) {
      settleAttemptReceipt(ctx.db, {
        attemptId,
        rootRunId: runId,
        executingRunId: runId,
        userId,
        connectionId: resolved.connectionId,
        modelId: resolved.modelId,
        finishReason: "stop",
        usage: providerOut.usage
          ? {
              inputTokens: providerOut.usage.inputTokens ?? 0,
              outputTokens: providerOut.usage.outputTokens ?? 0,
              reasoningTokens: null,
            }
          : null,
      });
      repo.updateRunState(runId, "completed", 0);
    }

    const blobHash = ctx.blobs.put(decoded.storedBytes);
    const normHash = decoded.orientationApplied ? blobHash : ctx.blobs.put(decoded.normalizedPng);
    const attachmentId = newId("att");
    const assetId = newId("img");
    const revisionId = newId("irev");
    const now = new Date().toISOString();
    const title = body.title?.trim() || body.prompt.trim().slice(0, 60) || "Generated image";

    const response = {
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

    const tx = ctx.db.transaction(() => {
      ctx.db
        .prepare(
          `INSERT INTO attachments (
             id, chat_id, project_id, owner_user_id, branch_id, message_id,
             filename, mime_type, byte_size, blob_ref, source_id, source_version_id,
             width, height, pixel_hash, normalized_blob_ref, created_at
           ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)`,
        )
        .run(
          attachmentId,
          chatId,
          projectId,
          userId,
          branchId,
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
      ctx.db
        .prepare(
          `INSERT INTO image_assets (
             id, owner_user_id, chat_id, project_id, branch_id, attachment_id,
             head_revision_id, title, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(assetId, userId, chatId, projectId, branchId, attachmentId, revisionId, title, now, now);
      ctx.db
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
          body.prompt,
          resolved.modelId,
          resolved.connectionId,
          runId,
          JSON.stringify({ size, requestId: providerOut.requestId, revisedPrompt: providerOut.revisedPrompt }),
          now,
        );
      repo.saveIdempotency(userId, body.idempotencyKey, requestDigest, response);
    });
    tx();

    return reply.code(201).send(response);
  });

  // --- Stage 3: Whole-image or Regional Masked Edit (local 4-channel RGBA preservation) ---

  app.post("/api/v1/images/:assetId/edit", async (request, reply) => {
    const { assetId } = request.params as { assetId: string };
    const body = validate(EditImageSchema, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const requestDigest = digest({ op: "image_edit", assetId, body });

    const replay = repo.findByIdempotency(userId, body.idempotencyKey);
    if (replay) {
      if (replay.request_digest === requestDigest) {
        return reply.code(201).send(JSON.parse(replay.response_json));
      }
      return conflict(reply, "Idempotency key reused with a different payload");
    }

    const asset = ctx.db
      .prepare("SELECT * FROM image_assets WHERE id = ? AND owner_user_id = ?")
      .get(assetId, userId) as
      | {
          id: string;
          chat_id: string | null;
          branch_id: string | null;
          head_revision_id: string | null;
          title: string;
        }
      | undefined;
    if (!asset) return notFound(reply, "Image asset not found");

    const sourceRevId = body.sourceRevisionId ?? asset.head_revision_id;
    if (!sourceRevId) return unprocessable(reply, "Image asset has no source revision");
    const sourceRev = ctx.db
      .prepare("SELECT * FROM image_revisions WHERE id = ? AND asset_id = ?")
      .get(sourceRevId, assetId) as
      | { id: string; blob_ref: string; width: number; height: number; mime_type: string; pixel_hash: string }
      | undefined;
    if (!sourceRev) return notFound(reply, "Source image revision not found");

    const sourceBytes = ctx.blobs.get(sourceRev.blob_ref);
    if (!sourceBytes) return unprocessable(reply, "Source revision bytes are missing");

    const resolved = resolveImageModel(ctx, repo, body);
    if (!resolved.ok) return unprocessable(reply, resolved.message);

    const isMasked = body.selectionIds.length > 0 || Boolean(body.maskBase64);
    if (isMasked && !resolved.capabilities.maskedEdit) {
      return unprocessable(reply, `Model "${resolved.modelId}" is not configured for regional masked edits`);
    }
    if (!isMasked && !resolved.capabilities.edit) {
      return unprocessable(reply, `Model "${resolved.modelId}" is not configured for image edits`);
    }

    // Build internal source-sized mask (0 = protected, 255 = editable) if regional edit.
    let internalMaskPng: Buffer | null = null;
    let maskBlobRef: string | null = null;
    if (isMasked) {
      const masks: Uint8Array[] = [];
      if (body.maskBase64) {
        const mBytes = new Uint8Array(Buffer.from(body.maskBase64, "base64"));
        const mDec = await decodeAndValidateImage(mBytes, "image/png", "mask.png");
        if (mDec.kind !== "valid_image" || mDec.width !== sourceRev.width || mDec.height !== sourceRev.height) {
          return unprocessable(reply, "Provided edit mask is invalid or does not match source image dimensions");
        }
        masks.push(mBytes);
      }
      for (const selId of body.selectionIds) {
        const sel = ctx.db
          .prepare("SELECT * FROM image_selections WHERE id = ? AND owner_user_id = ? AND revision_id = ?")
          .get(selId, userId, sourceRev.id) as
          | { id: string; kind: string; bbox_json: string; mask_blob_ref: string | null }
          | undefined;
        if (!sel) {
          return unprocessable(reply, `Selection ${selId} not found on revision ${sourceRev.id}`);
        }
        if (sel.kind === "point") {
          return unprocessable(reply, "A masked edit requires a non-empty area selection, not a point");
        }
        if (sel.mask_blob_ref) {
          const mb = ctx.blobs.get(sel.mask_blob_ref);
          if (!mb) return unprocessable(reply, `Mask bytes missing for selection ${selId}`);
          masks.push(mb);
        } else {
          const box = JSON.parse(sel.bbox_json) as { x: number; y: number; width: number; height: number };
          masks.push(await boxToMaskPng(sourceRev.width, sourceRev.height, box));
        }
      }
      const unioned = await unionMasksPng(sourceRev.width, sourceRev.height, masks);
      if (unioned.selectedPixels === 0) {
        return unprocessable(reply, "Masked edit requires a non-empty selected area");
      }
      internalMaskPng = unioned.maskPng;
      maskBlobRef = ctx.blobs.put(internalMaskPng);
    }

    // Prepare upright source PNG + OpenAI alpha-polarity mask (alpha=0 editable, alpha=255 protected).
    const decodedSource = await decodeAndValidateImage(sourceBytes, sourceRev.mime_type, "source.png");
    if (decodedSource.kind !== "valid_image") {
      return unprocessable(reply, "Source image revision could not be decoded");
    }
    const providerMaskPng = internalMaskPng ? await toOpenAiAlphaMaskPng(internalMaskPng) : null;

    // Reserve durable attempt before network I/O when linked to a chat/branch.
    const runId =
      asset.chat_id && asset.branch_id
        ? repo.createRun({
            chatId: asset.chat_id,
            branchId: asset.branch_id,
            parentMessageId: null,
            workScope: "chat",
            connectionId: resolved.connectionId,
            modelId: resolved.modelId,
            budget: { ...defaultBudgetFor("chat"), maxModelCalls: 1 },
            frozenInput: { operation: "image_edit", assetId, sourceRevisionId: sourceRev.id, prompt: body.prompt, isMasked },
          }).id
        : null;

    let attemptId: string | null = null;
    if (runId) {
      const resv = reserveModelAttempt(ctx.db, { executingRunId: runId });
      if (!resv.ok) return unprocessable(reply, resv.message);
      attemptId = resv.attemptId;
      markAttemptDispatched(ctx.db, attemptId);
    }

    const adapter = new OpenAiImagesAdapter({ baseUrl: resolved.baseUrl, apiKey: resolved.apiKey });
    let providerOut;
    try {
      providerOut = await adapter.edit(
        {
          model: resolved.modelId,
          prompt: body.prompt,
          imagePng: decodedSource.normalizedPng,
          maskPng: providerMaskPng,
          size: body.size,
        },
        new AbortController().signal,
      );
    } catch (err) {
      if (attemptId) markAttemptUncertain(ctx.db, attemptId, String(err));
      if (runId) repo.updateRunState(runId, "failed", 0, String(err));
      return unprocessable(reply, (err as { message?: string })?.message ?? String(err));
    }

    // Decode candidate and locally enforce 4-channel RGBA preservation outside mask.
    const rawCandidate = await decodeAndValidateImage(providerOut.bytes, "image/png", "candidate.png");
    if (rawCandidate.kind !== "valid_image") {
      return unprocessable(reply, rawCandidate.kind === "invalid_image" ? rawCandidate.message : "Provider returned invalid candidate image");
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
      changedInsideMask = finalPixelHash !== sourceRev.pixel_hash;
    }

    if (attemptId && runId) {
      settleAttemptReceipt(ctx.db, {
        attemptId,
        rootRunId: runId,
        executingRunId: runId,
        userId,
        connectionId: resolved.connectionId,
        modelId: resolved.modelId,
        finishReason: "stop",
        usage: providerOut.usage
          ? {
              inputTokens: providerOut.usage.inputTokens ?? 0,
              outputTokens: providerOut.usage.outputTokens ?? 0,
              reasoningTokens: null,
            }
          : null,
      });
      repo.updateRunState(runId, "completed", 0);
    }

    // Publish edit result as an explicit 'candidate' revision — NEVER automatically overwrite head_revision_id!
    const blobHash = ctx.blobs.put(finalPng);
    const revisionId = newId("irev");
    const now = new Date().toISOString();
    const response = {
      assetId,
      revisionId,
      parentRevisionId: sourceRev.id,
      status: "candidate",
      width: finalWidth,
      height: finalHeight,
      pixelHash: finalPixelHash,
      changedInsideMask,
      protectedPixelsVerified,
      requestId: providerOut.requestId,
    };

    const tx = ctx.db.transaction(() => {
      ctx.db
        .prepare(
          `INSERT INTO image_revisions (
             id, asset_id, parent_revision_id, operation, status, blob_ref, mask_blob_ref,
             mime_type, width, height, pixel_hash, prompt, model_id, connection_id, run_id,
             metadata_json, created_at
           ) VALUES (?, ?, ?, 'edit', 'candidate', ?, ?, 'image/png', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          revisionId,
          assetId,
          sourceRev.id,
          blobHash,
          maskBlobRef,
          finalWidth,
          finalHeight,
          finalPixelHash,
          body.prompt,
          resolved.modelId,
          resolved.connectionId,
          runId,
          JSON.stringify({
            isMasked,
            changedInsideMask,
            protectedPixelsVerified,
            requestId: providerOut.requestId,
          }),
          now,
        );
      ctx.db.prepare("UPDATE image_assets SET updated_at = ? WHERE id = ?").run(now, assetId);
      repo.saveIdempotency(userId, body.idempotencyKey, requestDigest, response);
    });
    tx();

    return reply.code(201).send(response);
  });

  // Explicit human review: Accept a candidate revision (CAS on expectedHeadRevisionId -> 409 on race).
  app.post("/api/v1/images/:assetId/revisions/:revisionId/accept", async (request, reply) => {
    const { assetId, revisionId } = request.params as { assetId: string; revisionId: string };
    const body = validate(AcceptRevisionSchema, request.body ?? {}, reply);
    if (!body) return;
    const userId = currentUser(request);

    const tx = ctx.db.transaction(() => {
      const asset = ctx.db
        .prepare("SELECT id, head_revision_id FROM image_assets WHERE id = ? AND owner_user_id = ?")
        .get(assetId, userId) as { id: string; head_revision_id: string | null } | undefined;
      if (!asset) return { kind: "not_found" as const, message: "Image asset not found" };
      const rev = ctx.db
        .prepare("SELECT id, status FROM image_revisions WHERE id = ? AND asset_id = ?")
        .get(revisionId, assetId) as { id: string; status: string } | undefined;
      if (!rev) return { kind: "not_found" as const, message: "Image revision not found" };
      if (body.expectedHeadRevisionId !== undefined && asset.head_revision_id !== body.expectedHeadRevisionId) {
        return {
          kind: "conflict" as const,
          message: "Image head revision changed; reload before accepting",
          actualHead: asset.head_revision_id,
        };
      }
      const now = new Date().toISOString();
      ctx.db.prepare("UPDATE image_revisions SET status = 'accepted' WHERE id = ?").run(revisionId);
      ctx.db.prepare("UPDATE image_assets SET head_revision_id = ?, updated_at = ? WHERE id = ?").run(revisionId, now, assetId);
      return { kind: "ok" as const, headRevisionId: revisionId };
    });

    const res = tx();
    if (res.kind === "not_found") return notFound(reply, res.message);
    if (res.kind === "conflict") return conflict(reply, res.message, { actualHeadRevisionId: res.actualHead });
    return { ok: true, assetId, headRevisionId: res.headRevisionId };
  });

  // Reject a candidate revision without altering the accepted head.
  app.post("/api/v1/images/:assetId/revisions/:revisionId/reject", async (request, reply) => {
    const { assetId, revisionId } = request.params as { assetId: string; revisionId: string };
    const userId = currentUser(request);
    const asset = ctx.db
      .prepare("SELECT id, head_revision_id FROM image_assets WHERE id = ? AND owner_user_id = ?")
      .get(assetId, userId) as { id: string; head_revision_id: string | null } | undefined;
    if (!asset) return notFound(reply, "Image asset not found");
    if (asset.head_revision_id === revisionId) {
      return conflict(reply, "Cannot reject the currently accepted head revision; restore an earlier revision instead");
    }
    const upd = ctx.db
      .prepare("UPDATE image_revisions SET status = 'rejected' WHERE id = ? AND asset_id = ?")
      .run(revisionId, assetId);
    if (upd.changes === 0) return notFound(reply, "Image revision not found");
    return { ok: true, assetId, revisionId, status: "rejected" };
  });

  // Restore an earlier revision as the current head without deleting newer history.
  app.post("/api/v1/images/:assetId/revisions/:revisionId/restore", async (request, reply) => {
    const { assetId, revisionId } = request.params as { assetId: string; revisionId: string };
    const userId = currentUser(request);
    const asset = ctx.db
      .prepare("SELECT id FROM image_assets WHERE id = ? AND owner_user_id = ?")
      .get(assetId, userId);
    if (!asset) return notFound(reply, "Image asset not found");
    const rev = ctx.db
      .prepare("SELECT id FROM image_revisions WHERE id = ? AND asset_id = ?")
      .get(revisionId, assetId);
    if (!rev) return notFound(reply, "Image revision not found");
    const now = new Date().toISOString();
    ctx.db.prepare("UPDATE image_revisions SET status = 'accepted' WHERE id = ?").run(revisionId);
    ctx.db.prepare("UPDATE image_assets SET head_revision_id = ?, updated_at = ? WHERE id = ?").run(revisionId, now, assetId);
    return { ok: true, assetId, headRevisionId: revisionId };
  });
}
