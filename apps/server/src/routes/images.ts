import { z } from "zod";
import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ID, IdempotencyKey, ImageCapabilities } from "@noesis/contracts";
import { defaultBudgetFor } from "@noesis/runtime";
import { newId } from "@noesis/sources";
import type { ServerContext } from "../context.js";
import { Repository } from "../db/repository.js";
import {
  boxToMaskPng,
  clampPixelBox,
  decodeAndValidateImage,
  unionMasksPng,
} from "../storage/images.js";
import { waitForImageRun } from "../runs/execute-image.js";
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
  const chat = repo.getChat(chatId);
  if (!chat) return { ok: false, code: 404, message: "Chat not found" };
  if (chat.temporary && chat.temporary_expires_at && chat.temporary_expires_at <= new Date().toISOString()) {
    return { ok: false, code: 404, message: "Temporary chat has expired" };
  }
  const branches = repo.listBranches(chatId);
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
  | { ok: true; connectionId: string; modelId: string; capabilities: z.infer<typeof ImageCapabilities> }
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
  return { ok: true, connectionId, modelId, capabilities: parseImageCaps(capJson) };
}

/**
 * Thin authenticated routes for Stage 2 (region selections) and Stage 3
 * (durable worker-owned image generation, regional editing, candidate review).
 * Zero provider network calls occur directly inside HTTP handlers.
 */
