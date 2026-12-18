import { z } from "zod";
import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  BootstrapRequest, LoginRequest, TurnRequest, BranchRequest,
  EffortPreferenceRequest, CompareRequest, SearchRequest, CreateChatRequest,
  GrantRequest,
  EffortRequest, Detail, RegenerateRequest, ContinueRequest,
  DraftRequest, SubagentPreferences, ContextPreviewRequest, PromptPresetRequest,
  type ConnectionKind, type WorkScope,
} from "@noesis/contracts";
import { defaultBudgetFor } from "@noesis/runtime";
import { newId } from "@noesis/sources";
import { acceptTurn, resolveTurnImageSelections, resolveFrozenSources } from "./conversations/submit-turn.js";
import { resolveModelEffort } from "./conversations/resolve-model-settings.js";
import { validateAndOrderImport } from "./conversations/import-chat.js";
import { assembleTurnContext } from "./context/assemble-turn.js";
import { registerRunRoutes } from "./routes/runs.js";
import { registerConnectionRoutes } from "./routes/connections.js";
import { registerSourcesAndMcpRoutes } from "./routes/sources-mcp.js";
import { registerDocumentRoutes } from "./routes/documents.js";
import { registerProjectAndMemoryRoutes } from "./routes/projects.js";
import { registerImageRoutes } from "./routes/images.js";
import { Repository } from "./db/repository.js";
import { redactSecrets } from "./storage/vault.js";
import { hashPassword, verifyPassword, hashSetupSecret } from "./auth/password.js";
import { createSession, resolveSession, revokeSession, setSessionCookie, clearSessionCookie, getSessionToken } from "./auth/sessions.js";
import type { ServerContext } from "./context.js";
import { badRequest, notFound, conflict, unauthorized, forbidden, unprocessable, validate } from "./routes/http.js";

function digest(obj: unknown): string {
  return createHash("sha256").update(JSON.stringify(obj)).digest("hex");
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
  context_excluded?: number;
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
    contextExcluded: row.context_excluded === 1,
    settings: row.settings_json ? JSON.parse(row.settings_json) : null,
    usage: row.usage_json ? JSON.parse(row.usage_json) : null,
    createdAt: row.created_at,
    citations: [],
  };
}

