import type { FastifyInstance, FastifyRequest } from "fastify";
import { CreateSourceRequest, RefreshSourceRequest } from "@noesis/contracts";
import { newId } from "@noesis/sources/util";
import type { ServerContext } from "../context.js";
import { persistSource, persistSnapshot, listScopedSources } from "../db/source-store.js";
import { changedSourceFiles } from "../sources/diff.js";
import { decodeAndValidateImage, MAX_IMAGE_BYTES } from "../storage/images.js";
import { MAX_UPLOAD_BYTES } from "../upload-limits.js";
import { extractPdfPages, looksLikePdf, type PdfExtractionResult } from "@noesis/sources";
import { validate, badRequest, notFound, unprocessable } from "./http.js";

function currentUser(request: FastifyRequest): string {
  return (request as FastifyRequest & { user: { id: string } }).user.id;
}

/** Sources, attachments, and evidence routes (§2.2.7). MCP server/OAuth routes live in `mcp-servers.ts`. */
export function registerSourcesAndMcpRoutes(
  app: FastifyInstance,
  ctx: Pick<ServerContext, "db" | "sources" | "blobs">,
): void {
  const { sources } = ctx;

  app.post("/api/v1/sources", async (request, reply) => {
    const body = validate(CreateSourceRequest, request.body, reply);
    if (!body) return;
    const record = sources.createSource({
      chatId: body.chatId ?? null,
      projectId: body.projectId ?? null,
      title: body.title ?? body.path ?? "Untitled source",
      kind: body.kind,
      origin: "upload",
      locator: body.path ?? "upload",
    });
    persistSource(ctx.db, record);
    if (body.text != null) {
      const snapshot = await sources.ingest({ sourceId: record.id, text: body.text });
      persistSnapshot(ctx.db, ctx.blobs, snapshot);
    }
    return reply.code(201).send({ source: record });
  });

  app.post("/api/v1/sources/upload", async (request, reply) => {
    const data = await request.file();
    if (!data) return badRequest(reply, "No file uploaded");
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const isClaimedImage =
      Boolean(data.mimetype && data.mimetype.toLowerCase().startsWith("image/")) ||
      /\.(png|jpe?g|gif|webp|bmp|ico|avif|tiff?)$/i.test(data.filename ?? "");
    const maxBytes = isClaimedImage ? MAX_IMAGE_BYTES : MAX_UPLOAD_BYTES;
    for await (const chunk of data.file) {
      totalBytes += (chunk as Buffer).length;
      if (totalBytes > maxBytes) {
        return unprocessable(reply, `Uploaded file exceeds maximum size of ${maxBytes} bytes`);
      }
      chunks.push(chunk as Buffer);
    }
    if (data.file.truncated) {
      return unprocessable(reply, "Uploaded file stream was truncated before completion");
    }
    const bytes = new Uint8Array(Buffer.concat(chunks));
    const filename = data.filename ?? "upload";
    const uploadChatId = (request.query as { chatId?: string }).chatId ?? null;
    const uploadChat = uploadChatId
      ? (ctx.db.prepare("SELECT project_id, active_branch_id FROM chats WHERE id = ?").get(uploadChatId) as
          | { project_id: string | null; active_branch_id: string | null }
          | undefined)
      : undefined;

    // Authoritative server-side image decode via sharp (rejects truncated/corrupt/animated/oversized).
    const imageCheck = await decodeAndValidateImage(bytes, data.mimetype ?? null, filename);
    if (imageCheck.kind === "invalid_image") {
      return unprocessable(reply, imageCheck.message);
    }
    if (imageCheck.kind === "valid_image") {
      const blobHash = ctx.blobs.put(imageCheck.storedBytes);
      // When the original carries EXIF/XMP/IPTC/text metadata or needed rotation,
      // store the metadata-stripped normalizedPng separately for model transmission.
      // For already-clean upright PNGs with zero metadata, reuse blobHash so no duplicate blob is created.
      const normalizedHash = imageCheck.orientationApplied
        ? blobHash
        : imageCheck.hasMetadata
          ? ctx.blobs.put(imageCheck.normalizedPng)
          : blobHash;
      const attachmentId = newId("att");
      const assetId = newId("img");
      const revisionId = newId("irev");
      const now = new Date().toISOString();
      const userId = currentUser(request);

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
            uploadChatId,
            uploadChat?.project_id ?? null,
            userId,
            uploadChat?.active_branch_id ?? null,
            filename,
            imageCheck.storedMimeType,
            imageCheck.storedBytes.byteLength,
            blobHash,
            imageCheck.width,
            imageCheck.height,
            imageCheck.pixelHash,
            normalizedHash,
            now,
          );
        ctx.db
          .prepare(
            `INSERT INTO image_assets (
               id, owner_user_id, chat_id, project_id, branch_id, attachment_id,
               head_revision_id, title, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            assetId,
            userId,
            uploadChatId,
            uploadChat?.project_id ?? null,
            uploadChat?.active_branch_id ?? null,
            attachmentId,
            revisionId,
            filename,
            now,
            now,
          );
        ctx.db
          .prepare(
            `INSERT INTO image_revisions (
               id, asset_id, parent_revision_id, operation, status, blob_ref, mask_blob_ref,
               mime_type, width, height, pixel_hash, prompt, model_id, connection_id, run_id,
               metadata_json, created_at
             ) VALUES (?, ?, NULL, 'upload', 'accepted', ?, NULL, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
          )
          .run(
            revisionId,
            assetId,
            blobHash,
            imageCheck.storedMimeType,
            imageCheck.width,
            imageCheck.height,
            imageCheck.pixelHash,
            JSON.stringify({ filename, orientationApplied: imageCheck.orientationApplied }),
            now,
          );
      });
      tx();

      return reply.code(201).send({
        source: null,
        extractionStatus: "binary_image",
        issues: [],
        attachmentId,
        assetId,
        revisionId,
        mimeType: imageCheck.storedMimeType,
        width: imageCheck.width,
        height: imageCheck.height,
        pixelHash: imageCheck.pixelHash,
      });
    }

    // §R07: PDFs are ingested through bounded, page-aware extraction
    // (packages/sources/pdf.ts). Each page becomes a distinct file entry
    // with a stable `#page=N` locator and explicit per-page status.
    // Encrypted, malformed, oversized and scanned pages are disclosed —
    // raw PDF bytes are NEVER indexed as UTF-8 text.
    const isPdf = looksLikePdf(bytes, filename);
    let pdfExtraction: PdfExtractionResult | null = null;
    if (isPdf) {
      pdfExtraction = await extractPdfPages(bytes, filename);
      if (pdfExtraction.status === "malformed") {
        return unprocessable(reply, `PDF could not be parsed: ${pdfExtraction.issues[0] ?? "unknown parser error"}`);
      }
      if (pdfExtraction.status === "encrypted") {
        return unprocessable(reply, "PDF is encrypted: provide a decrypted copy. No extraction was attempted.");
      }
      if (pdfExtraction.status === "oversized") {
        return unprocessable(reply, `PDF exceeds the extraction size limit: ${pdfExtraction.issues[0] ?? ""}`);
      }
    }
    const record = sources.createSource({
      chatId: uploadChatId,
      projectId: uploadChat?.project_id ?? null,
      title: filename,
      kind: isPdf ? "pdf" : filename.endsWith(".zip") ? "zip" : "text",
      origin: "upload",
      locator: filename,
    });
    persistSource(ctx.db, record);
    // §R07: PDFs ingest as ONE FILE ENTRY PER PAGE, path = `<filename>#page=N`.
    // Evidence can then cite the exact page locator (the validator's
    // exact-path rule resolves it), previews and search keep page
    // provenance, and pages without extractable text disclose that fact
    // explicitly. Raw PDF bytes are never indexed as UTF-8 text.
    const snapshot = isPdf && pdfExtraction
      ? await sources.ingest({
          sourceId: record.id,
          pages: pdfExtraction.pages.map((p) => ({
            path: p.locator,
            text: p.status === "ok"
              ? p.text
              : `[no extractable text on this page${p.error ? `: ${p.error}` : ""}]`,
          })),
        })
      : await sources.ingest({ sourceId: record.id, bytes });
    persistSnapshot(ctx.db, ctx.blobs, snapshot);

    const attachmentId = newId("att");
    // blob_ref must address the RAW bytes in the content-addressed store —
    // snapshot.contentHash is a composite (path:hash) digest that was never
    // put() into the blob store, so every non-image attachment 404'd on
    // content retrieval ("Attachment bytes missing").
    const attachmentBlobRef = ctx.blobs.put(bytes);
    ctx.db
      .prepare(
        "INSERT INTO attachments (id, chat_id, project_id, owner_user_id, branch_id, message_id, filename, mime_type, byte_size, blob_ref, source_id, source_version_id, created_at) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        attachmentId,
        uploadChatId,
        uploadChat?.project_id ?? null,
        currentUser(request),
        filename,
        data.mimetype ?? null,
        bytes.length,
        attachmentBlobRef,
        record.id,
        snapshot.versionId,
        new Date().toISOString(),
      );
    return reply.code(201).send({ source: record, extractionStatus: snapshot.extractionStatus, issues: snapshot.issues, attachmentId });
  });

  // Scoped metadata for restored chips (check 11): real filename, type and
  // size so a rehydrated attachment is distinguishable and never silently
  // replaced by a fabricated empty File.
  app.get("/api/v1/attachments/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const row = ctx.db
      .prepare("SELECT id, filename, mime_type, byte_size FROM attachments WHERE id = ?")
      .get(id) as { id: string; filename: string; mime_type: string | null; byte_size: number } | undefined;
    if (!row) return notFound(reply, "Attachment not found");
    const owned = ctx.db
      .prepare("SELECT owner_user_id FROM attachments WHERE id = ?")
      .get(id) as { owner_user_id: string | null } | undefined;
    if (owned?.owner_user_id && owned.owner_user_id !== currentUser(request)) {
      return notFound(reply, "Attachment not found");
    }
    return { id: row.id, filename: row.filename, mimeType: row.mime_type, byteSize: row.byte_size };
  });

  app.get("/api/v1/attachments/:id/content", async (request, reply) => {
    const { id } = request.params as { id: string };
    const row = ctx.db
      .prepare("SELECT id, owner_user_id, mime_type, blob_ref, filename FROM attachments WHERE id = ?")
      .get(id) as
      | { id: string; owner_user_id: string | null; mime_type: string | null; blob_ref: string | null; filename: string }
      | undefined;
    if (!row) return notFound(reply, "Attachment not found");
    if (row.owner_user_id && row.owner_user_id !== currentUser(request)) {
      return notFound(reply, "Attachment not found");
    }
    if (!row.blob_ref) return notFound(reply, "Attachment content unavailable");
    const bytes = ctx.blobs.get(row.blob_ref);
    if (!bytes) return notFound(reply, "Attachment bytes missing");
    // Stored-XSS containment: only VERIFIED raster image types render
    // inline. text/html, application/xhtml+xml, image/svg+xml (scriptable)
    // and everything else are served as opaque downloads — the browser
    // never executes attacker-supplied markup in this origin even though
    // the bytes carry the operator's session cookie on same-origin fetch.
    const INLINE_SAFE_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
    const safeInline = row.mime_type != null && INLINE_SAFE_MIME.has(row.mime_type.toLowerCase());
    const safeName = row.filename.replace(/[^\w. -]+/g, "_").slice(0, 120) || "attachment";
    reply.header("content-type", safeInline ? row.mime_type! : "application/octet-stream");
    reply.header("content-disposition", `${safeInline ? "inline" : "attachment"}; filename="${safeName}"`);
    reply.header("content-security-policy", "default-src 'none'; sandbox");
    reply.header("cache-control", "private, max-age=3600");
    reply.header("x-content-type-options", "nosniff");
    return reply.send(Buffer.from(bytes));
  });

  app.delete("/api/v1/attachments/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const row = ctx.db
      .prepare("SELECT id, source_id, owner_user_id FROM attachments WHERE id = ?")
      .get(id) as { id: string; source_id: string | null; owner_user_id: string | null } | undefined;
    if (!row) return notFound(reply, "Attachment not found");
    if (row.owner_user_id && row.owner_user_id !== currentUser(request)) {
      return notFound(reply, "Attachment not found");
    }
    const remove = ctx.db.transaction(() => {
      ctx.db.prepare("DELETE FROM attachments WHERE id = ?").run(id);
      if (row.source_id) {
        ctx.db.prepare("DELETE FROM sources WHERE id = ?").run(row.source_id);
        // Same eviction contract as the sources route: the assembler's SQL
        // liveness check still refuses if eviction fails (defense in depth).
        sources.evictSource(row.source_id);
      }
    });
    remove();
    return { ok: true };
  });

  app.post("/api/v1/sources/:id/refresh", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(RefreshSourceRequest, request.body ?? {}, reply);
    if (!body) return;
    const record = sources.getSource(id);
    if (!record) return notFound(reply, "Source not found");
    const before = sources.latestSnapshot(id);
    try {
      const after = await sources.refresh(id, undefined, body.text ?? undefined, body.revision ?? null);
      const changed = !before || before.contentHash !== after.contentHash;
      // P1-3: per-file change reporting — which paths actually differ from
      // the previous snapshot. Empty on the first ingest (everything is new,
      // not "changed") or when nothing differed. Computed BEFORE persisting
      // the new snapshot: persistSnapshot inserts `after` into
      // source_versions, and changedSourceFiles diffs against the latest
      // stored version — persisting first would diff `after` against itself.
      const changedFiles = before
        ? changedSourceFiles(ctx.db, id, after.files.map((f) => ({ path: f.path, hash: f.hash })), ctx.blobs)
        : [];
      persistSnapshot(ctx.db, ctx.blobs, after);
      const versions = ctx.db
        .prepare("SELECT id, content_hash, extraction_status, total_bytes, truncated, observed_at FROM source_versions WHERE source_id = ? ORDER BY observed_at")
        .all(id) as Array<Record<string, unknown>>;
      return {
        source: { ...record, versions },
        changed,
        contentChanged: changed,
        previousHash: before?.contentHash ?? null,
        newHash: after.contentHash,
        changedFiles,
      };
    } catch (err) {
      return unprocessable(reply, `Refresh failed: ${String(err)}`);
    }
  });

  app.get("/api/v1/sources", async (request) => {
    const chatId = (request.query as { chatId?: string }).chatId ?? null;
    const rows = listScopedSources(ctx.db, chatId);
    return { sources: rows };
  });

  app.get("/api/v1/sources/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    // SQL is authoritative (audit continuity): after DELETE removed the row,
    // the in-memory SourceService snapshot could still serve the source and
    // the assembler could fall back to cached bytes. Live scope check first.
    const row = ctx.db.prepare("SELECT id FROM sources WHERE id = ?").get(id);
    if (!row) {
      sources.evictSource(id);
      return notFound(reply, "Source not found");
    }
    const record = sources.getSource(id);
    if (!record) return notFound(reply, "Source not found");
    const versions = ctx.db
      .prepare("SELECT id, content_hash, extraction_status, total_bytes, truncated, observed_at FROM source_versions WHERE source_id = ? ORDER BY observed_at")
      .all(id) as Array<Record<string, unknown>>;
    return { source: { ...record, versions } };
  });

  app.delete("/api/v1/sources/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const tx = ctx.db.transaction(() => {
      const res = ctx.db.prepare("DELETE FROM sources WHERE id = ?").run(id);
      if (res.changes === 0) return false;
      // Cache eviction must happen with the deletion; on failed eviction the
      // SQL check in the assembler still refuses (defense in depth).
      sources.evictSource(id);
      return true;
    });
    if (!tx()) return notFound(reply, "Source not found");
    return { ok: true };
  });

  app.get("/api/v1/evidence/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const evidence = sources.getEvidence(id);
    if (!evidence) return notFound(reply, "Evidence not found");
    return { evidence };
  });
}
