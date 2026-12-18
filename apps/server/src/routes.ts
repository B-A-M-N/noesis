import { z } from "zod";
import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  BootstrapRequest, LoginRequest, TurnRequest, BranchRequest, RunActionRequest,
  CreateConnectionRequest, TestConnectionRequest, CreateSourceRequest, RefreshSourceRequest,
  McpAddServerRequest, McpToolCallRequest, CreateDocumentRequest, ReviseDocumentRequest,
  ExportDocumentRequest, EffortPreferenceRequest, CompareRequest, SearchRequest, PinRequest, CreateChatRequest,
  GrantRequest, CreateProjectRequest,
  EffortRequest, Detail, SaveModelCatalogRequest, RegenerateRequest, ContinueRequest,
  MemoryRequest, DraftRequest,
} from "@noesis/contracts";
import { resolveReasoning, toEffortSelection, defaultBudgetFor } from "@noesis/runtime";
import { createAdapter } from "@noesis/providers";
import { newId } from "@noesis/sources";
import { persistSource, persistSnapshot, listScopedSources } from "./db/source-store.js";
import { Repository } from "./db/repository.js";
import { redactSecrets } from "./storage/vault.js";
import { hashPassword, verifyPassword, hashSetupSecret } from "./auth/password.js";
import { createSession, resolveSession, revokeSession, setSessionCookie, clearSessionCookie, getSessionToken } from "./auth/sessions.js";
import type { ServerContext } from "./context.js";

function digest(obj: unknown): string {
  return createHash("sha256").update(JSON.stringify(obj)).digest("hex");
}