export async function registerApiRoutes(app: FastifyInstance, ctx: ServerContext): Promise<void> {
  const repo = new Repository(ctx.db);

  registerRunRoutes(app, ctx, repo);
  registerConnectionRoutes(app, ctx, repo);
  registerSourcesAndMcpRoutes(app, ctx);
  registerDocumentRoutes(app, ctx);
  registerProjectAndMemoryRoutes(app, ctx);
  registerImageRoutes(app, ctx, repo, currentUser);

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
    // CSRF guard for state-changing requests: if Origin (or Referer) is present,
    // its host must match the request Host header.
    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      const origin = request.headers["origin"];
      const host = request.headers["host"];
      if (typeof origin === "string" && origin.length > 0 && typeof host === "string" && host.length > 0) {
        try {
          const parsedOrigin = new URL(origin);
          if (parsedOrigin.host !== host) {
            return forbidden(reply, "Cross-origin state-changing request rejected");
          }
        } catch {
          return forbidden(reply, "Malformed Origin header");
        }
      }
    }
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

  app.get("/api/v1/chats", async (request) => {
    // Temporary chats past their TTL are removed lazily on listing.
    repo.purgeExpiredTemporaryChats(new Date().toISOString());
    const includeArchived = (request.query as { includeArchived?: string }).includeArchived === "1";
    return { chats: repo.listChats(includeArchived) };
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
        const pathMessageIds = new Set(path.map((m) => m.id));
        const liveRunRow = ctx.db.prepare(
          `SELECT id, assistant_message_id, state, state_version
           FROM runs
           WHERE chat_id = ?
             AND branch_id = ?
             AND parent_run_id IS NULL
             AND assistant_message_id IS NOT NULL
             AND state NOT IN ('completed', 'partial', 'failed', 'cancelled')
           ORDER BY created_at DESC
           LIMIT 1`,
        ).get(id, resolvedBranchId) as
          | { id: string; assistant_message_id: string | null; state: string; state_version: number }
          | undefined;
        const activeRun =
          liveRunRow && liveRunRow.assistant_message_id && pathMessageIds.has(liveRunRow.assistant_message_id)
            ? {
                runId: liveRunRow.id,
                messageId: liveRunRow.assistant_message_id,
                state: liveRunRow.state,
                stateVersion: liveRunRow.state_version,
              }
            : null;
        return {
          chat,
          branches,
          messages: path.map(toMessageDTO),
          activeBranchId: resolvedBranchId,
          headMessageId: branch.head_message_id,
          activeRun,
        };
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

  // --- Private conversation export & validated reimport (§3.3) ---

  app.get("/api/v1/chats/:id/export", async (request, reply) => {
    const { id } = request.params as { id: string };
    const chat = repo.getChat(id);
    if (!chat) return notFound(reply, "Chat not found");
    const branches = repo.listBranches(id);
    const messages = branches.flatMap((b) => repo.listMessages(b.id)).map(toMessageDTO);
    const payload = {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      chat: { title: chat.title, archived: Boolean(chat.archived), pinned: Boolean(chat.pinned) },
      branches: branches.map((b) => ({ id: b.id, parentId: b.parent_id, headMessageId: b.head_message_id })),
      messages: messages.map((m) => ({
        id: m["id"],
        branchId: m["branchId"],
        parentId: m["parentId"],
        role: m["role"],
        content: m["content"],
        status: m["status"],
        contextExcluded: Boolean(m["contextExcluded"]),
        createdAt: m["createdAt"],
      })),
    };
    reply.header("content-type", "application/json; charset=utf-8");
    reply.header("content-disposition", `attachment; filename="noesis-chat-${id}.json"`);
    return payload;
  });

  const ImportChatSchema = z.object({
    schemaVersion: z.literal(1),
    chat: z.object({
      title: z.string().min(1).max(200),
      archived: z.boolean().optional(),
      pinned: z.boolean().optional(),
    }),
    branches: z.array(z.object({ id: z.string(), parentId: z.string().nullable().optional(), headMessageId: z.string().nullable().optional() })).min(1),
    messages: z.array(
      z.object({
        id: z.string(),
        branchId: z.string(),
        parentId: z.string().nullable().optional(),
        role: z.enum(["user", "assistant", "system", "tool"]),
        content: z.string(),
        status: z.string().default("complete"),
        contextExcluded: z.boolean().optional(),
      }),
    ),
  });

  app.post("/api/v1/chats/import", async (request, reply) => {
    const body = validate(ImportChatSchema, request.body, reply);
    if (!body) return;

    const validated = validateAndOrderImport(body);
    if (!validated.ok) return unprocessable(reply, validated.message);
    const { orderedBranches, orderedMessages } = validated;

    const tx = ctx.db.transaction(() => {
      const created = repo.createChat(body.chat.title, null, { temporary: false });
      const initialBranch = repo.listBranches(created.id)[0]!;
      if (body.chat.archived !== undefined || body.chat.pinned !== undefined) {
        repo.updateChat(created.id, {
          ...(body.chat.archived !== undefined ? { archived: body.chat.archived } : {}),
          ...(body.chat.pinned !== undefined ? { pinned: body.chat.pinned } : {}),
        });
      }
      const branchMap = new Map<string, string>();
      // First root branch in topological order maps to the auto-created initial branch;
      // all remaining branches are created in parent-before-child dependency order.
      branchMap.set(orderedBranches[0]!.id, initialBranch.id);
      for (let i = 1; i < orderedBranches.length; i++) {
        const b = orderedBranches[i]!;
        const mappedParent = b.parentId != null ? branchMap.get(b.parentId)! : null;
        const newBr = repo.createBranch(created.id, mappedParent, null);
        branchMap.set(b.id, newBr.id);
      }
      const msgMap = new Map<string, string>();
      for (const m of orderedMessages) {
        const targetBranch = branchMap.get(m.branchId)!;
        const parentId = m.parentId != null ? msgMap.get(m.parentId)! : null;
        const inserted = repo.appendMessage({
          chatId: created.id,
          branchId: targetBranch,
          parentMessageId: parentId,
          role: m.role,
          content: m.content,
          status: m.status,
          contextExcluded: m.contextExcluded === true,
        });
        msgMap.set(m.id, inserted.id);
      }
      for (const b of orderedBranches) {
        const targetBranch = branchMap.get(b.id)!;
        const mappedHead = b.headMessageId != null ? msgMap.get(b.headMessageId)! : null;
        if (mappedHead) repo.setBranchHead(targetBranch, mappedHead);
      }
      return repo.getChat(created.id)!;
    });
    const chat = tx();
    return reply.code(201).send({ chat });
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
      // Independent fork: new chat using its single initial branch, copied
      // prefix through the selected message inclusive, fresh IDs with remapped
      // parents, and preserved context_excluded flags committed atomically.
      const path = repo.ancestorPath(sourceBranch.id, body.fromMessageId);
      const forkTx = ctx.db.transaction(() => {
        const newChat = repo.createChat(body.title ?? `${chat.title} (fork)`, null);
        const newBranch = repo.listBranches(newChat.id)[0]!;
        const idMap = new Map<string, string>();
        for (const msg of path) {
          const copy = repo.appendMessage({
            chatId: newChat.id,
            branchId: newBranch.id,
            parentMessageId: msg.parent_message_id ? idMap.get(msg.parent_message_id) ?? null : null,
            role: msg.role,
            content: msg.content,
            status: msg.status,
            contextExcluded: msg.context_excluded === 1,
            settings: msg.settings_json ? { ...(JSON.parse(msg.settings_json) as Record<string, unknown>), forkedFrom: msg.id, forkedFromChat: id } : { forkedFrom: msg.id, forkedFromChat: id },
          });
          idMap.set(msg.id, copy.id);
        }
        const newHead = idMap.get(body.fromMessageId) ?? null;
        if (newHead) repo.setBranchHead(newBranch.id, newHead);
        repo.updateChat(newChat.id, { activeBranchId: newBranch.id });
        const response = { chatId: newChat.id, branchId: newBranch.id, headMessageId: newHead, forked: true };
        repo.saveIdempotency(userId, body.idempotencyKey, digest(body), response);
        return response;
      });
      return reply.code(201).send(forkTx());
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

    const requestDigest = digest({ op: "regenerate", chatId: id, body });
    const existing = repo.findByIdempotency(userId, body.idempotencyKey);
    if (existing) {
      if (existing.request_digest === requestDigest) return reply.code(202).send(JSON.parse(existing.response_json));
      return conflict(reply, "Idempotency key reused with a different payload");
    }

    const userMessage = repo.getMessage(body.userMessageId);
    if (!userMessage || userMessage.chat_id !== id) return notFound(reply, "User message not found");
    if (userMessage.role !== "user") return unprocessable(reply, "Regeneration requires a user message");

    const sourceBranch = repo.getBranch(userMessage.branch_id);
    if (!sourceBranch) return notFound(reply, "Branch not found");

    // Preserve the original turn's model, connection, budget, and frozen inputs
    // when omitted — never silently fall back to connection row 0 or raise caps.
    const originalRun = (
      body.assistantMessageId
        ? ctx.db
            .prepare(
              "SELECT connection_id, model_id, work_scope, budget_json, frozen_input_json FROM runs WHERE chat_id = ? AND assistant_message_id = ? LIMIT 1",
            )
            .get(id, body.assistantMessageId)
        : ctx.db
            .prepare(
              "SELECT connection_id, model_id, work_scope, budget_json, frozen_input_json FROM runs WHERE chat_id = ? AND parent_message_id = ? ORDER BY created_at DESC LIMIT 1",
            )
            .get(id, userMessage.id)
    ) as
      | {
          connection_id: string | null;
          model_id: string | null;
          work_scope: string;
          budget_json: string | null;
          frozen_input_json: string | null;
        }
      | undefined;
    const originalAssistant = (
      body.assistantMessageId
        ? ctx.db
            .prepare("SELECT settings_json FROM messages WHERE chat_id = ? AND id = ? AND role = 'assistant' LIMIT 1")
            .get(id, body.assistantMessageId)
        : ctx.db
            .prepare(
              "SELECT settings_json FROM messages WHERE chat_id = ? AND parent_message_id = ? AND role = 'assistant' ORDER BY created_at DESC LIMIT 1",
            )
            .get(id, userMessage.id)
    ) as { settings_json: string | null } | undefined;
    const originalAssistantSettings = originalAssistant?.settings_json
      ? (JSON.parse(originalAssistant.settings_json) as Record<string, unknown>)
      : {};
    const originalFrozen = originalRun?.frozen_input_json
      ? (JSON.parse(originalRun.frozen_input_json) as Record<string, unknown>)
      : {};
    const userSettings = userMessage.settings_json
      ? (JSON.parse(userMessage.settings_json) as Record<string, unknown>)
      : {};

    let connectionId =
      body.connectionId ??
      originalRun?.connection_id ??
      (originalAssistantSettings["connectionId"] as string | null | undefined) ??
      null;
    let modelId =
      body.modelId ??
      originalRun?.model_id ??
      (originalAssistantSettings["model"] as string | null | undefined) ??
      null;

    if (connectionId && !modelId) {
      const connRow = repo.getConnection(connectionId) as Record<string, unknown> | null;
      modelId = (connRow?.["default_model_id"] as string | null) ?? null;
    }
    if (!connectionId || !modelId) {
      return unprocessable(reply, "No resolvable model for regeneration; select a model and retry");
    }
    const connection = repo.getConnection(connectionId) as Record<string, unknown> | null;
    if (!connection || connection["enabled"] === 0) {
      return unprocessable(reply, "The connection used for this turn is unavailable; select another model");
    }

    const workScope = ((originalRun?.work_scope ?? userSettings["workScope"] ?? "chat") as WorkScope);
    const inheritedBudget = originalRun?.budget_json
      ? { ...defaultBudgetFor(workScope), ...(JSON.parse(originalRun.budget_json) as Record<string, unknown>) }
      : defaultBudgetFor(workScope);
    const detail = ((originalFrozen["detail"] ?? userSettings["detail"] ?? "adaptive") as "adaptive" | "brief" | "standard" | "comprehensive");
    const requestedEffort = (userSettings["effort"] as z.infer<typeof EffortRequest> | null | undefined) ?? undefined;
    const sourceScopeIds = Array.isArray(originalFrozen["sourceScopeIds"]) ? (originalFrozen["sourceScopeIds"] as string[]) : [];

    const effortRes = resolveModelEffort({
      db: ctx.db,
      connectionId,
      modelId,
      connectionKind: (connection["kind"] as ConnectionKind | undefined) ?? "chat_completions",
      requestedEffort,
      detail,
      workScope,
      responseAllowance: typeof originalFrozen["maxOutputTokens"] === "number" ? originalFrozen["maxOutputTokens"] : null,
      evidenceInScope: sourceScopeIds.length > 0,
    });
    if (!effortRes.ok) {
      return unprocessable(reply, effortRes.message, { code: effortRes.code, modelId });
    }
    const { selection: effortSelection, resolution } = effortRes;

    const tx = ctx.db.transaction(() => {
      // Fork a sibling branch AT userMessage.id so the user message stays on
      // the path and both assistant replies remain reachable as alternatives.
      const sibling = repo.createBranch(id, sourceBranch.id, userMessage.id);
      const run = repo.createRun({
        chatId: id,
        branchId: sibling.id,
        parentMessageId: userMessage.id,
        workScope,
        connectionId,
        modelId,
        budget: inheritedBudget,
        frozenInput: {
          ...originalFrozen,
          text: userMessage.content,
          effortSelection,
          detail: resolution.effectiveDetail,
          workScope,
          regeneratedFrom: userMessage.id,
        },
      });
      const assistantMessage = repo.appendMessage({
        chatId: id,
        branchId: sibling.id,
        parentMessageId: userMessage.id,
        role: "assistant",
        content: "",
        status: "streaming",
        settings: {
          effort: resolution.effective,
          detail: resolution.effectiveDetail,
          workScope,
          model: modelId,
          connectionId,
          regenerated: true,
        },
      });
      ctx.db.prepare("UPDATE runs SET assistant_message_id = ? WHERE id = ?").run(assistantMessage.id, run.id);
      repo.setBranchHead(sibling.id, assistantMessage.id);
      repo.updateChat(id, { activeBranchId: sibling.id });
      const response = {
        runId: run.id,
        messageId: assistantMessage.id,
        branchId: sibling.id,
        userMessageId: userMessage.id,
        headMessageId: assistantMessage.id,
        stateVersion: run.state_version,
        resolution: effortSelection,
      };
      repo.saveIdempotency(userId, body.idempotencyKey, requestDigest, response);
      return { runId: run.id, response };
    });

    const committed = tx();
    ctx.enqueueRun(committed.runId);
    return reply.code(202).send(committed.response);
  });

  /** Continue: extend a partial answer using the recorded prefix. */
  app.post("/api/v1/chats/:id/continue", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(ContinueRequest, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const chat = repo.getChat(id);
    if (!chat) return notFound(reply, "Chat not found");

    const requestDigest = digest({ op: "continue", chatId: id, body });
    const existing = repo.findByIdempotency(userId, body.idempotencyKey);
    if (existing) {
      if (existing.request_digest === requestDigest) return reply.code(202).send(JSON.parse(existing.response_json));
      return conflict(reply, "Idempotency key reused with a different payload");
    }

    const assistant = repo.getMessage(body.assistantMessageId);
    if (!assistant || assistant.chat_id !== id) return notFound(reply, "Assistant message not found");
    if (assistant.role !== "assistant") return unprocessable(reply, "Continue requires an assistant message");
    if (assistant.status === "streaming") return conflict(reply, "Cannot continue an active streaming message");

    const settings = (assistant.settings_json ? JSON.parse(assistant.settings_json) : {}) as Record<string, unknown>;
    const resumableStatus =
      assistant.status === "partial" ||
      assistant.status === "cancelled" ||
      assistant.status === "interrupted" ||
      settings["finishReason"] === "length";
    if (!resumableStatus) {
      return unprocessable(reply, "Only partial, interrupted, or cancelled answers can be continued");
    }

    // Resolve target branch and enforce head equality so continuing an older
    // answer can NEVER displace a newer exchange on the active branch.
    const branchId = body.branchId ?? assistant.branch_id;
    const branch = repo.getBranch(branchId);
    if (!branch || branch.chat_id !== id) return notFound(reply, "Branch not found");
    if (body.expectedHeadMessageId && branch.head_message_id !== body.expectedHeadMessageId) {
      return conflict(reply, "Branch head changed; reload before continuing", {
        expectedHead: body.expectedHeadMessageId,
        actualHead: branch.head_message_id,
      });
    }
    if (branch.head_message_id !== assistant.id) {
      return conflict(reply, "Only the current branch tip can be continued; use Branch from this message for older answers", {
        expectedHead: assistant.id,
        actualHead: branch.head_message_id,
      });
    }

    const originalRun = ctx.db
      .prepare("SELECT connection_id, model_id, budget_json, frozen_input_json FROM runs WHERE assistant_message_id = ? LIMIT 1")
      .get(assistant.id) as
      | { connection_id: string | null; model_id: string | null; budget_json: string | null; frozen_input_json: string | null }
      | undefined;
    const originalFrozen = originalRun?.frozen_input_json
      ? (JSON.parse(originalRun.frozen_input_json) as Record<string, unknown>)
      : {};
    const inheritedBudget = originalRun?.budget_json
      ? { ...defaultBudgetFor("chat"), ...(JSON.parse(originalRun.budget_json) as Record<string, unknown>) }
      : defaultBudgetFor("chat");
    const connectionId = (settings["connectionId"] as string | null | undefined) ?? originalRun?.connection_id ?? null;
    const modelId = (settings["model"] as string | null | undefined) ?? originalRun?.model_id ?? null;
    if (connectionId == null || modelId == null) {
      return unprocessable(reply, "The partial answer has no resolvable model; select a model and retry");
    }
    const connection = repo.getConnection(connectionId) as Record<string, unknown> | null;
    if (!connection || connection["enabled"] === 0) {
      return unprocessable(reply, "The connection used for this answer is unavailable");
    }

    const effortRes = resolveModelEffort({
      db: ctx.db,
      connectionId,
      modelId,
      connectionKind: (connection["kind"] as ConnectionKind | undefined) ?? "chat_completions",
      detail: (settings["detail"] as "adaptive") ?? "adaptive",
      workScope: "chat",
      responseAllowance: typeof originalFrozen["maxOutputTokens"] === "number" ? originalFrozen["maxOutputTokens"] : null,
      evidenceInScope: Array.isArray(originalFrozen["sourceScopeIds"]) && originalFrozen["sourceScopeIds"].length > 0,
    });
    if (!effortRes.ok) {
      return unprocessable(reply, effortRes.message, { code: effortRes.code, modelId });
    }
    const { selection: effortSelection, resolution } = effortRes;

    const tx = ctx.db.transaction(() => {
      // Replay check and atomic CAS inside the transaction so racing Continue
      // requests cannot both start inference or displace a newer head.
      const replay = repo.findByIdempotency(userId, body.idempotencyKey);
      if (replay) {
        if (replay.request_digest === requestDigest) {
          return { kind: "replayed" as const, response: JSON.parse(replay.response_json) as Record<string, unknown> };
        }
        return { kind: "idempotency_conflict" as const };
      }
      const freshBranch = repo.getBranch(branchId);
      if (!freshBranch || freshBranch.head_message_id !== assistant.id) {
        return { kind: "stale_head" as const, actualHead: freshBranch?.head_message_id ?? null };
      }

      const run = repo.createRun({
        chatId: id,
        branchId,
        parentMessageId: assistant.id,
        workScope: "chat",
        connectionId,
        modelId,
        budget: inheritedBudget,
        frozenInput: {
          ...originalFrozen,
          text: "",
          continueOf: assistant.id,
          prefix: assistant.content,
          effortSelection,
          detail: resolution.effectiveDetail,
          workScope: "chat",
        },
      });
      const continueMessage = repo.appendMessage({
        chatId: id,
        branchId,
        parentMessageId: assistant.id,
        role: "assistant",
        content: "",
        status: "streaming",
        settings: {
          effort: resolution.effective,
          detail: resolution.effectiveDetail,
          workScope: "chat",
          model: modelId,
          connectionId,
          continues: assistant.id,
        },
      });
      ctx.db.prepare("UPDATE runs SET assistant_message_id = ? WHERE id = ?").run(continueMessage.id, run.id);
      repo.setBranchHead(branchId, continueMessage.id);
      const response = {
        runId: run.id,
        messageId: continueMessage.id,
        branchId,
        continues: assistant.id,
        headMessageId: continueMessage.id,
        stateVersion: run.state_version,
        resolution: effortSelection,
      };
      repo.saveIdempotency(userId, body.idempotencyKey, requestDigest, response);
      return { kind: "accepted" as const, runId: run.id, response };
    });

    const committed = tx();
    if (committed.kind === "replayed") return reply.code(202).send(committed.response);
    if (committed.kind === "idempotency_conflict") return conflict(reply, "Idempotency key reused with a different payload");
    if (committed.kind === "stale_head") {
      return conflict(reply, "Branch head changed; reload before continuing", {
        expectedHead: assistant.id,
        actualHead: committed.actualHead,
      });
    }
    ctx.enqueueRun(committed.runId);
    return reply.code(202).send(committed.response);
  });

  app.post("/api/v1/chats/:id/turns", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(TurnRequest, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const result = await acceptTurn(repo, ctx, id, body, userId);
    switch (result.outcome) {
      case "not_found":
        return notFound(reply, result.message);
      case "unprocessable":
        return unprocessable(reply, result.message, result.details);
      case "conflict":
        return conflict(reply, result.message, result.details);
      case "replayed":
        return reply.code(202).send(result.response);
      case "accepted":
        break;
    }
    const appended = result.response as unknown as {
      run: { id: string; state_version: number };
      userMessage: { id: string };
      assistantMessage: { id: string };
      branchId: string;
      resolution: unknown;
    };
    // The chat's persisted active branch follows the latest interaction.
    const freshChat = repo.getChat(id);
    if (freshChat && freshChat.active_branch_id !== appended.branchId) {
      repo.updateChat(id, { activeBranchId: appended.branchId });
    }
    ctx.enqueueRun(appended.run.id);
    return reply.code(202).send({
      userMessageId: appended.userMessage.id,
      messageId: appended.assistantMessage.id,
      runId: appended.run.id,
      branchId: appended.branchId,
      headMessageId: appended.assistantMessage.id,
      stateVersion: appended.run.state_version,
      resolution: appended.resolution,
    });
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
    if (connA["enabled"] === 0) return unprocessable(reply, "Connection A is disabled");
    if (connB["enabled"] === 0) return unprocessable(reply, "Connection B is disabled");

    // Resolve the shared parent snapshot: validate membership strictly against
    // the path computed from the selected branch's OWN head (never starting
    // from an untrusted proposed parentMessageId).
    if (!body.branchId) return notFound(reply, "Branch not found");
    const branch = repo.getBranch(body.branchId);
    if (!branch) return notFound(reply, "Branch not found");
    const chat = repo.getChat(branch.chat_id);
    if (!chat) return notFound(reply, "Chat not found");
    const branchPath = repo.ancestorPath(branch.id);
    const parentMessageId = body.parentMessageId !== undefined ? body.parentMessageId : branch.head_message_id;
    if (parentMessageId != null) {
      if (!branchPath.some((m) => m.id === parentMessageId)) {
        return unprocessable(reply, "Parent message is not on the selected branch path");
      }
    }

    // Validate, deduplicate, and freeze immutable source versions once across both sides.
    const sourceRes = resolveFrozenSources(ctx, {
      chatId: branch.chat_id,
      projectId: chat.project_id,
      sourceScopeIds: body.sourceScopeIds,
    });
    if (!sourceRes.ok) {
      if (sourceRes.outcome === "not_found") return notFound(reply, sourceRes.message);
      return unprocessable(reply, sourceRes.message, sourceRes.details);
    }
    const frozenSourceRefs = sourceRes.refs;
    const frozenSourceIds = frozenSourceRefs.map((s) => s.sourceId);

    const budget = defaultBudgetFor("chat");
    const sideSpecs = [
      { connectionId: body.connectionAId, modelId: body.modelAId, connection: connA },
      { connectionId: body.connectionBId, modelId: body.modelBId, connection: connB },
    ] as const;
    type EffortOk = Extract<ReturnType<typeof resolveModelEffort>, { ok: true }>;
    const resolvedSides: Array<{
      connectionId: string;
      modelId: string;
      effortSelection: EffortOk["selection"];
      resolution: EffortOk["resolution"];
    }> = [];
    for (const side of sideSpecs) {
      const res = resolveModelEffort({
        db: ctx.db,
        connectionId: side.connectionId,
        modelId: side.modelId,
        connectionKind: (side.connection["kind"] as ConnectionKind | undefined) ?? "chat_completions",
        requestedEffort: body.effort,
        detail: body.detail ?? "adaptive",
        workScope: "chat",
        responseAllowance: null,
        evidenceInScope: frozenSourceIds.length > 0,
      });
      if (!res.ok) {
        return unprocessable(reply, res.message, { code: res.code, modelId: side.modelId });
      }
      resolvedSides.push({
        connectionId: side.connectionId,
        modelId: side.modelId,
        effortSelection: res.selection,
        resolution: res.resolution,
      });
    }

    const tx = ctx.db.transaction(() => {
      const runs: Array<{ runId: string; messageId: string; branchId: string; connectionId: string; modelId: string }> = [];
      for (const side of resolvedSides) {
        // Isolated sibling branch sharing the same parent snapshot.
        const sibling = repo.createBranch(branch.chat_id, branch.id, parentMessageId);
        const userMessage = repo.appendMessage({
          chatId: branch.chat_id,
          branchId: sibling.id,
          parentMessageId,
          role: "user",
          content: body.text,
          status: "complete",
          settings: { effort: body.effort ?? null, detail: body.detail ?? null, workScope: "chat", compare: true },
        });
        const run = repo.createRun({
          chatId: branch.chat_id,
          branchId: sibling.id,
          parentMessageId: userMessage.id,
          workScope: "chat",
          connectionId: side.connectionId,
          modelId: side.modelId,
          budget,
          frozenInput: {
            text: body.text,
            attachmentIds: [],
            sourceScopeIds: frozenSourceIds,
            frozenSourceRefs,
            effortSelection: side.effortSelection,
            detail: side.resolution.effectiveDetail,
            workScope: "chat",
            liveTools: body.liveTools,
          },
        });
        const assistantMessage = repo.appendMessage({
          chatId: branch.chat_id,
          branchId: sibling.id,
          parentMessageId: userMessage.id,
          role: "assistant",
          content: "",
          status: "streaming",
          settings: {
            effort: side.resolution.effective,
            detail: side.resolution.effectiveDetail,
            workScope: "chat",
            model: side.modelId,
            connectionId: side.connectionId,
            compare: true,
          },
        });
        ctx.db.prepare("UPDATE runs SET assistant_message_id = ? WHERE id = ?").run(assistantMessage.id, run.id);
        repo.setBranchHead(sibling.id, assistantMessage.id);
        runs.push({ runId: run.id, messageId: assistantMessage.id, branchId: sibling.id, connectionId: side.connectionId, modelId: side.modelId });
      }
      const response = { runs, resolution: resolvedSides[0]!.effortSelection, liveTools: body.liveTools };
      repo.saveIdempotency(userId, body.idempotencyKey, digest(body), response);
      return { runs, response };
    });

    const committed = tx();
    for (const r of committed.runs) ctx.enqueueRun(r.runId);
    return reply.code(200).send(committed.response);
  });

  // Context exclusion: the user removes one prior message from FUTURE
  // inference context. Originals stay in the transcript; nothing is deleted.
  const ContextExclusionSchema = z.object({ excluded: z.boolean() });
  app.patch("/api/v1/messages/:id/context-exclusion", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(ContextExclusionSchema, request.body, reply);
    if (!body) return;
    const row = ctx.db.prepare("SELECT id, branch_id FROM messages WHERE id = ?").get(id) as { id: string; branch_id: string } | undefined;
    if (!row) return notFound(reply, "Message not found");
    const branch = ctx.db.prepare("SELECT chat_id FROM branches WHERE id = ?").get(row.branch_id) as { chat_id: string } | undefined;
    if (!branch || !repo.getChat(branch.chat_id)) return notFound(reply, "Message not found");
    ctx.db.prepare("UPDATE messages SET context_excluded = ? WHERE id = ?").run(body.excluded ? 1 : 0, id);
    return { ok: true, messageId: id, excluded: body.excluded };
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
    subagents: SubagentPreferences.optional(),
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
    if (body.subagents !== undefined) { fields.push("subagents_json = ?"); values.push(JSON.stringify(body.subagents)); }
    values.push(userId);
    ctx.db.prepare(`UPDATE settings SET ${fields.join(", ")} WHERE user_id = ?`).run(...values);
    return { ok: true };
  });

  // --- Prompt presets (owner-scoped reusable prompts) ---

  app.get("/api/v1/prompt-presets", async (request) => {
    const userId = currentUser(request);
    const rows = ctx.db.prepare("SELECT id, name, content, created_at, updated_at FROM prompt_presets WHERE user_id = ? ORDER BY updated_at DESC").all(userId);
    return { presets: rows };
  });

  app.post("/api/v1/prompt-presets", async (request, reply) => {
    const body = validate(PromptPresetRequest, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const id = newId("preset");
    const now = new Date().toISOString();
    ctx.db.prepare("INSERT INTO prompt_presets (id, user_id, name, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, userId, body.name, body.content, now, now);
    return reply.code(201).send({ preset: { id, name: body.name, content: body.content, created_at: now, updated_at: now } });
  });

  app.delete("/api/v1/prompt-presets/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const userId = currentUser(request);
    const res = ctx.db.prepare("DELETE FROM prompt_presets WHERE id = ? AND user_id = ?").run(id, userId);
    if (res.changes === 0) return notFound(reply, "Preset not found");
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
    const qBranchId = (request.query as { branchId?: string }).branchId;
    const branchId = qBranchId ?? chat["active_branch_id"] ?? repo.listBranches(id)[0]?.id;
    if (!branchId) return notFound(reply, "No branch");
    const branch = repo.getBranch(branchId);
    if (!branch || branch.chat_id !== id) return notFound(reply, "Branch not found");
    // Read-only summary through the independent authoritative assembler (zero
    // worker coupling, zero inference calls). Includes the full saved branch
    // ancestry through its current head (including the latest assistant answer).
    const assembled = assembleTurnContext(
      { db: ctx.db, sources: ctx.sources, blobs: ctx.blobs },
      {
        chatId: id,
        branchId,
        includeHeadMessageId: branch.head_message_id ?? null,
        text: "",
        userId: currentUser(request),
      },
    );
    return {
      breakdown: {
        branchId,
        headMessageId: branch.head_message_id ?? null,
        report: assembled.report,
        messageCount: assembled.messages.length,
        roles: assembled.messages.map((m) => m.role),
        modelContextTokens: assembled.modelContextTokens,
        effectiveOutputReserve: assembled.effectiveOutputReserve,
      },
    };
  });

  // Validated read-only unsent-draft preview (§1 G, §4): accepts explicit
  // branch/head, draft text, picked sources/attachments and model without
  // writing state, leaking private drafts in URLs, or calling inference.
  app.post("/api/v1/chats/:id/context/preview", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(ContextPreviewRequest, request.body, reply);
    if (!body) return;
    const chat = repo.getChat(id);
    if (!chat) return notFound(reply, "Chat not found");
    const branchId = body.branchId ?? chat["active_branch_id"] ?? repo.listBranches(id)[0]?.id;
    if (!branchId) return notFound(reply, "No branch");
    const branch = repo.getBranch(branchId);
    if (!branch || branch.chat_id !== id) return notFound(reply, "Branch not found");
    if (body.expectedHeadMessageId !== undefined && body.expectedHeadMessageId !== branch.head_message_id) {
      return conflict(reply, "Branch head changed; reload before previewing", {
        expectedHead: body.expectedHeadMessageId,
        actualHead: branch.head_message_id,
      });
    }
    const userId = currentUser(request);
    // Validate source & attachment scope exactly as turn acceptance does (read-only).
    const chatRow = ctx.db.prepare("SELECT project_id FROM chats WHERE id = ?").get(id) as { project_id: string | null } | undefined;
    for (const sourceId of body.sourceScopeIds) {
      const record = ctx.sources.getSource(sourceId);
      if (!record) return notFound(reply, `Source ${sourceId} not found`);
      const eligible =
        record.chatId === id ||
        record.accessScope === "owner" ||
        (record.accessScope === "project" && record.projectId != null && record.projectId === chatRow?.project_id);
      if (!eligible) return notFound(reply, `Source ${sourceId} is not in scope for this chat`);
    }
    let connectionId = body.connectionId ?? null;
    let modelId = body.modelId ?? null;
    if (body.modelRefId) {
      const row = ctx.db.prepare("SELECT connection_id, model_id FROM models WHERE id = ?").get(body.modelRefId) as { connection_id: string; model_id: string } | undefined;
      if (row) {
        connectionId = row.connection_id;
        modelId = row.model_id;
      }
    }
    const selRes = resolveTurnImageSelections(ctx.db, {
      userId,
      chatId: id,
      chatProjectId: chatRow?.project_id ?? null,
      attachmentIds: body.attachmentIds,
      imageSelections: body.imageSelections,
      connectionId,
      modelId,
    });
    if (!selRes.ok) {
      if (selRes.outcome === "not_found") return notFound(reply, selRes.message);
      if (selRes.outcome === "conflict") return conflict(reply, selRes.message);
      return unprocessable(reply, selRes.message, selRes.details);
    }

    try {
      const assembled = assembleTurnContext(
        { db: ctx.db, sources: ctx.sources, blobs: ctx.blobs },
        {
          chatId: id,
          branchId,
          includeHeadMessageId: branch.head_message_id ?? null,
          text: body.text,
          sourceScopeIds: body.sourceScopeIds,
          attachmentIds: selRes.effectiveAttachmentIds,
          imageSelectionsCount: selRes.selections.length,
          connectionId,
          modelId,
          maxOutputTokens: body.maxOutputTokens ?? null,
          userId,
        },
      );
      return {
        preview: {
          branchId,
          imageSelectionsCount: selRes.selections.length,
          imageSelections: selRes.selections.map((s) => ({
            selectionId: s.selectionId,
            revisionId: s.revisionId,
            label: s.label,
            kind: s.kind,
            delivery: s.delivery,
          })),
          effectiveAttachmentIds: selRes.effectiveAttachmentIds,
          headMessageId: branch.head_message_id ?? null,
          report: assembled.report,
          messageCount: assembled.messages.length,
          messages: assembled.messages.map((m) => ({
            role: m.role,
            preview: m.parts.map((p) => (p.kind === "text" ? p.text.slice(0, 200) : `[${p.kind}]`)).join(" "),
          })),
          modelContextTokens: assembled.modelContextTokens,
          effectiveOutputReserve: assembled.effectiveOutputReserve,
          sourceTruncations: assembled.sourceTruncations,
          attachmentWarnings: assembled.attachmentWarnings,
        },
      };
    } catch (err) {
      return unprocessable(reply, String(err));
    }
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
