import { z } from "zod";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ID, IdempotencyKey, ImageCapabilities } from "@noesis/contracts";
import type { ServerContext } from "../context.js";
import { Repository } from "../db/repository.js";
import { ImageStore } from "../db/images.js";
import { claimImageGenerateRun, claimImageEditRun, imageRequestDigest } from "../conversations/image-claims.js";
import {
  boxToMaskPng,
  clampPixelBox,
  decodeAndValidateImage,
  unionMasksPng,
} from "../storage/images.js";
import { waitForImageRun } from "../runs/execute-image.js";
import { conflict, notFound, unprocessable, validate } from "./http.js";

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
  /** Base64-encoded PNG internal mask (0=protected, >0=selected) matching revision dimensions. Required for lasso/brush. */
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
  projectId: ID.nullable().optional(),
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
  maskBase64: z.string().max(15_000_000).optional(),
  size: z.string().max(32).optional(),
  idempotencyKey: IdempotencyKey,
});

const AcceptRevisionSchema = z.object({
  expectedHeadRevisionId: ID,
});

const RestoreRevisionSchema = z.object({
  expectedHeadRevisionId: ID,
});

function resolveOwnedChatAndBranch(
  repo: Repository,
  chatId: string | null | undefined,
  branchId: string | null | undefined,
):
  | { ok: true; chatId: string | null; branchId: string | null; projectId: string | null }
  | { ok: false; code: 404 | 409 | 422; message: string } {
  if (!chatId && branchId) {
    return { ok: false, code: 422, message: "Branch requires a valid owning chat" };
  }
  if (!chatId) {
    return { ok: true, chatId: null, branchId: null, projectId: null };
  }
  const chat = repo.conversations.getChat(chatId);
  if (!chat) return { ok: false, code: 404, message: "Chat not found" };
  if (chat.temporary && chat.temporary_expires_at && chat.temporary_expires_at <= new Date().toISOString()) {
    return { ok: false, code: 404, message: "Temporary chat has expired" };
  }
  const branches = repo.conversations.listBranches(chatId);
  let resolvedBranchId = branchId ?? chat.active_branch_id ?? branches[0]?.id ?? null;
  if (branchId && !branches.some((b) => b.id === branchId)) {
    return { ok: false, code: 409, message: "Branch does not belong to the specified chat" };
  }
  if (!resolvedBranchId) {
    return { ok: false, code: 404, message: "Branch not found" };
  }
  return {
    ok: true,
    chatId: chat.id,
    branchId: resolvedBranchId,
    projectId: chat.project_id ?? null,
  };
}

function isAssetAccessible(
  db: ServerContext["db"],
  chatId: string | null,
): boolean {
  if (!chatId) return true;
  const chat = db
    .prepare("SELECT id, temporary, temporary_expires_at FROM chats WHERE id = ?")
    .get(chatId) as { id: string; temporary: number; temporary_expires_at: string | null } | undefined;
  if (!chat) return false;
  if (chat.temporary === 1 && chat.temporary_expires_at && chat.temporary_expires_at <= new Date().toISOString()) {
    return false;
  }
  return true;
}

function parseImageCaps(raw: string | null | undefined): z.infer<typeof ImageCapabilities> {
  if (!raw) return ImageCapabilities.parse({});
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
  | { ok: true; connectionId: string; modelId: string; connectionConfigRevision: number | null; capabilities: z.infer<typeof ImageCapabilities> }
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

  const conn = repo.catalog.getConnection(connectionId) as Record<string, unknown> | null;
  if (!conn || conn["enabled"] === 0) {
    return { ok: false, message: "Image provider connection is unavailable or disabled" };
  }
  return { ok: true, connectionId, modelId, capabilities: parseImageCaps(capJson), connectionConfigRevision: (conn["config_revision"] as number | null) ?? null };
}