export function registerImageRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  repo: Repository,
  currentUser: (req: FastifyRequest) => string,
): void {
  app.get("/api/v1/images", async (request) => {
    const userId = currentUser(request);
    const { chatId, projectId } = request.query as { chatId?: string; projectId?: string };
    const nowIso = new Date().toISOString();
    const where = ["a.owner_user_id = ?"];
    const params: unknown[] = [userId];
    if (chatId) {
      // Explicit chat-scoped query: allowed for the originating unexpired temporary chat too.
      where.push("a.chat_id = ?");
      where.push("c.id IS NOT NULL");
      where.push("(c.temporary = 0 OR c.temporary_expires_at IS NULL OR c.temporary_expires_at > ?)");
      params.push(chatId, nowIso);
    } else {
      // Ordinary global or project history: exclude temporary chats AND any orphaned
      // asset whose non-null chat_id no longer exists, while keeping standalone (chat_id IS NULL).
      where.push("(a.chat_id IS NULL OR (c.id IS NOT NULL AND c.temporary = 0))");
    }
    if (projectId) {
      where.push("a.project_id = ?");
      params.push(projectId);
    }
    const rows = ctx.db
      .prepare(
        `SELECT a.*, r.width, r.height, r.mime_type, r.operation AS head_operation, r.status AS head_status
         FROM image_assets a
         LEFT JOIN chats c ON c.id = a.chat_id
         LEFT JOIN image_revisions r ON r.id = a.head_revision_id
         WHERE ${where.join(" AND ")}
         ORDER BY a.updated_at DESC`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return { images: rows };
  });

  app.get("/api/v1/images/:assetId", async (request, reply) => {
    const { assetId } = request.params as { assetId: string };
    const userId = currentUser(request);
    const asset = ctx.db
      .prepare("SELECT * FROM image_assets WHERE id = ? AND owner_user_id = ?")
      .get(assetId, userId) as Record<string, unknown> | undefined;
    if (!asset || !isAssetAccessible(ctx.db, (asset["chat_id"] as string | null) ?? null)) {
      return notFound(reply, "Image asset not found");
    }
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

  app.get("/api/v1/images/revisions/:revisionId/content", async (request, reply) => {
    const { revisionId } = request.params as { revisionId: string };
    const userId = currentUser(request);
    const row = ctx.db
      .prepare(
        `SELECT r.blob_ref, r.mime_type, a.chat_id
         FROM image_revisions r
         JOIN image_assets a ON a.id = r.asset_id
         WHERE r.id = ? AND a.owner_user_id = ?`,
      )
      .get(revisionId, userId) as { blob_ref: string; mime_type: string; chat_id: string | null } | undefined;
    if (!row || !isAssetAccessible(ctx.db, row.chat_id)) return notFound(reply, "Image revision not found");
    const bytes = ctx.blobs.get(row.blob_ref);
    if (!bytes) return notFound(reply, "Image bytes missing");
    reply.header("content-type", row.mime_type);
    reply.header("cache-control", "private, max-age=3600");
    reply.header("x-content-type-options", "nosniff");
    return reply.send(Buffer.from(bytes));
  });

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

  // --- Stage 3: Worker-owned Image Generation ---

  app.post("/api/v1/images/generate", async (request, reply) => {
    const body = validate(GenerateImageSchema, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const requestDigest = digest({ op: "image_generate", body });

    // Check idempotency replay FIRST (before mutable model capability checks so
    // settled replays always return the original result without paying again).
    const preExisting = repo.findByIdempotency(userId, body.idempotencyKey);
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

    // Atomically pre-claim (userId, idempotencyKey) and create the durable run BEFORE
    // any provider I/O so overlapping same-key requests share ONE run & ONE provider call.
    const claimTx = ctx.db.transaction(() => {
      const existing = repo.findByIdempotency(userId, body.idempotencyKey);
      if (existing) {
        if (existing.request_digest !== requestDigest) {
          return { kind: "conflict" as const, message: "Idempotency key reused with a different payload" };
        }
        const parsed = JSON.parse(existing.response_json) as Record<string, unknown>;
        if (parsed["pending"] && typeof parsed["runId"] === "string") {
          return { kind: "in_flight" as const, runId: parsed["runId"] };
        }
        return { kind: "replayed" as const, response: parsed };
      }

      let chatId = body.chatId ?? null;
      let branchId = body.branchId ?? null;
      let projectId: string | null = body.projectId ?? null;
      if (chatId || branchId) {
        const scope = resolveOwnedChatAndBranch(repo, chatId, branchId);
        if (!scope.ok) {
          return { kind: "scope_error" as const, code: scope.code, message: scope.message };
        }
        if (projectId != null && scope.projectId !== projectId) {
          return { kind: "scope_error" as const, code: 422 as const, message: "Chat/branch does not belong to the requested project" };
        }
        chatId = scope.chatId;
        branchId = scope.branchId;
        projectId = scope.projectId;
      } else {
        if (projectId != null) {
          const proj = ctx.db.prepare("SELECT id FROM projects WHERE id = ?").get(projectId);
          if (!proj) return { kind: "scope_error" as const, code: 404 as const, message: "Project not found" };
        }
        // Standalone generation still gets a durable owning chat+branch (preserving
        // any validated projectId) so every provider call is tracked under RunWorker.
        const created = repo.createChat(body.title?.trim() || body.prompt.trim().slice(0, 60) || "Generated image", projectId, {
          temporary: false,
        });
        chatId = created.id;
        branchId = created.active_branch_id ?? repo.listBranches(chatId)[0]!.id;
      }
      if (!chatId || !branchId) return { kind: "scope_error" as const, code: 404 as const, message: "Branch not found" };

      const run = repo.createRun({
        chatId,
        branchId,
        parentMessageId: null,
        workScope: "chat",
        connectionId: resolved.connectionId,
        modelId: resolved.modelId,
        budget: { ...defaultBudgetFor("chat"), maxModelCalls: 1 },
        frozenInput: {
          operation: "image_generate",
          userId,
          idempotencyKey: body.idempotencyKey,
          requestDigest,
          connectionId: resolved.connectionId,
          modelId: resolved.modelId,
          prompt: body.prompt,
          size,
          title: body.title,
          chatId,
          branchId,
          projectId,
        },
      });
      repo.saveIdempotency(userId, body.idempotencyKey, requestDigest, { pending: true, runId: run.id });
      return { kind: "accepted" as const, runId: run.id };
    });

    const claimed = claimTx();
    if (claimed.kind === "conflict") return conflict(reply, claimed.message);
    if (claimed.kind === "scope_error") {
      if (claimed.code === 404) return notFound(reply, claimed.message);
      if (claimed.code === 409) return conflict(reply, claimed.message);
      return unprocessable(reply, claimed.message);
    }
    if (claimed.kind === "replayed") return reply.code(201).send(claimed.response);

    if (claimed.kind === "accepted") {
      ctx.enqueueRun(claimed.runId);
    }
    const outcome = await waitForImageRun(claimed.runId, ctx.db);
    return reply.code(outcome.statusCode).send(outcome.response);
  });

  // --- Stage 3: Worker-owned Whole-image or Regional Masked Edit ---

  app.post("/api/v1/images/:assetId/edit", async (request, reply) => {
    const { assetId } = request.params as { assetId: string };
    const body = validate(EditImageSchema, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const requestDigest = digest({ op: "image_edit", assetId, body });

    const asset = ctx.db
      .prepare("SELECT * FROM image_assets WHERE id = ? AND owner_user_id = ?")
      .get(assetId, userId) as
      | {
          id: string;
          chat_id: string | null;
          branch_id: string | null;
          project_id: string | null;
          head_revision_id: string | null;
          title: string;
        }
      | undefined;
    if (!asset || !isAssetAccessible(ctx.db, asset.chat_id)) return notFound(reply, "Image asset not found");

    // Check idempotency replay FIRST (after owner authorization, BEFORE mutable
    // head freshness or capability checks so settled replays never fail or pay again).
    const preExisting = repo.findByIdempotency(userId, body.idempotencyKey);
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
    const sourceRev = ctx.db
      .prepare("SELECT * FROM image_revisions WHERE id = ? AND asset_id = ?")
      .get(sourceRevId, assetId) as
      | { id: string; blob_ref: string; width: number; height: number; mime_type: string; pixel_hash: string }
      | undefined;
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

    const claimTx = ctx.db.transaction(() => {
      const existing = repo.findByIdempotency(userId, body.idempotencyKey);
      if (existing) {
        if (existing.request_digest !== requestDigest) {
          return { kind: "conflict" as const, message: "Idempotency key reused with a different payload", actualHead: null as string | null };
        }
        const parsed = JSON.parse(existing.response_json) as Record<string, unknown>;
        if (parsed["pending"] && typeof parsed["runId"] === "string") {
          return { kind: "in_flight" as const, runId: parsed["runId"] };
        }
        return { kind: "replayed" as const, response: parsed };
      }

      // Re-read authoritative asset head inside the claim transaction before creating a run.
      const freshAsset = ctx.db
        .prepare("SELECT id, chat_id, branch_id, project_id, head_revision_id, title FROM image_assets WHERE id = ? AND owner_user_id = ?")
        .get(assetId, userId) as
        | { id: string; chat_id: string | null; branch_id: string | null; project_id: string | null; head_revision_id: string | null; title: string }
        | undefined;
      if (!freshAsset) {
        return { kind: "not_found" as const, message: "Image asset not found" };
      }
      if (body.expectedHeadRevisionId !== undefined && freshAsset.head_revision_id !== body.expectedHeadRevisionId) {
        return {
          kind: "conflict" as const,
          message: "Image head revision changed; reload before editing",
          actualHead: freshAsset.head_revision_id,
        };
      }

      let chatId = freshAsset.chat_id;
      let branchId = freshAsset.branch_id;
      if (!chatId || !branchId) {
        const created = repo.createChat(freshAsset.title || "Image edit", freshAsset.project_id ?? null, { temporary: false });
        chatId = created.id;
        branchId = created.active_branch_id ?? repo.listBranches(chatId)[0]!.id;
      }

      const run = repo.createRun({
        chatId,
        branchId,
        parentMessageId: null,
        workScope: "chat",
        connectionId: resolved.connectionId,
        modelId: resolved.modelId,
        budget: { ...defaultBudgetFor("chat"), maxModelCalls: 1 },
        frozenInput: {
          operation: "image_edit",
          userId,
          idempotencyKey: body.idempotencyKey,
          requestDigest,
          connectionId: resolved.connectionId,
          modelId: resolved.modelId,
          prompt: body.prompt,
          size: body.size,
          chatId,
          branchId,
          projectId: freshAsset.project_id ?? null,
          assetId,
          sourceRevisionId: sourceRev.id,
          sourceBlobRef: sourceRev.blob_ref,
          sourceMimeType: sourceRev.mime_type,
          sourcePixelHash: sourceRev.pixel_hash,
          isMasked,
          maskBlobRef,
        },
      });
      repo.saveIdempotency(userId, body.idempotencyKey, requestDigest, { pending: true, runId: run.id });
      return { kind: "accepted" as const, runId: run.id };
    });

    const claimed = claimTx();
    if (claimed.kind === "not_found") return notFound(reply, claimed.message);
    if (claimed.kind === "conflict") {
      return conflict(
        reply,
        claimed.message,
        claimed.actualHead ? { actualHeadRevisionId: claimed.actualHead } : undefined,
      );
    }
    if (claimed.kind === "replayed") return reply.code(201).send(claimed.response);

    if (claimed.kind === "accepted") {
      ctx.enqueueRun(claimed.runId);
    }
    const outcome = await waitForImageRun(claimed.runId, ctx.db);
    return reply.code(outcome.statusCode).send(outcome.response);
  });

  // Explicit human review: Accept an eligible candidate revision (required CAS on expectedHeadRevisionId -> 409).
  app.post("/api/v1/images/:assetId/revisions/:revisionId/accept", async (request, reply) => {
    const { assetId, revisionId } = request.params as { assetId: string; revisionId: string };
    const body = validate(AcceptRevisionSchema, request.body ?? {}, reply);
    if (!body) return;
    const userId = currentUser(request);

    const tx = ctx.db.transaction(() => {
      const asset = ctx.db
        .prepare("SELECT id, chat_id, head_revision_id FROM image_assets WHERE id = ? AND owner_user_id = ?")
        .get(assetId, userId) as { id: string; chat_id: string | null; head_revision_id: string | null } | undefined;
      if (!asset || !isAssetAccessible(ctx.db, asset.chat_id)) {
        return { kind: "not_found" as const, message: "Image asset not found" };
      }
      const rev = ctx.db
        .prepare("SELECT id, status FROM image_revisions WHERE id = ? AND asset_id = ?")
        .get(revisionId, assetId) as { id: string; status: string } | undefined;
      if (!rev) return { kind: "not_found" as const, message: "Image revision not found" };
      if (rev.status !== "candidate") {
        return {
          kind: "conflict" as const,
          message: rev.status === "rejected"
            ? "Rejected candidate cannot be accepted"
            : "Only candidate revisions can be accepted",
          actualHead: asset.head_revision_id,
        };
      }
      if (asset.head_revision_id !== body.expectedHeadRevisionId) {
        return {
          kind: "conflict" as const,
          message: "Image head revision changed; reload before accepting",
          actualHead: asset.head_revision_id,
        };
      }
      const now = new Date().toISOString();
      const revUpd = ctx.db
        .prepare("UPDATE image_revisions SET status = 'accepted' WHERE id = ? AND asset_id = ? AND status = 'candidate'")
        .run(revisionId, assetId);
      if (revUpd.changes !== 1) {
        return { kind: "conflict" as const, message: "Revision is no longer a candidate", actualHead: asset.head_revision_id };
      }
      const headUpd = ctx.db
        .prepare("UPDATE image_assets SET head_revision_id = ?, updated_at = ? WHERE id = ? AND head_revision_id = ?")
        .run(revisionId, now, assetId, body.expectedHeadRevisionId);
      if (headUpd.changes !== 1) {
        return { kind: "conflict" as const, message: "Image head revision changed; reload before accepting", actualHead: asset.head_revision_id };
      }
      return { kind: "ok" as const, headRevisionId: revisionId };
    });

    const res = tx();
    if (res.kind === "not_found") return notFound(reply, res.message);
    if (res.kind === "conflict") return conflict(reply, res.message, { actualHeadRevisionId: res.actualHead });
    return { ok: true, assetId, headRevisionId: res.headRevisionId };
  });

  // Reject ONLY a candidate revision — accepted history (current or historical) remains immutable & restorable.
  app.post("/api/v1/images/:assetId/revisions/:revisionId/reject", async (request, reply) => {
    const { assetId, revisionId } = request.params as { assetId: string; revisionId: string };
    const userId = currentUser(request);
    const tx = ctx.db.transaction(() => {
      const asset = ctx.db
        .prepare("SELECT id, chat_id, head_revision_id FROM image_assets WHERE id = ? AND owner_user_id = ?")
        .get(assetId, userId) as { id: string; chat_id: string | null; head_revision_id: string | null } | undefined;
      if (!asset || !isAssetAccessible(ctx.db, asset.chat_id)) {
        return { kind: "not_found" as const, message: "Image asset not found" };
      }
      const rev = ctx.db
        .prepare("SELECT id, status FROM image_revisions WHERE id = ? AND asset_id = ?")
        .get(revisionId, assetId) as { id: string; status: string } | undefined;
      if (!rev) return { kind: "not_found" as const, message: "Image revision not found" };
      if (rev.status !== "candidate") {
        return {
          kind: "conflict" as const,
          message: "Only candidate revisions can be rejected; accepted history remains restorable",
          actualHead: asset.head_revision_id,
        };
      }
      const upd = ctx.db
        .prepare("UPDATE image_revisions SET status = 'rejected' WHERE id = ? AND asset_id = ? AND status = 'candidate'")
        .run(revisionId, assetId);
      if (upd.changes !== 1) {
        return { kind: "conflict" as const, message: "Revision is no longer a candidate", actualHead: asset.head_revision_id };
      }
      return { kind: "ok" as const };
    });
    const res = tx();
    if (res.kind === "not_found") return notFound(reply, res.message);
    if (res.kind === "conflict") return conflict(reply, res.message, { actualHeadRevisionId: res.actualHead });
    return { ok: true, assetId, revisionId, status: "rejected" };
  });

  // Restore ONLY previously accepted history with required expectedHeadRevisionId CAS guard.
  app.post("/api/v1/images/:assetId/revisions/:revisionId/restore", async (request, reply) => {
    const { assetId, revisionId } = request.params as { assetId: string; revisionId: string };
    const body = validate(RestoreRevisionSchema, request.body ?? {}, reply);
    if (!body) return;
    const userId = currentUser(request);
    const tx = ctx.db.transaction(() => {
      const asset = ctx.db
        .prepare("SELECT id, chat_id, head_revision_id FROM image_assets WHERE id = ? AND owner_user_id = ?")
        .get(assetId, userId) as { id: string; chat_id: string | null; head_revision_id: string | null } | undefined;
      if (!asset || !isAssetAccessible(ctx.db, asset.chat_id)) {
        return { kind: "not_found" as const, message: "Image asset not found" };
      }
      const rev = ctx.db
        .prepare("SELECT id, status FROM image_revisions WHERE id = ? AND asset_id = ?")
        .get(revisionId, assetId) as { id: string; status: string } | undefined;
      if (!rev) return { kind: "not_found" as const, message: "Image revision not found" };
      if (rev.status !== "accepted") {
        return {
          kind: "conflict" as const,
          message: `Cannot restore ${rev.status} revision; only previously accepted revisions can be restored`,
          actualHead: asset.head_revision_id,
        };
      }
      if (asset.head_revision_id !== body.expectedHeadRevisionId) {
        return {
          kind: "conflict" as const,
          message: "Image head revision changed; reload before restoring",
          actualHead: asset.head_revision_id,
        };
      }
      const now = new Date().toISOString();
      const headUpd = ctx.db
        .prepare("UPDATE image_assets SET head_revision_id = ?, updated_at = ? WHERE id = ? AND head_revision_id = ?")
        .run(revisionId, now, assetId, body.expectedHeadRevisionId);
      if (headUpd.changes !== 1) {
        return { kind: "conflict" as const, message: "Image head revision changed; reload before restoring", actualHead: asset.head_revision_id };
      }
      return { kind: "ok" as const, headRevisionId: revisionId };
    });

    const res = tx();
    if (res.kind === "not_found") return notFound(reply, res.message);
    if (res.kind === "conflict") return conflict(reply, res.message, { actualHeadRevisionId: res.actualHead });
    return { ok: true, assetId, headRevisionId: res.headRevisionId };
  });
}
