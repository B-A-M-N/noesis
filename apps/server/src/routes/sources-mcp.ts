import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { CreateSourceRequest, RefreshSourceRequest, McpAddServerRequest, McpToolCallRequest } from "@noesis/contracts";
import { newId } from "@noesis/sources/util";
import type { ServerContext } from "../context.js";
import { persistSource, persistSnapshot, listScopedSources } from "../db/source-store.js";
import { decodeAndValidateImage, MAX_IMAGE_BYTES } from "../storage/images.js";
import { redactSecrets } from "../storage/vault.js";
import { validate, badRequest, notFound, unprocessable, conflict } from "./http.js";

function currentUser(request: FastifyRequest): string {
  return (request as FastifyRequest & { user: { id: string } }).user.id;
}

const McpOAuthStartRequest = z.object({
  authorizationEndpoint: z.string().url(),
  tokenEndpoint: z.string().url(),
  clientId: z.string().min(1).max(200),
  redirectUri: z.string().url(),
  scope: z.string().max(500).optional(),
});

const McpOAuthCallbackRequest = z.object({
  state: z.string().min(1),
  code: z.string().min(1),
  redirectUri: z.string().url(),
});

function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

/** Sources, attachments, evidence, and MCP server/OAuth routes (§2.2.7, §4). */
export function registerSourcesAndMcpRoutes(
  app: FastifyInstance,
  ctx: Pick<ServerContext, "db" | "sources" | "mcp" | "vault" | "blobs">,
): void {
  const { sources, mcp } = ctx;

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
    const maxBytes = isClaimedImage ? MAX_IMAGE_BYTES : 30 * 1024 * 1024;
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

    const record = sources.createSource({
      chatId: uploadChatId,
      projectId: uploadChat?.project_id ?? null,
      title: filename,
      kind: filename.endsWith(".zip") ? "zip" : "text",
      origin: "upload",
      locator: filename,
    });
    persistSource(ctx.db, record);
    const snapshot = await sources.ingest({ sourceId: record.id, bytes });
    persistSnapshot(ctx.db, ctx.blobs, snapshot);

    const attachmentId = newId("att");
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
        snapshot.contentHash,
        record.id,
        snapshot.versionId,
        new Date().toISOString(),
      );
    return reply.code(201).send({ source: record, extractionStatus: snapshot.extractionStatus, issues: snapshot.issues, attachmentId });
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
    reply.header("content-type", row.mime_type ?? "application/octet-stream");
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
      persistSnapshot(ctx.db, ctx.blobs, after);
      const changed = !before || before.contentHash !== after.contentHash;
      const versions = ctx.db
        .prepare("SELECT id, content_hash, extraction_status, total_bytes, truncated, observed_at FROM source_versions WHERE source_id = ? ORDER BY observed_at")
        .all(id) as Array<Record<string, unknown>>;
      return {
        source: { ...record, versions },
        changed,
        contentChanged: changed,
        previousHash: before?.contentHash ?? null,
        newHash: after.contentHash,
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
    const record = sources.getSource(id);
    if (!record) return notFound(reply, "Source not found");
    const versions = ctx.db
      .prepare("SELECT id, content_hash, extraction_status, total_bytes, truncated, observed_at FROM source_versions WHERE source_id = ? ORDER BY observed_at")
      .all(id) as Array<Record<string, unknown>>;
    return { source: { ...record, versions } };
  });

  app.delete("/api/v1/sources/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = ctx.db.prepare("DELETE FROM sources WHERE id = ?").run(id);
    if (res.changes === 0) return notFound(reply, "Source not found");
    return { ok: true };
  });

  app.get("/api/v1/evidence/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const evidence = sources.getEvidence(id);
    if (!evidence) return notFound(reply, "Evidence not found");
    return { evidence };
  });

  // --- MCP servers & OAuth/PKCE client plumbing (§4) ---

  app.get("/api/v1/mcp/servers", async () => ({
    servers: mcp.listConfigs().map((cfg) => {
      const disc = mcp.getDiscovery(cfg.id);
      return {
        ...(redactSecrets(cfg) as Record<string, unknown>),
        discoveredTools: disc?.tools ?? [],
      };
    }),
  }));

  app.post("/api/v1/mcp/servers", async (request, reply) => {
    const body = validate(McpAddServerRequest, request.body, reply);
    if (!body) return;
    const id = newId("mcp");
    let secretRef: string | null = null;
    if (body.bearerToken) secretRef = ctx.vault.encrypt(body.bearerToken);
    mcp.registerConfig({
      id,
      name: body.name,
      transport: body.transport,
      endpoint: body.endpoint,
      command: body.command,
      args: body.args,
      cwd: body.cwd,
      bearerToken: body.bearerToken,
      approvedToolNames: body.approvedToolNames,
    });
    const now = new Date().toISOString();
    ctx.db
      .prepare(
        "INSERT INTO mcpservers (id, name, transport, endpoint, command, args_json, cwd, secret_ref, approved_tools_json, disabled, discovery_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)",
      )
      .run(id, body.name, body.transport, body.endpoint ?? null, body.command ?? null, JSON.stringify(body.args ?? []), body.cwd ?? null, secretRef, JSON.stringify(body.approvedToolNames), now, now);
    return reply.code(201).send({ server: redactSecrets({ id, name: body.name, transport: body.transport }) });
  });

  const McpUpdateServerSchema = z.object({
    approvedToolNames: z.array(z.string().min(1).max(200)).max(200).optional(),
    disabled: z.boolean().optional(),
  });

  app.patch("/api/v1/mcp/servers/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(McpUpdateServerSchema, request.body, reply);
    if (!body) return;
    const cfg = mcp.getConfig(id);
    const dbRow = ctx.db
      .prepare("SELECT id, discovery_json, approved_tools_json, disabled FROM mcpservers WHERE id = ?")
      .get(id) as { id: string; discovery_json: string | null; approved_tools_json: string | null; disabled: number } | undefined;
    if (!cfg || !dbRow) return notFound(reply, "MCP server not found");

    let nextApproved = cfg.approvedToolNames;
    if (body.approvedToolNames !== undefined) {
      const disc = mcp.getDiscovery(id) ?? (dbRow.discovery_json ? (JSON.parse(dbRow.discovery_json) as { tools?: Array<{ name: string }> }) : null);
      const declared = new Set((disc?.tools ?? []).map((t) => t.name));
      const unique = Array.from(new Set(body.approvedToolNames));
      for (const name of unique) {
        if (!declared.has(name)) {
          return unprocessable(reply, `Tool "${name}" is not in the discovered tool list for server "${cfg.name}"; run Discover first`);
        }
      }
      nextApproved = unique;
    }
    const nextDisabled = body.disabled !== undefined ? body.disabled : Boolean(cfg.disabled);
    const now = new Date().toISOString();
    ctx.db
      .prepare("UPDATE mcpservers SET approved_tools_json = ?, disabled = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(nextApproved), nextDisabled ? 1 : 0, now, id);
    mcp.registerConfig({
      ...cfg,
      approvedToolNames: nextApproved,
      disabled: nextDisabled,
    });
    if (nextDisabled) {
      await mcp.disconnect(id).catch(() => {});
    }
    const updatedCfg = mcp.getConfig(id)!;
    return {
      server: {
        ...(redactSecrets(updatedCfg) as Record<string, unknown>),
        discoveredTools: mcp.getDiscovery(id)?.tools ?? [],
      },
    };
  });

  app.post("/api/v1/mcp/servers/:id/discover", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const discovery = await mcp.discover(id, true);
      const updatedApproved = mcp.getConfig(id)?.approvedToolNames ?? [];
      ctx.db
        .prepare("UPDATE mcpservers SET discovery_json = ?, approved_tools_json = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(discovery), JSON.stringify(updatedApproved), new Date().toISOString(), id);
      return { discovery };
    } catch (err) {
      return unprocessable(reply, `Discovery failed: ${String(err)}`);
    }
  });

  app.post("/api/v1/mcp/tools/call", async (request, reply) => {
    const body = validate(McpToolCallRequest, request.body, reply);
    if (!body) return;
    const result = await mcp.callTool(body.serverId, body.toolName, body.arguments as Record<string, unknown>);
    return { result };
  });

  /** Start PKCE OAuth flow for an MCP server: binds per-connection state, verifier and redirect URI server-side. */
  app.post("/api/v1/mcp/servers/:id/oauth/start", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(McpOAuthStartRequest, request.body, reply);
    if (!body) return;
    const row = ctx.db.prepare("SELECT id FROM mcpservers WHERE id = ?").get(id);
    if (!row) return notFound(reply, "MCP server not found");

    const state = randomBytes(24).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const challenge = pkceChallenge(verifier);
    const expiresAt = Date.now() + 10 * 60_000;

    const oauthMeta = {
      status: "pending",
      state,
      verifierRef: ctx.vault.encrypt(verifier),
      tokenEndpoint: body.tokenEndpoint,
      clientId: body.clientId,
      redirectUri: body.redirectUri,
      expiresAt,
    };
    ctx.db.prepare("UPDATE mcpservers SET oauth_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(oauthMeta), new Date().toISOString(), id);

    const authUrl = new URL(body.authorizationEndpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", body.clientId);
    authUrl.searchParams.set("redirect_uri", body.redirectUri);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    if (body.scope) authUrl.searchParams.set("scope", body.scope);

    return { authorizationUrl: authUrl.toString(), state, expiresAt };
  });

  /** Complete PKCE OAuth callback: verifies state, redirect URI, expiry, exchanges code, stores tokens ONLY in vault. */
  app.post("/api/v1/mcp/servers/:id/oauth/callback", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(McpOAuthCallbackRequest, request.body, reply);
    if (!body) return;
    const row = ctx.db.prepare("SELECT oauth_json FROM mcpservers WHERE id = ?").get(id) as { oauth_json: string | null } | undefined;
    if (!row?.oauth_json) return notFound(reply, "No pending OAuth flow for this MCP server");

    const meta = JSON.parse(row.oauth_json) as {
      status: string;
      state: string;
      verifierRef: string;
      tokenEndpoint: string;
      clientId: string;
      redirectUri: string;
      expiresAt: number;
    };
    if (meta.status !== "pending") return conflict(reply, "OAuth flow is not pending");
    if (Date.now() > meta.expiresAt) return unprocessable(reply, "OAuth state expired");
    if (meta.state !== body.state) return unprocessable(reply, "OAuth state mismatch");
    if (meta.redirectUri !== body.redirectUri) return unprocessable(reply, "OAuth redirect URI mismatch");

    const verifier = ctx.vault.decrypt(meta.verifierRef);
    const tokenRes = await fetch(meta.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: body.code,
        redirect_uri: meta.redirectUri,
        client_id: meta.clientId,
        code_verifier: verifier,
      }).toString(),
    });
    if (!tokenRes.ok) {
      return unprocessable(reply, `Token exchange failed with HTTP ${tokenRes.status}`);
    }
    const tokenJson = (await tokenRes.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
    if (!tokenJson.access_token) return unprocessable(reply, "Token response missing access_token");

    // Store tokens strictly encrypted in the vault — never in events, browser storage, or exports.
    const encryptedTokens = ctx.vault.encrypt(
      JSON.stringify({
        accessToken: tokenJson.access_token,
        refreshToken: tokenJson.refresh_token ?? null,
        expiresAt: tokenJson.expires_in ? Date.now() + tokenJson.expires_in * 1000 : null,
      }),
    );
    const completedMeta = {
      status: "authorized",
      tokenEndpoint: meta.tokenEndpoint,
      clientId: meta.clientId,
      authorizedAt: new Date().toISOString(),
      expiresAt: tokenJson.expires_in ? Date.now() + tokenJson.expires_in * 1000 : null,
    };
    ctx.db
      .prepare("UPDATE mcpservers SET oauth_json = ?, oauth_secret_ref = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(completedMeta), encryptedTokens, new Date().toISOString(), id);

    return { ok: true, status: "authorized", expiresAt: completedMeta.expiresAt };
  });

  /** Revoke OAuth credentials for an MCP server. */
  app.delete("/api/v1/mcp/servers/:id/oauth", async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = ctx.db
      .prepare("UPDATE mcpservers SET oauth_json = NULL, oauth_secret_ref = NULL, updated_at = ? WHERE id = ?")
      .run(new Date().toISOString(), id);
    if (res.changes === 0) return notFound(reply, "MCP server not found");
    return { ok: true };
  });
}