/**
 * Thin authenticated image routes: parse, authorize, map store/claim results
 * onto HTTP, and serialize. SQL lives in `db/images.ts` (ImageStore) and the
 * idempotent claim transactions in `conversations/image-claims.ts`. Zero
 * provider network calls occur directly inside HTTP handlers.
 */
export function registerImageRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  repo: Repository,
  currentUser: (req: FastifyRequest) => string,
): void {
  const images = new ImageStore(ctx.db);

  app.get("/api/v1/images", async (request) => {
    const userId = currentUser(request);
    const { chatId, projectId } = request.query as { chatId?: string; projectId?: string };
    return { images: images.listAssets({ userId, chatId, projectId }) };
  });

  app.get("/api/v1/images/:assetId", async (request, reply) => {
    const { assetId } = request.params as { assetId: string };
    const userId = currentUser(request);
    const asset = images.getAssetForOwner(assetId, userId);
    if (!asset || !isAssetAccessible(ctx.db, (asset["chat_id"] as string | null) ?? null)) {
      return notFound(reply, "Image asset not found");
    }
    const revisions = images.listRevisions(assetId);
    const revIds = revisions.map((r) => String(r["id"]));
    const selections = images.listSelectionsForRevisions(userId, revIds);
    return { asset, revisions, selections };
  });

  app.get("/api/v1/images/revisions/:revisionId/content", async (request, reply) => {
    const { revisionId } = request.params as { revisionId: string };
    const userId = currentUser(request);
    const row = images.getRevisionContent(revisionId, userId);
    if (!row || !isAssetAccessible(ctx.db, row.chat_id)) return notFound(reply, "Image revision not found");
    const bytes = ctx.blobs.get(row.blob_ref);
    if (!bytes) return notFound(reply, "Image bytes missing");
    // Raster-only inline allowlist (mirrors attachments containment):
    // image revisions are model-generated but the mime type is stored
    // metadata — serve anything unexpected as an opaque download.
    const INLINE_SAFE_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
    const safeInline = INLINE_SAFE_MIME.has(String(row.mime_type).toLowerCase());
    reply.header("content-type", safeInline ? row.mime_type : "application/octet-stream");
    reply.header("content-disposition", `${safeInline ? "inline" : "attachment"}; filename="image"`);
    reply.header("content-security-policy", "default-src 'none'; sandbox");
    reply.header("cache-control", "private, max-age=3600");
    reply.header("x-content-type-options", "nosniff");
    return reply.send(Buffer.from(bytes));
  });

  app.post("/api/v1/images/revisions/:revisionId/selections", async (request, reply) => {
    const { revisionId } = request.params as { revisionId: string };
    const body = validate(CreateSelectionSchema, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const rev = images.getRevisionWithAsset(revisionId, userId);
    if (!rev || !isAssetAccessible(ctx.db, rev.chat_id)) return notFound(reply, "Image revision not found");

    const requestedChatId = body.chatId ?? rev.chat_id;
    const requestedBranchId = body.branchId ?? (requestedChatId === rev.chat_id ? rev.branch_id : null);
    if (requestedChatId || requestedBranchId) {
      const scope = resolveOwnedChatAndBranch(repo, requestedChatId, requestedBranchId);
      if (!scope.ok) {
        if (scope.code === 404) return notFound(reply, scope.message);
        if (scope.code === 409) return conflict(reply, scope.message);
        return unprocessable(reply, scope.message);
      }
      if (rev.chat_id && scope.chatId && rev.chat_id !== scope.chatId) {
        return notFound(reply, "Selection chat does not match image asset scope");
      }
    }

    if ((body.kind === "lasso" || body.kind === "brush") && !body.maskBase64) {
      return unprocessable(reply, `Freehand ${body.kind} selection requires a rasterized mask PNG`);
    }

    let maskBlobRef: string | null = null;
    let clamped = clampPixelBox(body.bbox, rev.width, rev.height);
    if (body.maskBase64) {
      const maskBytes = new Uint8Array(Buffer.from(body.maskBase64, "base64"));
      const decoded = await decodeAndValidateImage(maskBytes, "image/png", "mask.png");
      if (decoded.kind !== "valid_image") {
        return unprocessable(reply, "Invalid selection mask PNG");
      }
      if (decoded.width !== rev.width || decoded.height !== rev.height) {
        return unprocessable(
          reply,
          `Selection mask dimensions (${decoded.width}x${decoded.height}) must match image (${rev.width}x${rev.height})`,
        );
      }
      // Derive exact bounds authoritatively from the selected mask pixels.
      const unioned = await unionMasksPng(rev.width, rev.height, [maskBytes]);
      if (unioned.selectedPixels === 0 || !unioned.bbox) {
        return unprocessable(reply, "Selection mask contains no selected pixels");
      }
      clamped = unioned.bbox;
      maskBlobRef = ctx.blobs.put(unioned.maskPng);
    } else if (body.bbox.x >= rev.width || body.bbox.y >= rev.height) {
      return unprocessable(reply, "Selection bounding box is outside image bounds");
    }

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

    const created = images.createSelection({
      userId,
      chatId: body.chatId ?? rev.chat_id,
      branchId: body.branchId ?? rev.branch_id,
      attachmentId: rev.attachment_id,
      revisionId,
      label: body.label,
      note: body.note,
      kind: body.kind,
      bbox: normBbox,
      geometry: body.geometry,
      maskBlobRef,
    });
    return reply.code(201).send({ selection: created });
  });

  app.patch("/api/v1/images/selections/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(UpdateSelectionSchema, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const existing = images.getSelectionForOwner(id, userId);
    if (!existing) return notFound(reply, "Selection not found");
    const updated = images.updateSelection(id, { label: body.label, note: body.note });
    return { selection: updated };
  });

  app.delete("/api/v1/images/selections/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const userId = currentUser(request);
    if (!images.deleteSelection(id, userId)) return notFound(reply, "Selection not found");
    return { ok: true };
  });

  // --- Stage 3: Worker-owned Image Generation ---

  app.post("/api/v1/images/generate", async (request, reply) => {
    const body = validate(GenerateImageSchema, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const requestDigest = imageRequestDigest("image_generate", body);

    // Check idempotency replay FIRST (before mutable model capability checks so
    // settled replays always return the original result without paying again).
    const preExisting = repo.owner.findByIdempotency(userId, body.idempotencyKey);
    if (preExisting) {
      if (preExisting.request_digest !== requestDigest) {
        return conflict(reply, "Idempotency key reused with a different payload");
      }
      const parsed = JSON.parse(preExisting.response_json) as Record<string, unknown>;
      if (parsed["pending"] && typeof parsed["runId"] === "string") {
        const outcome = await waitForImageRun(parsed["runId"], ctx.db);
        return reply.code(outcome.statusCode).send(outcome.response);
      }
      return reply.code(201).send(parsed);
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

    let scopeValidated: { chatId: string | null; branchId: string | null; projectId: string | null } | null = null;
    if (body.chatId || body.branchId) {
      const scope = resolveOwnedChatAndBranch(repo, body.chatId, body.branchId);
      if (!scope.ok) {
        if (scope.code === 404) return notFound(reply, scope.message);
        if (scope.code === 409) return conflict(reply, scope.message);
        return unprocessable(reply, scope.message);
      }
      if (body.projectId != null && scope.projectId !== body.projectId) {
        return unprocessable(reply, "Chat/branch does not belong to the requested project");
      }
      scopeValidated = { chatId: scope.chatId, branchId: scope.branchId, projectId: scope.projectId };
    }

    const claimed = claimImageGenerateRun(ctx.db, repo, {
      userId,
      idempotencyKey: body.idempotencyKey,
      requestDigest,
      title: body.title,
      prompt: body.prompt,
      size,
      chatId: scopeValidated?.chatId ?? null,
      branchId: scopeValidated?.branchId ?? null,
      projectId: scopeValidated ? scopeValidated.projectId : (body.projectId ?? null),
      model: { connectionId: resolved.connectionId, modelId: resolved.modelId, connectionConfigRevision: resolved.connectionConfigRevision },
    });
    if (claimed.kind === "conflict") return conflict(reply, claimed.message);
    if (claimed.kind === "scope_error") {
      if (claimed.code === 404) return notFound(reply, claimed.message);
      if (claimed.code === 409) return conflict(reply, claimed.message);
      return unprocessable(reply, claimed.message);
    }
    if (claimed.kind === "replayed") return reply.code(201).send(claimed.response);

    const runId = claimed.kind === "in_flight" ? claimed.runId : claimed.kind === "accepted" ? claimed.runId : null;
    if (runId == null) return unprocessable(reply, "Image generation claim could not be resolved");
    if (claimed.kind === "accepted") {
      ctx.enqueueRun(runId);
    }
    const outcome = await waitForImageRun(runId, ctx.db);
    return reply.code(outcome.statusCode).send(outcome.response);
  });

  // --- Stage 3: Worker-owned Whole-image or Regional Masked Edit ---

  app.post("/api/v1/images/:assetId/edit", async (request, reply) => {
    const { assetId } = request.params as { assetId: string };
    const body = validate(EditImageSchema, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const requestDigest = imageRequestDigest("image_edit", body);

    const asset = images.getAssetForOwner(assetId, userId) as
      | { id: string; chat_id: string | null; branch_id: string | null; project_id: string | null; head_revision_id: string | null; title: string }
      | undefined;
    if (!asset || !isAssetAccessible(ctx.db, asset.chat_id)) return notFound(reply, "Image asset not found");

    // Check idempotency replay FIRST (after owner authorization, BEFORE mutable
    // head freshness or capability checks so settled replays never fail or pay again).
    const preExisting = repo.owner.findByIdempotency(userId, body.idempotencyKey);
    if (preExisting) {
      if (preExisting.request_digest !== requestDigest) {
        return conflict(reply, "Idempotency key reused with a different payload");
      }
      const parsed = JSON.parse(preExisting.response_json) as Record<string, unknown>;
      if (parsed["pending"] && typeof parsed["runId"] === "string") {
        const outcome = await waitForImageRun(parsed["runId"], ctx.db);
        return reply.code(outcome.statusCode).send(outcome.response);
      }
      return reply.code(201).send(parsed);
    }

    if (body.expectedHeadRevisionId !== undefined && asset.head_revision_id !== body.expectedHeadRevisionId) {
      return conflict(reply, "Image head revision changed; reload before editing", {
        actualHeadRevisionId: asset.head_revision_id,
      });
    }

    const sourceRevId = body.sourceRevisionId ?? asset.head_revision_id;
    if (!sourceRevId) return unprocessable(reply, "Image asset has no source revision");
    const sourceRev = images.getRevisionScoped(assetId, sourceRevId);
    if (!sourceRev) return notFound(reply, "Source image revision not found");

    const resolved = resolveImageModel(ctx, repo, body);
    if (!resolved.ok) return unprocessable(reply, resolved.message);

    const isMasked = body.selectionIds.length > 0 || Boolean(body.maskBase64);
    if (isMasked && !resolved.capabilities.maskedEdit) {
      return unprocessable(reply, `Model "${resolved.modelId}" is not configured for regional masked edits`);
    }
    if (!isMasked && !resolved.capabilities.edit) {
      return unprocessable(reply, `Model "${resolved.modelId}" is not configured for image edits`);
    }

    // Build and persist unified source-sized internal mask BEFORE claiming the run.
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
        const sel = images.getSelectionForOwner(selId, userId, sourceRev.id);
        if (!sel) {
          return unprocessable(reply, `Selection ${selId} not found on revision ${sourceRev.id}`);
        }
        if (sel.kind === "point") {
          return unprocessable(reply, "A masked edit requires a non-empty area selection, not a point");
        }
        if ((sel.kind === "lasso" || sel.kind === "brush") && !sel.mask_blob_ref) {
          return unprocessable(reply, `Freehand ${sel.kind} selection ${selId} has no rasterized mask`);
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
      maskBlobRef = ctx.blobs.put(unioned.maskPng);
    }

    const claimed = claimImageEditRun(ctx.db, repo, {
      userId,
      idempotencyKey: body.idempotencyKey,
      requestDigest,
      assetId,
      prompt: body.prompt,
      size: body.size,
      expectedHeadRevisionId: body.expectedHeadRevisionId,
      model: { connectionId: resolved.connectionId, modelId: resolved.modelId, connectionConfigRevision: resolved.connectionConfigRevision },
      sourceRevisionId: sourceRev.id,
      sourceBlobRef: sourceRev.blob_ref,
      sourceMimeType: sourceRev.mime_type,
      sourcePixelHash: sourceRev.pixel_hash,
      isMasked,
      maskBlobRef,
    });
    if (claimed.kind === "not_found") return notFound(reply, claimed.message);
    if (claimed.kind === "conflict") return conflict(reply, claimed.message);
    if (claimed.kind === "replayed") return reply.code(201).send(claimed.response);

    const runId = claimed.kind === "in_flight" ? claimed.runId : claimed.kind === "accepted" ? claimed.runId : null;
    if (runId == null) return unprocessable(reply, "Image edit claim could not be resolved");
    if (claimed.kind === "accepted") {
      ctx.enqueueRun(runId);
    }
    const outcome = await waitForImageRun(runId, ctx.db);
    return reply.code(outcome.statusCode).send(outcome.response);
  });

  // Explicit human review: Accept an eligible candidate revision (required CAS on expectedHeadRevisionId -> 409).
  app.post("/api/v1/images/:assetId/revisions/:revisionId/accept", async (request, reply) => {
    const { assetId, revisionId } = request.params as { assetId: string; revisionId: string };
    const body = validate(AcceptRevisionSchema, request.body ?? {}, reply);
    if (!body) return;
    const userId = currentUser(request);
    const res = images.acceptRevision(assetId, revisionId, userId, body.expectedHeadRevisionId);
    if (res.kind === "not_found") return notFound(reply, res.message);
    if (res.kind === "conflict") return conflict(reply, res.message, { actualHeadRevisionId: res.actualHead });
    return { ok: true, assetId, headRevisionId: res.headRevisionId };
  });

  app.post("/api/v1/images/:assetId/revisions/:revisionId/reject", async (request, reply) => {
    const { assetId, revisionId } = request.params as { assetId: string; revisionId: string };
    const userId = currentUser(request);
    const res = images.rejectRevision(assetId, revisionId, userId);
    if (res.kind === "not_found") return notFound(reply, res.message);
    if (res.kind === "conflict") return conflict(reply, res.message, { actualHeadRevisionId: res.actualHead });
    return { ok: true, assetId, revisionId, status: "rejected" };
  });

  app.post("/api/v1/images/:assetId/revisions/:revisionId/restore", async (request, reply) => {
    const { assetId, revisionId } = request.params as { assetId: string; revisionId: string };
    const body = validate(RestoreRevisionSchema, request.body ?? {}, reply);
    if (!body) return;
    const userId = currentUser(request);
    const res = images.restoreRevision(assetId, revisionId, userId, body.expectedHeadRevisionId);
    if (res.kind === "not_found") return notFound(reply, res.message);
    if (res.kind === "conflict") return conflict(reply, res.message, { actualHeadRevisionId: res.actualHead });
    return { ok: true, assetId, headRevisionId: res.headRevisionId };
  });
}