function badRequest(reply: FastifyReply, message: string, details?: unknown): unknown {
  return reply.code(400).send({ error: { code: "bad_request", message, details: details ?? null } });
}
function notFound(reply: FastifyReply, message: string): unknown {
  return reply.code(404).send({ error: { code: "not_found", message } });
}
function conflict(reply: FastifyReply, message: string, details?: unknown): unknown {
  return reply.code(409).send({ error: { code: "conflict", message, details: details ?? null } });
}
function unauthorized(reply: FastifyReply, message = "Authentication required"): unknown {
  return reply.code(401).send({ error: { code: "unauthorized", message } });
}
function forbidden(reply: FastifyReply, message: string): unknown {
  return reply.code(403).send({ error: { code: "forbidden", message } });
}
function unprocessable(reply: FastifyReply, message: string, details?: unknown): unknown {
  return reply.code(422).send({ error: { code: "unprocessable", message, details: details ?? null } });
}
function validate<T>(schema: z.ZodType<T>, data: unknown, reply: FastifyReply): T | null {
  const result = schema.safeParse(data);
  if (result.success) return result.data;
  badRequest(reply, "Invalid request", result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  return null;
}

interface RawMessageRow {
  id: string;
  chat_id: string;
  branch_id: string;
  parent_message_id: string | null;
  role: string;
  content: string;
  status: string;
  settings_json: string | null;
  usage_json: string | null;
  parts_json?: string | null;
  created_at: string;
}

/** Serialize a message row to the contracts Message DTO (camelCase, typed settings/usage). */
export function toMessageDTO(row: RawMessageRow): Record<string, unknown> {
  return {
    id: row.id,
    chatId: row.chat_id,
    branchId: row.branch_id,
    parentId: row.parent_message_id,
    role: row.role,
    content: row.content,
    status: row.status,
    settings: row.settings_json ? JSON.parse(row.settings_json) : null,
    usage: row.usage_json ? JSON.parse(row.usage_json) : null,
    createdAt: row.created_at,
    citations: [],
  };
}

export async function registerApiRoutes(app: FastifyInstance, ctx: ServerContext): Promise<void> {
  /** Latest immutable version for a source, from the persisted store. */
  const latestVersionId = (sourceId: string): string | null => {
    const row = ctx.db.prepare("SELECT id FROM source_versions WHERE source_id = ? ORDER BY observed_at DESC LIMIT 1").get(sourceId) as { id: string } | undefined;
    return row?.id ?? null;
  };
  const repo = new Repository(ctx.db);
  const sources = ctx.sources;
  const mcp = ctx.mcp;

  app.get("/api/v1/health", async () => ({ status: "ok", bootstrapped: repo.isBootstrapped(), version: "0.1.0" }));

  app.post("/api/v1/bootstrap", async (request, reply) => {
    if (repo.isBootstrapped()) return conflict(reply, "This instance is already bootstrapped");
    const body = validate(BootstrapRequest, request.body, reply);
    if (!body) return;
    const storedHash = repo.getSetupSecretHash();
    // A locally issued secret is mandatory: the stored hash must exist and
    // match. When none was issued (operator-provisioned), the request must
    // still supply the exact stored secret.
    if (storedHash == null || hashSetupSecret(body.setupSecret) !== storedHash) {
      return forbidden(reply, "Setup secret does not match the one issued at first start (see the server log)");
    }
    const { hash, salt } = hashPassword(body.password);
    const userId = repo.createUser(hash, salt);
    repo.markBootstrapped(storedHash);
    const { token, expiresAt } = createSession(ctx.db, userId, request.headers["user-agent"] ?? null);
    setSessionCookie(reply, token, expiresAt);
    return reply.code(201).send({ ok: true, userId });
  });

  app.post("/api/v1/login", async (request, reply) => {
    const body = validate(LoginRequest, request.body, reply);
    if (!body) return;
    const user = repo.getPrimaryUser();
    if (!user) return conflict(reply, "Instance not bootstrapped");
    if (!verifyPassword(body.password, { hash: user.password_hash, salt: user.password_salt })) return unauthorized(reply, "Invalid password");
    const { token, expiresAt } = createSession(ctx.db, user.id, request.headers["user-agent"] ?? null);
    setSessionCookie(reply, token, expiresAt);
    return { ok: true, userId: user.id };
  });

  app.post("/api/v1/logout", async (request, reply) => {
    const token = getSessionToken(request);
    if (token) { const s = resolveSession(ctx.db, token); if (s) revokeSession(ctx.db, s.sessionId); }
    clearSessionCookie(reply);
    return { ok: true };
  });

  app.addHook("preHandler", async (request, reply) => {
    const url = request.url.split("?")[0] ?? "";
    if (url === "/api/v1/health" || url === "/api/v1/bootstrap" || url === "/api/v1/login" || url === "/api/v1/logout") return;
    const token = getSessionToken(request);
    if (!token) return unauthorized(reply);
    const session = resolveSession(ctx.db, token);
    if (!session) return unauthorized(reply, "Session expired or revoked");
    (request as FastifyRequest & { user: { id: string } }).user = { id: session.userId };
  });

  function currentUser(request: FastifyRequest): string {
    return (request as FastifyRequest & { user: { id: string } }).user.id;
  }

  app.get("/api/v1/sessions", async (request) => {
    const userId = currentUser(request);
    const rows = ctx.db.prepare("SELECT id, created_at, last_used_at, expires_at, user_agent, revoked_at FROM sessions WHERE user_id = ? ORDER BY created_at DESC").all(userId) as Array<Record<string, unknown>>;
    return { sessions: rows.map(redactSecrets) };
  });

  app.post("/api/v1/chats", async (request, reply) => {
    const body = validate(CreateChatRequest, request.body ?? {}, reply);
    if (!body) return;
    // The server owns the expiry. The repository clamps any requested TTL to
    // the maximum and applies the default when none is given, so a temporary
    // chat always has a bounded lifetime regardless of what the client sends.
    const expiresAt = body.temporary && body.temporaryTtlMinutes
      ? new Date(Date.now() + body.temporaryTtlMinutes * 60_000).toISOString()
      : body.temporary
        ? new Date(Date.now() + Repository.TEMPORARY_DEFAULT_TTL_MS).toISOString()
        : null;
    const chat = repo.createChat(body.title ?? "New chat", body.projectId ?? null, {
      temporary: body.temporary,
      temporaryExpiresAt: expiresAt,
    });
    return reply.code(201).send({ chat });
  });

  app.get("/api/v1/chats", async () => {
    // Temporary chats past their TTL are removed lazily on listing.
    repo.purgeExpiredTemporaryChats(new Date().toISOString());
    return { chats: repo.listChats() };
  });

  app.get("/api/v1/chats/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const chat = repo.getChat(id);
    if (!chat) return notFound(reply, "Chat not found");
    const branches = repo.listBranches(id);
    const query = (request.query as { branchId?: string }).branchId;
    // Resolve the branch in this order: explicit query, persisted active
    // branch, first branch. Exactly one ordered ancestor path is returned.
    const resolvedBranchId = query ?? chat.active_branch_id ?? branches[0]?.id;
    if (resolvedBranchId) {
      const branch = repo.getBranch(resolvedBranchId);
      if (branch && branch.chat_id === id) {
        const path = repo.ancestorPath(resolvedBranchId);
        return { chat, branches, messages: path.map(toMessageDTO), activeBranchId: resolvedBranchId, headMessageId: branch.head_message_id };
      }
      if (query) return notFound(reply, "Branch not found");
    }
    const messages = branches.flatMap((b) => repo.listMessages(b.id)).map(toMessageDTO);
    return { chat, branches, messages, activeBranchId: resolvedBranchId ?? null };
  });

  app.patch("/api/v1/chats/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const chat = repo.getChat(id);
    if (!chat) return notFound(reply, "Chat not found");
    const body = request.body as { title?: string; archived?: boolean; pinned?: boolean; projectId?: string | null };
    repo.updateChat(id, body);
    return { chat: repo.getChat(id) };
  });

  app.delete("/api/v1/chats/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const chat = repo.getChat(id);
    if (!chat) return notFound(reply, "Chat not found");
    const runs = repo.listRunsByChat(id);
    for (const run of runs) {
      if (["queued", "running", "pausing", "paused", "waiting_input"].includes(run.state)) {
        repo.updateRunState(run.id, "cancelled", run.state_version, "chat deleted");
      }
    }
    repo.deleteChat(id);
    return { ok: true };
  });

  app.get("/api/v1/search", async (request, reply) => {
    const body = validate(SearchRequest, request.query, reply);
    if (!body) return;
    // Escape FTS5 special characters and wrap as a phrase query.
    const ftsQuery = `"${body.q.replace(/"/g, '""')}"`;
    // Temporary chats never appear in ordinary search, whatever their expiry.
    const rows = ctx.db.prepare(
      `SELECT m.id, m.chat_id, m.branch_id, m.role, m.content, m.created_at, c.title AS chat_title
       FROM message_fts f JOIN messages m ON m.id = f.message_id JOIN chats c ON c.id = m.chat_id
       WHERE message_fts MATCH ? AND c.temporary = 0 ORDER BY rank LIMIT ?`
    ).all(ftsQuery, body.limit) as Array<Record<string, unknown>>;
    return { results: rows.map(redactSecrets) };
  });

  app.post("/api/v1/chats/:id/branches", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(BranchRequest, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const chat = repo.getChat(id);
    if (!chat) return notFound(reply, "Chat not found");
    const source = repo.getMessage(body.fromMessageId);
    if (!source || source.chat_id !== id) return notFound(reply, "Source message not found");
    const sourceBranch = repo.getBranch(source.branch_id);
    if (!sourceBranch) return notFound(reply, "Source branch not found");

    const existing = repo.findByIdempotency(userId, body.idempotencyKey);
    if (existing) {
      if (existing.request_digest === digest(body)) return reply.code(201).send(JSON.parse(existing.response_json));
      return conflict(reply, "Idempotency key reused with a different payload");
    }

    if (body.mode === "fork") {
      // Independent fork: new chat, copied prefix through the selected message
      // inclusive, fresh IDs with remapped parents. Blobs are content-addressed
      // and stay shared; provenance is preserved in settings.
      const path = repo.ancestorPath(sourceBranch.id, body.fromMessageId);
      const newChat = repo.createChat(body.title ?? `${chat.title} (fork)`, null);
      const newBranch = repo.createBranch(newChat.id, null, null);
      const idMap = new Map<string, string>();
      for (const msg of path) {
        const copy = repo.appendMessage({
          chatId: newChat.id,
          branchId: newBranch.id,
          parentMessageId: msg.parent_message_id ? idMap.get(msg.parent_message_id) ?? null : null,
          role: msg.role,
          content: msg.content,
          status: msg.status,
          settings: msg.settings_json ? { ...(JSON.parse(msg.settings_json) as Record<string, unknown>), forkedFrom: msg.id, forkedFromChat: id } : { forkedFrom: msg.id, forkedFromChat: id },
        });
        idMap.set(msg.id, copy.id);
      }
      const newHead = idMap.get(body.fromMessageId) ?? null;
      if (newHead) repo.setBranchHead(newBranch.id, newHead);
      repo.updateChat(newChat.id, { activeBranchId: newBranch.id });
      const response = { chatId: newChat.id, branchId: newBranch.id, headMessageId: newHead, forked: true };
      repo.saveIdempotency(userId, body.idempotencyKey, digest(body), response);
      return reply.code(201).send(response);
    }

    // Branch here: alternate continuation within the same chat through the
    // selected message. Empty child branch ends on the inherited ancestor.
    const branch = repo.createBranch(id, sourceBranch.id, body.fromMessageId);
    repo.updateChat(id, { activeBranchId: branch.id });
    const response = { chatId: id, branchId: branch.id, headMessageId: body.fromMessageId, forked: false };
    repo.saveIdempotency(userId, body.idempotencyKey, digest(body), response);
    return reply.code(201).send(response);
  });

  /** Regenerate: another assistant child of the same user turn. */
  app.post("/api/v1/chats/:id/regenerate", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(RegenerateRequest, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const chat = repo.getChat(id);
    if (!chat) return notFound(reply, "Chat not found");
    const userMessage = repo.getMessage(body.userMessageId);
    if (!userMessage || userMessage.chat_id !== id) return notFound(reply, "User message not found");
    if (userMessage.role !== "user") return unprocessable(reply, "Regeneration requires a user message");

    const existing = repo.findByIdempotency(userId, body.idempotencyKey);
    if (existing) {
      if (existing.request_digest === digest(body)) return reply.code(202).send(JSON.parse(existing.response_json));
      return conflict(reply, "Idempotency key reused with a different payload");
    }

    // Sibling branch from the same parent (the user turn), so both answers stay reachable.
    const sourceBranch = repo.getBranch(userMessage.branch_id);
    if (!sourceBranch) return notFound(reply, "Branch not found");
    const sibling = repo.createBranch(id, sourceBranch.id, userMessage.parent_message_id);
    const connectionId = body.connectionId ?? (repo.listConnections(userId)[0]?.["id"] as string | undefined) ?? null;
    const connection = connectionId ? (repo.getConnection(connectionId) as Record<string, unknown> | null) : null;
    const modelId = body.modelId ?? (connection?.["default_model_id"] as string | null) ?? null;
    if (connectionId != null && modelId == null) {
      return unprocessable(reply, "No default model configured; select a model for regeneration");
    }
    const frozenSettings = (userMessage.settings_json ? JSON.parse(userMessage.settings_json) : {}) as Record<string, unknown>;
    const resolution = resolveReasoning({
      capability: { kind: "enum", levels: ["low", "medium", "high", "max"] },
      workScope: (frozenSettings["workScope"] as "chat") ?? "chat",
      detail: (frozenSettings["detail"] as "adaptive") ?? "adaptive",
      task: { complex: false },
      responseAllowance: 4096,
    });
    const run = repo.createRun({
      chatId: id, branchId: sibling.id, parentMessageId: userMessage.parent_message_id, workScope: "chat",
      connectionId: connectionId ?? null, modelId, budget: defaultBudgetFor("chat"),
      frozenInput: {
        text: userMessage.content, attachmentIds: [], sourceScopeIds: [],
        effortSelection: toEffortSelection(resolution), detail: resolution.effectiveDetail, workScope: "chat",
        regeneratedFrom: userMessage.id,
      },
    });
    ctx.enqueueRun(run.id);
    const assistantMessage = repo.appendMessage({
      chatId: id, branchId: sibling.id, parentMessageId: userMessage.parent_message_id, role: "assistant", content: "", status: "streaming",
      settings: { effort: resolution.effective, detail: resolution.effectiveDetail, workScope: "chat", model: modelId, connectionId: connectionId ?? null, regenerated: true },
    });
    repo.setBranchHead(sibling.id, userMessage.id);
    const response = { runId: run.id, messageId: assistantMessage.id, branchId: sibling.id, userMessageId: userMessage.id, resolution: toEffortSelection(resolution) };
    repo.saveIdempotency(userId, body.idempotencyKey, digest(body), response);
    return reply.code(202).send(response);
  });

  /** Continue: extend a partial answer using the recorded prefix. */
  app.post("/api/v1/chats/:id/continue", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(ContinueRequest, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const chat = repo.getChat(id);
    if (!chat) return notFound(reply, "Chat not found");
    const assistant = repo.getMessage(body.assistantMessageId);
    if (!assistant || assistant.chat_id !== id) return notFound(reply, "Assistant message not found");
    if (assistant.role !== "assistant") return unprocessable(reply, "Continue requires an assistant message");

    const existing = repo.findByIdempotency(userId, body.idempotencyKey);
    if (existing) {
      if (existing.request_digest === digest(body)) return reply.code(202).send(JSON.parse(existing.response_json));
      return conflict(reply, "Idempotency key reused with a different payload");
    }

    const branchId = assistant.branch_id;
    // A continue message is a child of the partial answer; its run input
    // carries the prefix so the provider extends rather than repeats.
    const settings = (assistant.settings_json ? JSON.parse(assistant.settings_json) : {}) as Record<string, unknown>;
    const connectionId = (settings["connectionId"] as string | null) ?? (repo.listConnections(userId)[0]?.["id"] as string | undefined) ?? null;
    const modelId = (settings["model"] as string | null) ?? null;
    if (connectionId == null || modelId == null) {
      return unprocessable(reply, "The partial answer has no resolvable model; select a model and retry");
    }
    const resolution = resolveReasoning({
      capability: { kind: "enum", levels: ["low", "medium", "high", "max"] },
      workScope: "chat", detail: (settings["detail"] as "adaptive") ?? "adaptive",
      task: { complex: false }, responseAllowance: 4096,
    });
    const run = repo.createRun({
      chatId: id, branchId, parentMessageId: assistant.id, workScope: "chat",
      connectionId, modelId, budget: defaultBudgetFor("chat"),
      frozenInput: {
        text: "", continueOf: assistant.id, prefix: assistant.content,
        effortSelection: toEffortSelection(resolution), detail: resolution.effectiveDetail, workScope: "chat",
      },
    });
    ctx.enqueueRun(run.id);
    const continueMessage = repo.appendMessage({
      chatId: id, branchId, parentMessageId: assistant.id, role: "assistant", content: "", status: "streaming",
      settings: { effort: resolution.effective, detail: resolution.effectiveDetail, workScope: "chat", model: modelId, connectionId, continues: assistant.id },
    });
    repo.setBranchHead(branchId, continueMessage.id);
    const response = { runId: run.id, messageId: continueMessage.id, branchId, continues: assistant.id };
    repo.saveIdempotency(userId, body.idempotencyKey, digest(body), response);
    return reply.code(202).send(response);
  });

  app.post("/api/v1/chats/:id/turns", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(TurnRequest, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const chat = repo.getChat(id);
    if (!chat) return notFound(reply, "Chat not found");

    // Resolve the branch before anything else. An explicit branch wins;
    // otherwise the chat's persisted active branch; otherwise the first.
    const branchId = body.branchId ?? chat.active_branch_id ?? repo.listBranches(id)[0]?.id;
    if (!branchId) return notFound(reply, "No branch available");
    const branch = repo.getBranch(branchId);
    if (!branch || branch.chat_id !== id) return notFound(reply, "Branch not found");

    // Referenced objects must exist before any mutation: a turn naming
    // missing attachments or sources would freeze a run that cannot honor
    // its declared inputs.
    for (const sourceId of body.sourceScopeIds) {
      const record = ctx.sources.getSource(sourceId);
      if (!record) return notFound(reply, `Source ${sourceId} not found`);
      // Scope ownership: a source is eligible for this chat only if it is
      // chat-owned, owner-library scope, or project-scoped to the chat's
      // project. A matching ID alone never grants access.
      const chatRow = ctx.db.prepare("SELECT project_id FROM chats WHERE id = ?").get(id) as { project_id: string | null } | undefined;
      const eligible =
        record.chatId === id ||
        record.accessScope === "owner" ||
        (record.accessScope === "project" && record.projectId != null && record.projectId === chatRow?.project_id);
      if (!eligible) return notFound(reply, `Source ${sourceId} is not in scope for this chat`);
    }
    for (const attachmentId of body.attachmentIds) {
      const row = ctx.db.prepare("SELECT id FROM attachments WHERE id = ?").get(attachmentId);
      if (!row) return notFound(reply, `Attachment ${attachmentId} not found`);
    }

    // Resolve the model selection BEFORE any mutation so an invalid selection
    // cannot append a message, change the title or create a run.
    let connectionId: string | null = null;
    let modelId: string | null = null;
    if (body.modelRefId != null) {
      // Opaque catalog row identity — no colon-splitting, no ambiguity.
      const catalogRow = ctx.db.prepare("SELECT connection_id, model_id FROM models WHERE id = ?").get(body.modelRefId) as { connection_id: string; model_id: string } | undefined;
      if (!catalogRow) return unprocessable(reply, "Selected model no longer exists in the catalog; pick a model again", { modelRefId: body.modelRefId });
      connectionId = catalogRow.connection_id;
      modelId = catalogRow.model_id;
    } else if (body.connectionId != null) {
      connectionId = body.connectionId;
      if (!repo.getConnection(connectionId)) return notFound(reply, "Connection not found");
      modelId = body.modelId ?? (repo.getConnection(connectionId)?.["default_model_id"] as string | null) ?? null;
    } else if (body.modelId != null) {
      // Explicit model id without a connection: require exactly one owning
      // connection, otherwise the request is ambiguous.
      const owners = ctx.db.prepare("SELECT connection_id FROM models WHERE model_id = ?").all(body.modelId) as Array<{ connection_id: string }>;
      const distinct = [...new Set(owners.map((o) => o.connection_id))];
      if (distinct.length === 0) return unprocessable(reply, `Model "${body.modelId}" is not in any connection catalog`);
      if (distinct.length > 1) {
        return unprocessable(reply, `Model "${body.modelId}" exists in ${distinct.length} connections; select a specific model`, {
          modelRefIds: ctx.db.prepare(`SELECT id FROM models WHERE model_id = ? AND connection_id IN (${distinct.map(() => "?").join(",")})`).all(...distinct).map((r) => (r as { id: string }).id),
        });
      }
      connectionId = distinct[0]!;
      modelId = body.modelId;
    } else {
      // Fall back to the persisted per-chat model (from the last turn) then the connection default.
      const lastAssistant = ctx.db.prepare(
        `SELECT settings_json FROM messages WHERE chat_id = ? AND role = 'assistant' AND settings_json IS NOT NULL ORDER BY created_at DESC LIMIT 1`,
      ).get(id) as { settings_json: string } | undefined;
      if (lastAssistant) {
        const settings = JSON.parse(lastAssistant.settings_json) as { connectionId?: string | null; model?: string | null };
        if (settings.connectionId && settings.model) {
          connectionId = settings.connectionId;
          modelId = settings.model;
        }
      }
      if (modelId == null) {
        const defaults = repo.listConnections(userId).filter((c) => c["default_model_id"] != null && c["enabled"] !== 0);
        if (defaults.length === 1) {
          connectionId = defaults[0]!["id"] as string;
          modelId = defaults[0]!["default_model_id"] as string;
        } else if (defaults.length > 1) {
          return unprocessable(reply, "Multiple connections have default models; select a model for this turn");
        }
      }
    }
    // No implicit first-row routing: a resolvable connection without a model
    // must be chosen explicitly per turn.
    if (connectionId != null && modelId == null) {
      return unprocessable(reply, "No default model is configured for this connection; select a model for this turn or set a default", {
        connectionId,
        models: ctx.db.prepare("SELECT model_id FROM models WHERE connection_id = ? ORDER BY model_id").all(connectionId).map((r) => (r as { model_id: string }).model_id),
      });
    }
    if (modelId == null) {
      return unprocessable(reply, "No model is configured; add a connection and select a model before sending");
    }

    const capability = { kind: "enum" as const, levels: ["low" as const, "medium" as const, "high" as const, "max" as const] };
    const resolution = resolveReasoning({
      capability, turnOverride: body.effort, workScope: body.workScope, detail: body.detail ?? "adaptive",
      task: { extraction: false, explanation: false, complex: body.workScope !== "chat", explicitDeep: false, evidenceInScope: body.sourceScopeIds.length > 0 },
      responseAllowance: 4096,
    });

    const budget = body.budget
      ? { ...defaultBudgetFor(body.workScope), ...body.budget }
      : defaultBudgetFor(body.workScope);

    // Omitted expectedHeadMessageId = "I accept whatever the current head is"
    // (single-client convenience). Explicit null = "I expect an empty branch".
    const expectedHead = body.expectedHeadMessageId === undefined ? branch.head_message_id : body.expectedHeadMessageId;
    const appended = repo.submitTurn({
      userId,
      idempotencyKey: body.idempotencyKey,
      requestDigest: digest(body),
      chatId: id,
      branchId,
      expectedHeadMessageId: expectedHead,
      text: body.text,
      settings: { effort: body.effort ?? null, detail: body.detail ?? null, workScope: body.workScope },
      run: {
        workScope: body.workScope,
        connectionId,
        modelId,
        budget,
        frozenInput: {
          text: body.text, attachmentIds: body.attachmentIds, sourceScopeIds: body.sourceScopeIds,
          // Version freeze: the exact snapshots this run is authorized to see.
          // A later refresh creates a new version; this run never switches.
          sourceVersionIds: body.sourceScopeIds.map((sid) => latestVersionId(sid)).filter((v): v is string => v != null),
          effortSelection: toEffortSelection(resolution), detail: resolution.effectiveDetail, workScope: body.workScope,
          writeFormat: body.writeFormat ?? null,
          temperature: body.temperature ?? null,
          topP: body.topP ?? null,
          maxOutputTokens: body.maxOutputTokens ?? null,
        },
      },
      assistantSettings: { effort: resolution.effective, detail: resolution.effectiveDetail, workScope: body.workScope, model: modelId, connectionId },
      deriveTitle: true,
    });
    if (!appended.ok) {
      if (appended.reason === "replayed") return reply.code(202).send(appended.response);
      if (appended.reason === "idempotency_conflict") {
        return conflict(reply, "Idempotency key reused with a different payload");
      }
      return conflict(reply, "Branch head changed; reload and resubmit against the current head", {
        expectedHead: expectedHead,
        actualHead: appended.actualHead,
      });
    }

    // The chat's persisted active branch follows the latest interaction.
    if (chat.active_branch_id !== branchId) repo.updateChat(id, { activeBranchId: branchId });
    ctx.enqueueRun(appended.run.id);
    const response = {
      userMessageId: appended.userMessage.id,
      messageId: appended.assistantMessage.id,
      runId: appended.run.id,
      branchId,
      headMessageId: appended.assistantMessage.id,
      stateVersion: appended.run.state_version,
      resolution: toEffortSelection(resolution),
    };
    return reply.code(202).send(response);
  });

  app.get("/api/v1/runs/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const run = repo.getRun(id);
    if (!run) return notFound(reply, "Run not found");
    return { run: redactSecrets(run) };
  });

  app.get("/api/v1/runs/:id/events", async (request, reply) => {
    const { id } = request.params as { id: string };
    const run = repo.getRun(id);
    if (!run) return notFound(reply, "Run not found");
    const lastEventIdHeader = request.headers["last-event-id"];
    const lastEventIdQuery = (request.query as { lastEventId?: string }).lastEventId;
    const raw = typeof lastEventIdHeader === "string" ? lastEventIdHeader : lastEventIdQuery;
    const afterSeq = Number.parseInt(raw ?? "0", 10) || 0;

    reply.header("content-type", "text/event-stream; charset=utf-8");
    reply.header("cache-control", "no-cache");
    reply.header("connection", "keep-alive");
    reply.header("x-accel-buffering", "no");

    const TERMINAL_STATES = new Set(["completed", "partial", "failed", "cancelled"]);
    let cursor = afterSeq;
    let closed = false;
    const close = () => { closed = true; };
    request.raw.on("close", close);

    reply.raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });

    const sendFrame = (seq: number, type: string, at: string, payload: unknown): void => {
      reply.raw.write(`id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify({ seq, type, at, payload })}\n\n`);
    };

    // Replay stored events from the cursor before streaming live updates.
    const flush = (): number => {
      const events = repo.listEvents(id, cursor);
      for (const e of events) sendFrame(e.seq, e.type, e.at, JSON.parse(e.payload_json));
      if (events.length > 0) cursor = events[events.length - 1]!.seq;
      return events.length;
    };

    flush();

    const runRow = () => repo.getRun(id);
    // Stream live until terminal; already-terminal runs return after replay.
    let current = runRow();
    if (current && TERMINAL_STATES.has(current.state)) {
      reply.raw.write(`retry: 2000\n\n`);
      reply.raw.end();
      return reply;
    }

    let polls = 0;
    const timer = setInterval(() => {
      try {
        if (closed) { clearInterval(timer); return; }
        flush();
        current = runRow();
        if (!current || TERMINAL_STATES.has(current.state)) {
          // Final flush catches events appended after the last poll.
          flush();
          clearInterval(timer);
          reply.raw.end();
          return;
        }
        polls += 1;
        if (polls % 15 === 0) reply.raw.write(`: keepalive\n\n`);
        if (polls > 7200) { clearInterval(timer); reply.raw.end(); }
      } catch {
        clearInterval(timer);
        reply.raw.end();
      }
    }, 250);

    request.raw.on("close", () => clearInterval(timer));
    return reply;
  });

  app.post("/api/v1/runs/:id/actions", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(RunActionRequest, request.body, reply);
    if (!body) return;
    const run = repo.getRun(id);
    if (!run) return notFound(reply, "Run not found");
    if (run.state_version !== body.expectedStateVersion) return conflict(reply, "State version mismatch", { expected: body.expectedStateVersion, actual: run.state_version });

    switch (body.action) {
      case "pause":
        if (run.state !== "running") return unprocessable(reply, `Cannot pause from ${run.state}`);
        repo.updateRunState(id, "pausing", run.state_version);
        break;
      case "resume":
        if (run.state !== "paused" && run.state !== "pausing") return unprocessable(reply, `Cannot resume from ${run.state}`);
        repo.updateRunState(id, "running", run.state_version);
        ctx.enqueueRun(id);
        break;
      case "steer":
        if (!body.steerText) return unprocessable(reply, "steerText required");
        repo.appendEvent(id, repo.nextEventSeq(id), "activity", { summary: `Steering: ${body.steerText}` });
        ctx.db.prepare("UPDATE steps SET status = 'invalidated' WHERE run_id = ? AND status = 'pending'").run(id);
        break;
      case "cancel": {
        repo.updateRunState(id, "cancelled", run.state_version, "cancelled by user");
        // Abort any in-flight provider stream the worker holds for this run.
        ctx.cancelRun(id);
        // Preserve partial output: mark the streaming assistant message.
        const assistant = ctx.db
          .prepare("SELECT id FROM messages WHERE branch_id = ? AND role = 'assistant' AND status = 'streaming' ORDER BY created_at DESC LIMIT 1")
          .get(run.branch_id) as { id: string } | undefined;
        if (assistant) {
          ctx.db.prepare("UPDATE messages SET status = 'partial' WHERE id = ?").run(assistant.id);
        }
        repo.appendEvent(id, repo.nextEventSeq(id), "terminal", { state: "cancelled", reason: "cancelled by user" });
        break;
      }
      case "extend_budget": {
        if (!body.acknowledged) return unprocessable(reply, "Budget extension requires explicit acknowledgment");
        const consumed = JSON.parse(run.consumed_json) as Record<string, number>;
        const budget = JSON.parse(run.budget_json) as Record<string, number>;
        if (body.budgetExtension?.maxModelCalls != null) budget["maxModelCalls"] = body.budgetExtension.maxModelCalls;
        if (body.budgetExtension?.maxToolReads != null) budget["maxToolReads"] = body.budgetExtension.maxToolReads;
        if (body.budgetExtension?.maxWallClockMs != null) budget["maxWallClockMs"] = body.budgetExtension.maxWallClockMs;
        ctx.db.prepare("UPDATE runs SET budget_json = ?, consumed_json = ? WHERE id = ?").run(JSON.stringify(budget), JSON.stringify(consumed), id);
        break;
      }
      case "select_answer":
        if (!body.selectedMessageId) return unprocessable(reply, "selectedMessageId required");
        repo.setBranchHead(run.branch_id, body.selectedMessageId);
        repo.updateChat(run.chat_id, { activeBranchId: run.branch_id });
        break;
    }
    return { run: redactSecrets(repo.getRun(id)) };
  });

  app.get("/api/v1/connections", async (request) => ({ connections: repo.listConnections(currentUser(request)).map(redactSecrets) }));

  app.post("/api/v1/connections", async (request, reply) => {
    const body = validate(CreateConnectionRequest, request.body, reply);
    if (!body) return;
    let secretRef: string | null = null;
    if (body.apiKey) secretRef = ctx.vault.encrypt(body.apiKey);
    const id = repo.createConnection({ name: body.name, kind: body.kind, baseUrl: body.baseUrl, secretRef, modelIds: body.modelIds, defaultModelId: body.defaultModelId ?? null, ownerUserId: currentUser(request) });
    return reply.code(201).send({ connection: redactSecrets(repo.getConnection(id)) });
  });

  app.get("/api/v1/provider-presets", async () => ({
    presets: [
      { id: "freeinference-staging", label: "FreeInferenceStaging", kind: "chat_completions", baseUrl: "http://127.0.0.1:18769/staging/v1", requiresKey: false, local: true, hint: "Staging gateway on the backend host. Separate from production." },
      { id: "freeinference", label: "FreeInference", kind: "chat_completions", baseUrl: "http://127.0.0.1:18769/v1", requiresKey: false, local: true, hint: "Production gateway on the backend host." },
      { id: "opencode-go", label: "OpenCode Go", kind: "chat_completions", baseUrl: "https://opencode.ai/inference/go/openai/v1", requiresKey: true, local: false, hint: "Go subscription and Console API key. Manual model ID if listing is unavailable." },
      { id: "openrouter", label: "OpenRouter", kind: "chat_completions", baseUrl: "https://openrouter.ai/api/v1", requiresKey: true, local: false, hint: "API key from openrouter.ai" },
      { id: "nvidia-nim", label: "NVIDIA NIM", kind: "chat_completions", baseUrl: "https://integrate.api.nvidia.com/v1", requiresKey: true, local: false, hint: "Hosted NVIDIA API key and full model ID." },
      { id: "openai", label: "OpenAI", kind: "responses", baseUrl: "https://api.openai.com/v1", requiresKey: true, local: false, hint: "API key from platform.openai.com" },
      { id: "anthropic", label: "Anthropic", kind: "chat_completions", baseUrl: "https://api.anthropic.com/v1", requiresKey: true, local: false, hint: "API key from console.anthropic.com" },
      { id: "google", label: "Google Gemini", kind: "chat_completions", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", requiresKey: true, local: false, hint: "API key from aistudio.google.com" },
      { id: "ollama", label: "Ollama", kind: "chat_completions", baseUrl: "http://127.0.0.1:11434/v1", requiresKey: false, local: true, hint: "Runs on this machine (the Noesis backend host)" },
      { id: "lmstudio", label: "LM Studio", kind: "chat_completions", baseUrl: "http://127.0.0.1:1234/v1", requiresKey: false, local: true, hint: "Runs on this machine (the Noesis backend host)" },
      { id: "vllm", label: "vLLM", kind: "chat_completions", baseUrl: "http://127.0.0.1:8000/v1", requiresKey: false, local: true, hint: "Self-hosted endpoint; set the address if remote" },
      { id: "llamacpp", label: "llama.cpp", kind: "chat_completions", baseUrl: "http://127.0.0.1:8080/v1", requiresKey: false, local: true, hint: "Self-hosted endpoint; set the address if remote" },
      { id: "custom", label: "Custom compatible endpoint", kind: "chat_completions", baseUrl: "", requiresKey: false, local: false, hint: "Any OpenAI-compatible /v1 endpoint" },
    ],
  }));

  app.post("/api/v1/connections/test", async (request, reply) => {
    const body = validate(TestConnectionRequest, request.body, reply);
    if (!body) return;
    let baseUrl: string; let apiKey: string | undefined; let kind: "responses" | "chat_completions";
    if (body.connectionId) {
      const conn = repo.getConnection(body.connectionId) as Record<string, unknown> | null;
      if (!conn) return notFound(reply, "Connection not found");
      baseUrl = conn["base_url"] as string; kind = conn["kind"] as "responses" | "chat_completions";
      if (conn["secret_ref"]) apiKey = ctx.vault.decrypt(conn["secret_ref"] as string);
    } else {
      if (!body.baseUrl) return badRequest(reply, "baseUrl required when not using connectionId");
      baseUrl = body.baseUrl; kind = body.kind ?? "chat_completions"; apiKey = body.apiKey;
    }
    const adapter = createAdapter(kind, { baseUrl, apiKey });
    try {
      const models = adapter.listModels ? await adapter.listModels() : [];
      // Populate the model catalog; a discovered list is not a generation test.
      if (body.connectionId) {
        const now = new Date().toISOString();
        for (const modelId of models) {
          ctx.db.prepare(
            `INSERT INTO models (id, connection_id, model_id, verified_at) VALUES (?, ?, ?, ?)
             ON CONFLICT(connection_id, model_id) DO UPDATE SET verified_at = excluded.verified_at`,
          ).run(newId("mdl"), body.connectionId, modelId, now);
        }
        if (models.length > 0) {
          ctx.db.prepare("UPDATE connections SET verified_features_json = ?, updated_at = ? WHERE id = ?")
            .run(JSON.stringify({ modelsListed: models.length, listedAt: now }), now, body.connectionId);
        }
      }
      return { ok: true, models, disclosed: body.discloseBillable, inferenceTested: false };
    } catch (err) {
      return { ok: false, error: String(err), inferenceTested: false };
    }
  });

  app.post("/api/v1/connections/:id/models", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(SaveModelCatalogRequest, request.body, reply);
    if (!body) return;
    const conn = repo.getConnection(id) as Record<string, unknown> | null;
    if (!conn) return notFound(reply, "Connection not found");
    if (body.defaultModelId != null && !body.modelIds.includes(body.defaultModelId)) {
      return badRequest(reply, "Default model must be in the model catalog");
    }
    repo.setConnectionModels(id, body.modelIds, body.defaultModelId ?? null);
    const now = new Date().toISOString();
    for (const cap of body.capabilities ?? []) {
      const existing = ctx.db.prepare("SELECT id FROM models WHERE connection_id = ? AND model_id = ?").get(id, cap.modelId) as { id: string } | undefined;
      const rowId = existing?.id ?? newId("mdl");
      ctx.db.prepare(
        `INSERT INTO models (id, connection_id, model_id, context_tokens, max_output_tokens, vision, tools, structured_output, verified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(connection_id, model_id) DO UPDATE SET context_tokens = excluded.context_tokens, max_output_tokens = excluded.max_output_tokens,
         vision = excluded.vision, tools = excluded.tools, structured_output = excluded.structured_output, verified_at = excluded.verified_at`,
      ).run(rowId, id, cap.modelId, cap.contextTokens ?? null, cap.maxOutputTokens ?? null, cap.vision == null ? null : cap.vision ? 1 : 0, cap.tools == null ? null : cap.tools ? 1 : 0, cap.structuredOutput == null ? null : cap.structuredOutput ? 1 : 0, now);
    }
    return { ok: true, defaultModelId: body.defaultModelId ?? (conn["default_model_id"] as string | null) };
  });

  app.get("/api/v1/models", async () => ({ models: (ctx.db.prepare("SELECT * FROM models ORDER BY connection_id, model_id").all() as Array<Record<string, unknown>>).map(redactSecrets) }));

  app.post("/api/v1/sources", async (request, reply) => {
    const body = validate(CreateSourceRequest, request.body, reply);
    if (!body) return;
    const record = sources.createSource({ chatId: body.chatId ?? null, projectId: body.projectId ?? null, title: body.title ?? body.path ?? "Untitled source", kind: body.kind, origin: "upload", locator: body.path ?? "upload" });
    persistSource(ctx.db, record);
    if (body.text != null) {
      const snapshot = await sources.ingest({ sourceId: record.id, text: body.text });
      persistSnapshot(ctx.db, ctx.blobs, snapshot);
    }
    return reply.code(201).send({ source: record });
  });

  /**
   * File upload. Accepts a single multipart file, ingests it as a versioned
   * source, and returns the source record. Bounds are enforced by the
   * multipart plugin and the source ingest limits. Never executes content.
   */
  app.post("/api/v1/sources/upload", async (request, reply) => {
    const data = await request.file();
    if (!data) return badRequest(reply, "No file uploaded");
    const chunks: Buffer[] = [];
    for await (const chunk of data.file) chunks.push(chunk);
    const bytes = new Uint8Array(Buffer.concat(chunks));
    const filename = data.filename ?? "upload";
    const record = sources.createSource({
      chatId: (request.query as { chatId?: string }).chatId ?? null,
      projectId: null,
      title: filename,
      kind: filename.toLowerCase().endsWith(".zip") ? "zip" : "text",
      origin: "upload",
      locator: filename,
    });
    persistSource(ctx.db, record);
    const snapshot = await sources.ingest({ sourceId: record.id, bytes });
    persistSnapshot(ctx.db, ctx.blobs, snapshot);
    // Register the upload as a first-class attachment so turns can reference it.
    const attachmentId = newId("att");
    ctx.db.prepare(
      "INSERT INTO attachments (id, chat_id, branch_id, message_id, filename, mime_type, byte_size, blob_ref, source_id, created_at) VALUES (?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?)",
    ).run(
      attachmentId,
      (request.query as { chatId?: string }).chatId ?? null,
      filename,
      data.mimetype ?? null,
      bytes.length,
      snapshot.contentHash,
      record.id,
      new Date().toISOString(),
    );
    return reply.code(201).send({ source: record, extractionStatus: snapshot.extractionStatus, issues: snapshot.issues, attachmentId });
  });

  // Remove an attachment: drops the row and its dedicated source so the
  // content can never reach a later inference request.
  app.delete("/api/v1/attachments/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const row = ctx.db.prepare("SELECT id, source_id FROM attachments WHERE id = ?").get(id) as
      | { id: string; source_id: string | null }
      | undefined;
    if (!row) return notFound(reply, "Attachment not found");
    const remove = ctx.db.transaction(() => {
      ctx.db.prepare("DELETE FROM attachments WHERE id = ?").run(id);
      if (row.source_id) {
        // CASCADE removes source_versions and excerpts.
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
      const versions = ctx.db.prepare("SELECT id, content_hash, extraction_status, total_bytes, truncated, observed_at FROM source_versions WHERE source_id = ? ORDER BY observed_at").all(id) as Array<Record<string, unknown>>;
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

  // Scoped listing for the file picker: chat-owned, owner-library and
  // project-scoped sources for the chat's project. The unfiltered
  // listSources() service method stays internal (hydration, backup).
  app.get("/api/v1/sources", async (request) => {
    const chatId = (request.query as { chatId?: string }).chatId ?? null;
    const rows = listScopedSources(ctx.db, chatId);
    return { sources: rows };
  });

  app.get("/api/v1/sources/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const record = sources.getSource(id);
    if (!record) return notFound(reply, "Source not found");
    const versions = ctx.db.prepare("SELECT id, content_hash, extraction_status, total_bytes, truncated, observed_at FROM source_versions WHERE source_id = ? ORDER BY observed_at").all(id) as Array<Record<string, unknown>>;
    return { source: { ...record, versions } };
  });

  app.get("/api/v1/evidence/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const evidence = sources.getEvidence(id);
    if (!evidence) return notFound(reply, "Evidence not found");
    return { evidence };
  });

  app.get("/api/v1/mcp/servers", async () => ({ servers: mcp.listConfigs().map(redactSecrets) }));

  app.post("/api/v1/mcp/servers", async (request, reply) => {
    const body = validate(McpAddServerRequest, request.body, reply);
    if (!body) return;
    const id = newId("mcp");
    let secretRef: string | null = null;
    if (body.bearerToken) secretRef = ctx.vault.encrypt(body.bearerToken);
    mcp.registerConfig({ id, name: body.name, transport: body.transport, endpoint: body.endpoint, command: body.command, args: body.args, cwd: body.cwd, bearerToken: body.bearerToken, approvedToolNames: body.approvedToolNames });
    ctx.db.prepare("INSERT INTO mcpservers (id, name, transport, endpoint, command, args_json, cwd, secret_ref, approved_tools_json, disabled, discovery_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)")
      .run(id, body.name, body.transport, body.endpoint ?? null, body.command ?? null, JSON.stringify(body.args ?? []), body.cwd ?? null, secretRef, JSON.stringify(body.approvedToolNames), new Date().toISOString(), new Date().toISOString());
    return reply.code(201).send({ server: redactSecrets({ id, name: body.name, transport: body.transport }) });
  });

  app.post("/api/v1/mcp/servers/:id/discover", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const discovery = await mcp.discover(id, true);
      ctx.db.prepare("UPDATE mcpservers SET discovery_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(discovery), new Date().toISOString(), id);
      return { discovery };
    } catch (err) { return unprocessable(reply, `Discovery failed: ${String(err)}`); }
  });

  app.post("/api/v1/mcp/tools/call", async (request, reply) => {
    const body = validate(McpToolCallRequest, request.body, reply);
    if (!body) return;
    const result = await mcp.callTool(body.serverId, body.toolName, body.arguments as Record<string, unknown>);
    return { result };
  });

  app.post("/api/v1/documents", async (request, reply) => {
    const body = validate(CreateDocumentRequest, request.body, reply);
    if (!body) return;
    const id = newId("doc"); const now = new Date().toISOString();
    ctx.db.prepare("INSERT INTO documents (id, chat_id, branch_id, title, format, current_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)").run(id, body.chatId, body.branchId, body.title, body.format, now, now);
    ctx.db.prepare("INSERT INTO document_versions (id, document_id, revision, author, base_revision, sections_json, edit_records_json, change_summary, created_at) VALUES (?, ?, 1, 'model', 0, ?, '[]', NULL, ?)").run(newId("dv"), id, JSON.stringify([]), now);
    return reply.code(201).send({ document: { id, title: body.title, format: body.format, currentRevision: 1 } });
  });

  app.get("/api/v1/documents/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const doc = ctx.db.prepare("SELECT * FROM documents WHERE id = ?").get(id) as Record<string, unknown> | null;
    if (!doc) return notFound(reply, "Document not found");
    const revisions = ctx.db.prepare("SELECT * FROM document_versions WHERE document_id = ? ORDER BY revision").all(id) as Array<Record<string, unknown>>;
    return { document: redactSecrets(doc), revisions: revisions.map(redactSecrets) };
  });

  app.post("/api/v1/documents/:id/revisions", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(ReviseDocumentRequest, request.body, reply);
    if (!body) return;
    const doc = ctx.db.prepare("SELECT * FROM documents WHERE id = ?").get(id) as Record<string, unknown> | null;
    if (!doc) return notFound(reply, "Document not found");
    if (doc["current_revision"] !== body.baseRevision) return conflict(reply, "Revision conflict", { expected: body.baseRevision, actual: doc["current_revision"] });
    const newRevision = (doc["current_revision"] as number) + 1; const now = new Date().toISOString();
    ctx.db.prepare("INSERT INTO document_versions (id, document_id, revision, author, base_revision, sections_json, edit_records_json, change_summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(newId("dv"), id, newRevision, body.author, body.baseRevision, JSON.stringify(body.sections), JSON.stringify(body.editRecords ?? []), body.changeSummary ?? null, now);
    ctx.db.prepare("UPDATE documents SET current_revision = ?, updated_at = ? WHERE id = ?").run(newRevision, now, id);
    return { document: { id, currentRevision: newRevision } };
  });

  app.get("/api/v1/documents/:id/export", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(ExportDocumentRequest, request.query ?? {}, reply);
    if (!body) return;
    const doc = ctx.db.prepare("SELECT * FROM documents WHERE id = ?").get(id) as Record<string, unknown> | null;
    if (!doc) return notFound(reply, "Document not found");
    const revision = body.revision ?? (doc["current_revision"] as number);
    const version = ctx.db.prepare("SELECT * FROM document_versions WHERE document_id = ? AND revision = ?").get(id, revision) as Record<string, unknown> | null;
    if (!version) return notFound(reply, "Revision not found");
    if (body.format === "json") {
      reply.header("content-type", "application/json");
      return { document: redactSecrets(doc), revision, exportMeta: { revision, freshness: "fresh", redaction: body.includeCredentials ? "none" : "credentials-omitted", exportedAt: new Date().toISOString() } };
    }
    const sections = JSON.parse(version["sections_json"] as string) as Array<{ title: string; text: string }>;
    const lines: string[] = [`# ${doc["title"]}`, ""];
    for (const section of sections) { lines.push(`## ${section.title}`, "", section.text, ""); }
    lines.push("---", `*Exported revision ${revision} · ${new Date().toISOString()}*`);
    reply.header("content-type", "text/markdown; charset=utf-8");
    reply.header("content-disposition", `attachment; filename="${id}-r${revision}.md"`);
    return lines.join("\n");
  });

  app.put("/api/v1/effort-preference", async (request, reply) => {
    const body = validate(EffortPreferenceRequest, request.body, reply);
    if (!body) return;
    const userId = currentUser(request); const now = new Date().toISOString();
    ctx.db.prepare("INSERT INTO effort_preferences (id, user_id, scope, chat_id, connection_id, model_id, effort, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, scope, chat_id, connection_id, model_id) DO UPDATE SET effort = excluded.effort, updated_at = excluded.updated_at")
      .run(newId("pref"), userId, body.scope, body.chatId ?? null, body.connectionId ?? null, body.modelId ?? null, body.effort, now);
    return { ok: true };
  });

  app.post("/api/v1/compare", async (request, reply) => {
    const body = validate(CompareRequest, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);

    const existing = repo.findByIdempotency(userId, body.idempotencyKey);
    if (existing) {
      if (existing.request_digest === digest(body)) return reply.code(200).send(JSON.parse(existing.response_json));
      return conflict(reply, "Idempotency key reused with a different payload");
    }
    if (body.connectionAId === body.connectionBId) {
      return unprocessable(reply, "Compare requires two distinct connections");
    }

    const connA = repo.getConnection(body.connectionAId) as Record<string, unknown> | null;
    const connB = repo.getConnection(body.connectionBId) as Record<string, unknown> | null;
    if (!connA) return notFound(reply, "Connection A not found");
    if (!connB) return notFound(reply, "Connection B not found");

    // Resolve the shared parent snapshot: both sides fork from the same message.
    if (!body.branchId) return notFound(reply, "Branch not found");
    const branch = repo.getBranch(body.branchId);
    if (!branch) return notFound(reply, "Branch not found");
    const parentMessageId = body.parentMessageId ?? branch.head_message_id;
    if (parentMessageId) {
      const parent = repo.getMessage(parentMessageId);
      if (!parent || parent.chat_id !== branch.chat_id) return notFound(reply, "Parent message not found");
    }

    const capability = { kind: "enum" as const, levels: ["low" as const, "medium" as const, "high" as const, "max" as const] };
    const resolution = resolveReasoning({
      capability, turnOverride: body.effort, workScope: "chat", detail: body.detail ?? "adaptive",
      task: { extraction: false, explanation: false, complex: false, explicitDeep: false, evidenceInScope: body.sourceScopeIds.length > 0 },
      responseAllowance: 4096,
    });
    const budget = defaultBudgetFor("chat");
    const effortSelection = toEffortSelection(resolution);

    const runs: Array<{ runId: string; messageId: string; branchId: string; connectionId: string; modelId: string }> = [];
    for (const side of [
      { connectionId: body.connectionAId, modelId: body.modelAId, connection: connA },
      { connectionId: body.connectionBId, modelId: body.modelBId, connection: connB },
    ] as const) {
      // Isolated sibling branch sharing the same parent snapshot.
      const sibling = repo.createBranch(branch.chat_id, branch.id, parentMessageId);
      const userMessage = repo.appendMessage({
        chatId: branch.chat_id, branchId: sibling.id, parentMessageId,
        role: "user", content: body.text, status: "complete",
        settings: { effort: body.effort ?? null, detail: body.detail ?? null, workScope: "chat", compare: true },
      });
      repo.setBranchHead(sibling.id, userMessage.id);
      const run = repo.createRun({
        chatId: branch.chat_id, branchId: sibling.id, parentMessageId: userMessage.id, workScope: "chat",
        connectionId: side.connectionId, modelId: side.modelId, budget,
        frozenInput: {
          text: body.text, attachmentIds: [], sourceScopeIds: body.sourceScopeIds,
          effortSelection, detail: resolution.effectiveDetail, workScope: "chat",
          liveTools: body.liveTools,
        },
      });
      ctx.enqueueRun(run.id);
      const assistantMessage = repo.appendMessage({
        chatId: branch.chat_id, branchId: sibling.id, parentMessageId: userMessage.id, role: "assistant", content: "", status: "streaming",
        settings: { effort: resolution.effective, detail: resolution.effectiveDetail, workScope: "chat", model: side.modelId, connectionId: side.connectionId, compare: true },
      });
      runs.push({ runId: run.id, messageId: assistantMessage.id, branchId: sibling.id, connectionId: side.connectionId, modelId: side.modelId });
    }

    const response = { runs, resolution: effortSelection, liveTools: body.liveTools };
    repo.saveIdempotency(userId, body.idempotencyKey, digest(body), response);
    return reply.code(200).send(response);
  });

  // Context exclusion: the user removes one prior message from FUTURE
  // inference context. Originals stay in the transcript; nothing is deleted.
  app.patch("/api/v1/messages/:id/context-exclusion", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as { excluded?: boolean };
    const row = ctx.db.prepare("SELECT id, branch_id FROM messages WHERE id = ?").get(id) as { id: string; branch_id: string } | undefined;
    if (!row) return notFound(reply, "Message not found");
    const branch = ctx.db.prepare("SELECT chat_id FROM branches WHERE id = ?").get(row.branch_id) as { chat_id: string } | undefined;
    if (!branch || !repo.getChat(branch.chat_id)) return notFound(reply, "Message not found");
    ctx.db.prepare("UPDATE messages SET context_excluded = ? WHERE id = ?").run(body.excluded ? 1 : 0, id);
    return { ok: true, messageId: id, excluded: Boolean(body.excluded) };
  });

  app.post("/api/v1/pins", async (request, reply) => {
    const body = validate(PinRequest, request.body, reply);
    if (!body) return;
    const id = newId("pin");
    ctx.db.prepare("INSERT INTO pins (id, scope, scope_id, text, created_at) VALUES (?, ?, ?, ?, ?)").run(id, body.scope, body.scopeId, body.text, new Date().toISOString());
    return reply.code(201).send({ pin: { id, scope: body.scope, scopeId: body.scopeId, text: body.text } });
  });

  app.get("/api/v1/settings", async (request) => {
    const userId = currentUser(request);
    const row = ctx.db.prepare("SELECT * FROM settings WHERE user_id = ?").get(userId) as Record<string, unknown> | null;
    return { settings: row ? redactSecrets(row) : null };
  });

  const SettingsUpdate = z.object({
    theme: z.enum(["dark", "light", "system"]).optional(),
    personalInstructions: z.string().max(50_000).optional(),
    defaultEffort: EffortRequest.nullable().optional(),
    defaultDetail: Detail.optional(),
    sendOnEnter: z.boolean().optional(),
    usageCapTokensPerDay: z.number().int().nonnegative().nullable().optional(),
  });

  app.put("/api/v1/settings", async (request, reply) => {
    const userId = currentUser(request);
    const body = validate(SettingsUpdate, request.body, reply);
    if (!body) return;
    const now = new Date().toISOString();
    const fields: string[] = ["updated_at = ?"]; const values: unknown[] = [now];
    if (body.theme != null) { fields.push("theme = ?"); values.push(body.theme); }
    if (body.personalInstructions != null) { fields.push("personal_instructions = ?"); values.push(body.personalInstructions); }
    if (body.defaultEffort !== undefined) { fields.push("default_effort = ?"); values.push(body.defaultEffort); }
    if (body.defaultDetail != null) { fields.push("default_detail = ?"); values.push(body.defaultDetail); }
    if (body.sendOnEnter != null) { fields.push("send_on_enter = ?"); values.push(body.sendOnEnter ? 1 : 0); }
    if (body.usageCapTokensPerDay !== undefined) { fields.push("usage_cap_tokens_per_day = ?"); values.push(body.usageCapTokensPerDay); }
    values.push(userId);
    ctx.db.prepare(`UPDATE settings SET ${fields.join(", ")} WHERE user_id = ?`).run(...values);
    return { ok: true };
  });

  app.get("/api/v1/usage", async (request) => {
    const userId = currentUser(request);
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    return { usage: repo.sumUsage(userId, since) };
  });

  app.get("/api/v1/grants", async () => ({ grants: (ctx.db.prepare("SELECT * FROM grants ORDER BY granted_at DESC").all() as Array<Record<string, unknown>>).map(redactSecrets) }));

  app.post("/api/v1/grants", async (request, reply) => {
    const body = validate(GrantRequest, request.body, reply);
    if (!body) return;
    // Referenced scope object must exist: grants silently pointing at
    // nonexistent chats would authorize nothing while appearing active.
    if (body.scope === "chat") {
      const chat = repo.getChat(body.scopeId);
      if (!chat) return notFound(reply, "Chat not found for grant scope");
    } else if (body.scope === "project") {
      const project = ctx.db.prepare("SELECT id FROM projects WHERE id = ?").get(body.scopeId);
      if (!project) return notFound(reply, "Project not found for grant scope");
    }
    const id = newId("grant");
    ctx.db.prepare("INSERT INTO grants (id, subject_kind, subject_id, scope, scope_id, granted_at, revoked_at, note) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)").run(id, body.subjectKind, body.subjectId, body.scope, body.scopeId, new Date().toISOString(), body.note ?? null);
    return reply.code(201).send({ grant: { id } });
  });

  app.delete("/api/v1/grants/:id", async (request) => {
    const { id } = request.params as { id: string };
    ctx.db.prepare("UPDATE grants SET revoked_at = ? WHERE id = ?").run(new Date().toISOString(), id);
    return { ok: true };
  });

  app.get("/api/v1/projects", async () => ({ projects: (ctx.db.prepare("SELECT * FROM projects ORDER BY created_at").all() as Array<Record<string, unknown>>).map(redactSecrets) }));
  app.post("/api/v1/projects", async (request, reply) => {
    const body = validate(CreateProjectRequest, request.body, reply);
    if (!body) return;
    const id = newId("proj"); const now = new Date().toISOString();
    ctx.db.prepare("INSERT INTO projects (id, name, instructions, allowed_connection_ids, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, ?)").run(id, body.name, body.instructions ?? "", now, now);
    return reply.code(201).send({ project: { id, name: body.name } });
  });

  // --- Memories (user-approved, inspectable, editable) ---

  app.get("/api/v1/memories", async (request) => {
    const userId = currentUser(request);
    const rows = ctx.db.prepare("SELECT * FROM memories WHERE user_id = ? ORDER BY updated_at DESC").all(userId) as Array<Record<string, unknown>>;
    return { memories: rows.map(redactSecrets) };
  });

  app.post("/api/v1/memories", async (request, reply) => {
    const body = validate(MemoryRequest, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const now = new Date().toISOString();
    const id = newId("mem");
    ctx.db.prepare("INSERT INTO memories (id, user_id, content, scope, scope_id, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'user', ?, ?)")
      .run(id, userId, body.content, body.scope, body.scopeId ?? null, now, now);
    return reply.code(201).send({ memory: { id, content: body.content, scope: body.scope, scopeId: body.scopeId ?? null } });
  });

  app.delete("/api/v1/memories/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const userId = currentUser(request);
    const result = ctx.db.prepare("DELETE FROM memories WHERE id = ? AND user_id = ?").run(id, userId);
    if (result.changes === 0) return notFound(reply, "Memory not found");
    return { ok: true };
  });

  // --- Composer drafts (per branch, survives reload) ---

  app.get("/api/v1/drafts", async (request) => {
    const userId = currentUser(request);
    const rows = ctx.db.prepare(
      "SELECT d.branch_id, d.text, d.attachment_ids_json, d.updated_at FROM drafts d WHERE d.user_id = ?",
    ).all(userId) as Array<Record<string, unknown>>;
    return {
      drafts: rows.map((r) => {
        const safe = redactSecrets({ ...r }) as Record<string, unknown>;
        return { ...safe, attachmentIds: r["attachment_ids_json"] ? JSON.parse(r["attachment_ids_json"] as string) : [] };
      }),
    };
  });

  app.put("/api/v1/drafts", async (request, reply) => {
    const body = validate(DraftRequest, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const now = new Date().toISOString();
    ctx.db.prepare(
      "INSERT INTO drafts (id, user_id, branch_id, text, attachment_ids_json, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, branch_id) DO UPDATE SET text = excluded.text, attachment_ids_json = excluded.attachment_ids_json, updated_at = excluded.updated_at",
    ).run(newId("draft"), userId, body.branchId, body.text, JSON.stringify(body.attachmentIds ?? []), now);
    return { ok: true };
  });

  app.get("/api/v1/chats/:id/context", async (request, reply) => {
    const { id } = request.params as { id: string };
    const chat = repo.getChat(id);
    if (!chat) return notFound(reply, "Chat not found");
    // The preview resolves the SAME fields the dispatcher resolves: active
    // branch head, ancestry, granted sources, attachments — through the
    // worker's authoritative assembly. Read-only; zero inference calls.
    const branchId = chat["active_branch_id"] ?? repo.listBranches(id)[0]?.id;
    if (!branchId) return notFound(reply, "No branch");
    // The head user message stands in for a run's parent so the preview
    // shows what the NEXT turn would include.
    const head = repo.listMessages(branchId).filter((m) => m.role === "user").at(-1);
    const pseudoRun = { id: "preview", chat_id: id, branch_id: branchId, parent_message_id: head?.id ?? null };
    const pendingScope = ctx.pendingPreviewScope.get(id) ?? { sourceScopeIds: [] as string[], attachmentIds: [] as string[] };
    const assembled = ctx.worker.assembleChatRequest(pseudoRun, { ...pendingScope, text: "" }, repo);
    return { breakdown: { report: assembled.report, messageCount: assembled.messages.length } };
  });

  app.post("/api/v1/operator/backup", async (request, reply) => {
    const body = request.body as { path?: string };
    if (!body.path) return badRequest(reply, "path required");
    return { backup: await ctx.backup(body.path) };
  });

  app.post("/api/v1/operator/restore", async (request, reply) => {
    const body = request.body as { path?: string };
    if (!body.path) return badRequest(reply, "path required");
    return { restore: await ctx.restore(body.path) };
  });
}
