import { createHash } from "node:crypto";
import { z } from "zod";
import { writeUserDefaultEffort } from "../conversations/resolve-model-settings.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  BranchRequest,
  ContinueRequest,
  CreateChatRequest,
  DraftRequest,
  EffortPreferenceRequest,
  RegenerateRequest,
  SearchRequest,
  TurnRequest,
} from "@noesis/contracts";
import { newId } from "@noesis/sources/util";
import type { ServerContext } from "../context.js";
import { Repository } from "../db/repository.js";
import { redactSecrets } from "../storage/vault.js";
import { acceptTurn } from "../conversations/submit-turn.js";
import { submitRegenerateTurn } from "../conversations/regenerate.js";
import { submitContinueTurn } from "../conversations/continue.js";
import { validateAndOrderImport } from "../conversations/import-chat.js";
import { badRequest, conflict, notFound, unprocessable, validate } from "./http.js";
import { toMessageDTO } from "./message-dto.js";

function digest(obj: unknown): string {
  return createHash("sha256").update(JSON.stringify(obj)).digest("hex");
}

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

const ContextExclusionSchema = z.object({ excluded: z.boolean() });

export function registerConversationRoutes(
  app: FastifyInstance,
  ctx: Pick<ServerContext, "db" | "mcp" | "sources" | "blobs" | "enqueueRun" | "cancelRun">,
  repo: Repository,
  currentUser: (request: FastifyRequest) => string,
): void {
  app.post("/api/v1/chats", async (request, reply) => {
    const body = validate(CreateChatRequest, request.body ?? {}, reply);
    if (!body) return;
    const expiresAt = body.temporary && body.temporaryTtlMinutes
      ? new Date(Date.now() + body.temporaryTtlMinutes * 60_000).toISOString()
      : body.temporary
        ? new Date(Date.now() + Repository.TEMPORARY_DEFAULT_TTL_MS).toISOString()
        : null;
    const chat = repo.conversations.createChat(body.title ?? "New chat", body.projectId ?? null, {
      temporary: body.temporary,
      temporaryExpiresAt: expiresAt,
    });
    return reply.code(201).send({ chat });
  });

  app.get("/api/v1/chats", async (request) => {
    repo.conversations.purgeExpiredTemporaryChats(new Date().toISOString());
    const includeArchived = (request.query as { includeArchived?: string }).includeArchived === "1";
    return { chats: repo.conversations.listChats(includeArchived) };
  });

  app.get("/api/v1/chats/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const chat = repo.conversations.getChat(id);
    if (!chat) return notFound(reply, "Chat not found");
    const branches = repo.conversations.listBranches(id);
    const query = (request.query as { branchId?: string }).branchId;
    // Around-message read (audit older): a search hit deep in a long branch
    // must open on ITS neighborhood, not the latest page. The hit must be a
    // member of the requested branch's ancestry — forks get their own read.
    const aroundMessageId = (request.query as { aroundMessageId?: string }).aroundMessageId;
    // Shared branch metadata (§search-send): the REAL current head, recorded
    // provider selection and active run belong to the branch, not the
    // visible page. Both the latest-page read and the search-hit anchor
    // view resolve them identically, so continuing from an old hit uses the
    // authoritative head and model instead of the hit message.
    const resolveBranchMeta = (branchId: string) => {
      const branch = repo.conversations.getBranch(branchId);
      const headMessageId = branch?.head_message_id ?? null;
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
      ).get(id, branchId) as
        | { id: string; assistant_message_id: string | null; state: string; state_version: number }
        | undefined;
      // Active-run ownership is branch state, NOT visible-page membership
      // (§G): an anchored view of older history or a bounded latest page
      // must still surface the running turn so the client can subscribe,
      // show the indicator and keep Stop/Jump-to-latest actionable.
      const activeRun = liveRunRow?.assistant_message_id
        ? {
            runId: liveRunRow.id,
            messageId: liveRunRow.assistant_message_id,
            state: liveRunRow.state,
            stateVersion: liveRunRow.state_version,
          }
        : null;
      // The branch's MOST RECENT run (any state): the Context panel's
      // behavioral-policy card stays inspectable after a run finishes, so
      // reopening a chat rehydrates the last-run identity, not only the
      // live one.
      const lastRunRow = ctx.db.prepare(
        `SELECT id FROM runs
         WHERE chat_id = ? AND branch_id = ? AND parent_run_id IS NULL
         ORDER BY created_at DESC LIMIT 1`,
      ).get(id, branchId) as { id: string } | undefined;
      const lastRunId = lastRunRow?.id ?? null;
      // Provider selection recorded on the branch's assistant messages,
      // resolved from the branch's own rows — NOT the visible page: the
      // recorded model belongs to the branch even when the anchor view
      // shows an old neighborhood or a bounded latest page omitted it.
      let branchModelRefId: string | null = null;
      const settingsRows = ctx.db
        .prepare(
          `SELECT settings_json FROM messages
           WHERE branch_id = ? AND role = 'assistant' AND settings_json IS NOT NULL
           ORDER BY created_at DESC LIMIT 40`,
        )
        .all(branchId) as Array<{ settings_json: string }>;
      for (const msg of settingsRows) {
        try {
          const parsed = JSON.parse(msg.settings_json) as { model?: unknown; connectionId?: unknown };
          if (typeof parsed.model === "string" && typeof parsed.connectionId === "string") {
            const row = ctx.db
              .prepare(
                `SELECT m.id FROM models m
                 JOIN connections c ON c.id = m.connection_id
                 WHERE m.connection_id = ? AND m.model_id = ? AND c.enabled != 0`,
              )
              .get(parsed.connectionId, parsed.model) as { id: string } | undefined;
            if (row) {
              branchModelRefId = row.id;
              break;
            }
          }
        } catch {
          // ignore malformed settings_json
        }
      }
      return { headMessageId, activeRun, branchModelRefId, lastRunId };
    };

    // Older-page backfill (§G): return the bounded page ENDING at
    // `beforeMessageId` (exclusive), walking parents from there. The client
    // prepends these rows; `historyTruncated` keeps the contract that more
    // exist. Branch metadata (head/model/active run) still resolves from
    // branch state, independent of the fetched page.
    const beforeMessageId = (request.query as { beforeMessageId?: string }).beforeMessageId;
    if (beforeMessageId) {
      const beforeRow = repo.conversations.getMessage(beforeMessageId);
      const beforeBranch = beforeRow?.branch_id;
      if (!beforeRow || !beforeBranch || beforeBranch !== (query ?? chat.active_branch_id)) {
        return notFound(reply, "Backfill anchor is not on this branch");
      }
      const page = repo.conversations.ancestorPage(beforeBranch, 80, beforeRow.parent_message_id);
      const meta = resolveBranchMeta(beforeBranch);
      return {
        chat,
        branches,
        messages: page.messages.map((m) => toMessageDTO(m, ctx.db)),
        activeBranchId: beforeBranch,
        headMessageId: meta.headMessageId,
        activeRun: meta.activeRun,
        lastRunId: meta.lastRunId,
        branchModelRefId: meta.branchModelRefId,
        historyTruncated: page.truncated,
        oldestMessageId: page.messages[0]?.id ?? null,
      };
    }
    // §R10: forward-page cursor (the inverse of beforeMessageId). Returns
    // the bounded page STARTING just after afterMessageId, walking child
    // links toward the head with ancestry validation. The client appends
    // these rows; newestMessageId reports the last row for the next call.
    const afterMessageId = (request.query as { afterMessageId?: string }).afterMessageId;
    if (afterMessageId) {
      const afterRow = repo.conversations.getMessage(afterMessageId);
      const afterBranch = afterRow?.branch_id;
      if (!afterRow || !afterBranch || afterBranch !== (query ?? chat.active_branch_id)) {
        return notFound(reply, "Forward anchor is not on this branch");
      }
      const page = repo.conversations.descendantPage(afterBranch, 80, afterMessageId);
      const meta = resolveBranchMeta(afterBranch);
      return {
        chat,
        branches,
        messages: page.messages.map((m) => toMessageDTO(m, ctx.db)),
        activeBranchId: afterBranch,
        headMessageId: meta.headMessageId,
        activeRun: meta.activeRun,
        lastRunId: meta.lastRunId,
        branchModelRefId: meta.branchModelRefId,
        historyTruncated: page.truncated,
        newestMessageId: page.messages[page.messages.length - 1]?.id ?? null,
      };
    }
    if (aroundMessageId) {
      const hitBranch = repo.conversations.getMessage(aroundMessageId)?.branch_id;
      if (!hitBranch || hitBranch !== (query ?? chat.active_branch_id)) {
        return notFound(reply, "Search hit is not on this branch");
      }
      const page = repo.conversations.ancestorPage(hitBranch, 80, aroundMessageId);
      const meta = resolveBranchMeta(hitBranch);
      return {
        chat,
        branches,
        messages: page.messages.map((m) => toMessageDTO(m, ctx.db)),
        activeBranchId: hitBranch,
        headMessageId: meta.headMessageId,
        activeRun: meta.activeRun,
        lastRunId: meta.lastRunId,
        branchModelRefId: meta.branchModelRefId,
        historyTruncated: page.truncated,
        oldestMessageId: page.messages[0]?.id ?? null,
        anchorMessageId: aroundMessageId,
      };
    }
    const resolvedBranchId = query ?? chat.active_branch_id ?? branches[0]?.id;
    if (resolvedBranchId) {
      const branch = repo.conversations.getBranch(resolvedBranchId);
      if (branch && branch.chat_id === id) {
        // Interactive read uses a bounded latest page anchored to the
        // requested head (§G). Full fidelity stays on the export and model
        // assembly paths; `truncated` tells the client older history exists
        // and can be fetched by walking parents from the oldest returned row.
        const page = repo.conversations.ancestorPage(resolvedBranchId, 80);
        const path = page.messages;
        const meta = resolveBranchMeta(resolvedBranchId);
        return {
          chat,
          branches,
          messages: path.map((m) => toMessageDTO(m, ctx.db)),
          activeBranchId: resolvedBranchId,
          headMessageId: meta.headMessageId,
          activeRun: meta.activeRun,
          lastRunId: meta.lastRunId,
          branchModelRefId: meta.branchModelRefId,
          // Bounded-page contract: true means older ancestors exist beyond
          // this page and can be backfilled from the oldest returned row.
          historyTruncated: page.truncated,
          oldestMessageId: path[0]?.id ?? null,
        };
      }
      if (query) return notFound(reply, "Branch not found");
    }
    const messages = branches.flatMap((b) => repo.conversations.listMessages(b.id)).map((m) => toMessageDTO(m, ctx.db));
    return { chat, branches, messages, activeBranchId: resolvedBranchId ?? null };
  });

  app.delete("/api/v1/chats/:id/messages/:messageId", async (request, reply) => {
    const { id, messageId } = request.params as { id: string; messageId: string };
    const body = validate(z.object({ branchId: z.string().min(1) }), request.body ?? {}, reply);
    if (!body) return;
    const chat = repo.conversations.getChat(id);
    if (!chat) return notFound(reply, "Chat not found");
    const branch = repo.conversations.getBranch(body.branchId);
    if (!branch || branch.chat_id !== id) return notFound(reply, "Branch not found in this chat");
    // Deleting the head pair would orphan nothing but the context anchor;
    // allowed, with head fixup in the repo method.
    const result = repo.conversations.deleteMessagePair(ctx.db, body.branchId, messageId);
    if (result.conflict) return conflict(reply, "Cannot delete: branch has an active run or the target is not a user turn");
    if (result.deleted === 0) return notFound(reply, "Message not found on this branch");
    return { ok: true, deleted: result.deleted };
  });

  const ChatPatchSchema = z.object({
    title: z.string().min(1).max(200).optional(),
    archived: z.boolean().optional(),
    pinned: z.boolean().optional(),
    projectId: z.string().min(1).nullable().optional(),
  });
  app.patch("/api/v1/chats/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const chat = repo.conversations.getChat(id);
    if (!chat) return notFound(reply, "Chat not found");
    const body = validate(ChatPatchSchema, request.body, reply);
    if (!body) return;
    if (body.projectId != null) {
      // Referential integrity the column type alone does not enforce: a
      // projectId pointing nowhere would strand the chat outside every
      // project view.
      const project = ctx.db.prepare("SELECT id FROM projects WHERE id = ?").get(body.projectId);
      if (!project) return unprocessable(reply, "Unknown project");
    }
    repo.conversations.updateChat(id, body);
    return { chat: repo.conversations.getChat(id) };
  });

  app.delete("/api/v1/chats/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const chat = repo.conversations.getChat(id);
    if (!chat) return notFound(reply, "Chat not found");
    const runs = repo.runs.listRunsByChat(id);
    for (const run of runs) {
      if (["queued", "running", "pausing", "paused", "waiting_input"].includes(run.state)) {
        repo.runs.updateRunState(run.id, "cancelled", run.state_version, "chat deleted");
        // Signal the worker: an in-flight stream must observe cancellation,
        // not finish a chat that no longer exists.
        ctx.cancelRun(run.id);
      }
    }
    repo.conversations.deleteChat(id);
    return { ok: true };
  });

  app.get("/api/v1/chats/:id/export", async (request, reply) => {
    const { id } = request.params as { id: string };
    const chat = repo.conversations.getChat(id);
    if (!chat) return notFound(reply, "Chat not found");
    const branches = repo.conversations.listBranches(id);
    // Markdown transcript export (?format=md): readable archive of the
    // active branch. JSON remains the default (lossless re-import).
    if ((request.query as { format?: string; branchId?: string }).format === "md") {
      // Optional ?branchId= exports the VIEWED branch (not just the active
      // one); a nonexistent branch for this chat is a 404, not a crash.
      const requestedBranch = (request.query as { branchId?: string }).branchId;
      const activeBranchId = requestedBranch
        ? (branches.some((b) => b.id === requestedBranch) ? requestedBranch : null)
        : (chat.active_branch_id ?? branches[0]?.id);
      if (!activeBranchId) return notFound(reply, "No branch to export");
      const path = repo.conversations.ancestorPath(activeBranchId);
      const safeTitle = chat.title.replace(/[^\w\- ]+/g, "").trim() || "chat";
      const lines: string[] = [`# ${chat.title}`, ""];
      for (const m of path) {
        const label = m.role === "assistant" ? "Assistant" : m.role === "user" ? "You" : m.role;
        lines.push(`## ${label}`, "", m.content, "");
      }
      reply.header("content-type", "text/markdown; charset=utf-8");
      reply.header("content-disposition", `attachment; filename="noesis-chat-${safeTitle}.md"`);
      return lines.join("\n");
    }
    const messages = branches.flatMap((b) => repo.conversations.listMessages(b.id)).map((m) => toMessageDTO(m, ctx.db));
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

  app.post("/api/v1/chats/import", async (request, reply) => {
    const body = validate(ImportChatSchema, request.body, reply);
    if (!body) return;
    const validated = validateAndOrderImport(body);
    if (!validated.ok) return unprocessable(reply, validated.message);
    const { orderedBranches, orderedMessages } = validated;

    const tx = ctx.db.transaction(() => {
      const created = repo.conversations.createChat(body.chat.title, null, { temporary: false });
      const initialBranch = repo.conversations.listBranches(created.id)[0]!;
      if (body.chat.archived !== undefined || body.chat.pinned !== undefined) {
        repo.conversations.updateChat(created.id, {
          ...(body.chat.archived !== undefined ? { archived: body.chat.archived } : {}),
          ...(body.chat.pinned !== undefined ? { pinned: body.chat.pinned } : {}),
        });
      }
      const branchMap = new Map<string, string>();
      branchMap.set(orderedBranches[0]!.id, initialBranch.id);
      for (let i = 1; i < orderedBranches.length; i++) {
        const b = orderedBranches[i]!;
        const mappedParent = b.parentId != null ? branchMap.get(b.parentId)! : null;
        const newBr = repo.conversations.createBranch(created.id, mappedParent, null);
        branchMap.set(b.id, newBr.id);
      }
      const msgMap = new Map<string, string>();
      for (const m of orderedMessages) {
        const targetBranch = branchMap.get(m.branchId)!;
        const parentId = m.parentId != null ? msgMap.get(m.parentId)! : null;
        const inserted = repo.conversations.appendMessage({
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
        if (mappedHead) repo.conversations.setBranchHead(targetBranch, mappedHead);
      }
      return repo.conversations.getChat(created.id)!;
    });
    const chat = tx();
    return reply.code(201).send({ chat });
  });

  app.get("/api/v1/search", async (request, reply) => {
    const body = validate(SearchRequest, request.query, reply);
    if (!body) return;
    const query = body.q.trim();
    if (query === "") return badRequest(reply, "Search query is empty");
    const ftsQuery = `"${query.replace(/"/g, '""')}"`;
    // Optional filters (contract §search): project, chat, date range, model.
    // Each ANDs into both the FTS and title passes; a filtered title pass
    // only fires when no other discriminator (chatId) excludes it.
    const conds: string[] = ["c.temporary = 0"];
    const condArgs: unknown[] = [];
    if (body.projectId) { conds.push("c.project_id = ?"); condArgs.push(body.projectId); }
    if (body.chatId) { conds.push("m.chat_id = ?"); condArgs.push(body.chatId); }
    if (body.from) { conds.push("m.created_at >= ?"); condArgs.push(body.from); }
    if (body.to) { conds.push("m.created_at <= ?"); condArgs.push(body.to); }
    if (body.modelId) {
      conds.push(
        `EXISTS (SELECT 1 FROM messages sm JOIN runs r ON r.assistant_message_id = sm.id
         WHERE sm.id = m.id AND r.model_id = ?)`,
      );
      condArgs.push(body.modelId);
    }
    const whereClause = conds.join(" AND ");
    const rows = ctx.db.prepare(
      `SELECT m.id, m.chat_id, m.branch_id, m.role, m.content, m.created_at, c.title AS chat_title
       FROM message_fts f JOIN messages m ON m.id = f.message_id JOIN chats c ON c.id = m.chat_id
       WHERE message_fts MATCH ? AND ${whereClause} ORDER BY rank LIMIT ?`,
    ).all(ftsQuery, ...condArgs, body.limit) as Array<Record<string, unknown>>;
    // Message hits carry their own IDs so the client can request the
    // neighborhood around the exact hit (audit older) instead of just the
    // chat's latest page.
    // Title-only search (audit flow): a chat whose title matches but which
    // has no matching message must still be findable — the title is a
    // first-class local search target.
    const titleConds: string[] = ["temporary = 0", "title LIKE ? ESCAPE '\\'"];
    const titleArgs: unknown[] = [`%${query.replace(/[\\%_]/g, (m) => `\\${m}`)}%`];
    if (body.projectId) { titleConds.push("project_id = ?"); titleArgs.push(body.projectId); }
    if (body.chatId) { titleConds.push("id = ?"); titleArgs.push(body.chatId); }
    if (body.from) { titleConds.push("created_at >= ?"); titleArgs.push(body.from); }
    if (body.to) { titleConds.push("created_at <= ?"); titleArgs.push(body.to); }
    // modelId filters titles too: a title-only chat whose runs never used
    // that model is not a model-filtered hit.
    if (body.modelId) { titleConds.push("EXISTS (SELECT 1 FROM runs r WHERE r.chat_id = chats.id AND r.model_id = ?)"); titleArgs.push(body.modelId); }
    const titleRows = ctx.db
      .prepare(
        `SELECT id, title, created_at, updated_at FROM chats
         WHERE ${titleConds.join(" AND ")} LIMIT ?`,
      )
      .all(...titleArgs, body.limit) as Array<Record<string, unknown>>;
    const seenChats = new Set(rows.map((r) => r.chat_id as string));
    const results = rows.map(redactSecrets);
    for (const t of titleRows) {
      if (seenChats.has(t.id as string)) continue;
      seenChats.add(t.id as string);
      results.push({
        id: null,
        chat_id: t.id,
        branch_id: null,
        role: "chat_title",
        content: t.title,
        created_at: t.created_at,
        chat_title: t.title,
      });
    }
    // One limit across the combined result: rows and titleRows were each
    // LIMIT'd separately, so the merged list could return 2x the requested
    // number of results.
    return { results: results.slice(0, body.limit) };
  });

  app.post("/api/v1/chats/:id/branches", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(BranchRequest, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const chat = repo.conversations.getChat(id);
    if (!chat) return notFound(reply, "Chat not found");
    const source = repo.conversations.getMessage(body.fromMessageId);
    if (!source || source.chat_id !== id) return notFound(reply, "Source message not found");
    const sourceBranch = repo.conversations.getBranch(source.branch_id);
    if (!sourceBranch) return notFound(reply, "Source branch not found");

    // Idempotency lookup runs INSIDE the transaction: two concurrent
    // retries both passed a check outside it and the loser died on
    // UNIQUE(user_id, key) as HTTP 500 instead of replaying the winner's
    // 201. saveIdempotency in the same tx also makes the response atomic
    // with the branch creation.
    const digestBody = digest(body);
    const replayExisting = (): unknown => {
      const existing = repo.owner.findByIdempotency(userId, body.idempotencyKey);
      if (existing) {
        if (existing.request_digest === digestBody) return reply.code(201).send(JSON.parse(existing.response_json));
        return conflict(reply, "Idempotency key reused with a different payload");
      }
      return null;
    };

    if (body.mode === "fork") {
      const path = repo.conversations.ancestorPath(sourceBranch.id, body.fromMessageId);
      const forkTx = ctx.db.transaction((): { kind: "replay"; payload: unknown } | { kind: "conflict" } | { kind: "created"; payload: unknown } => {
        const existingInTx = repo.owner.findByIdempotency(userId, body.idempotencyKey);
        if (existingInTx) {
          if (existingInTx.request_digest === digestBody) return { kind: "replay", payload: JSON.parse(existingInTx.response_json) };
          // A tagged result, NOT a throw: the conflict is an expected
          // outcome that must reach the caller as the normal 409 envelope,
          // not escape as an unhandled 500. The transaction still rolls
          // back nothing — no writes have happened on this path.
          return { kind: "conflict" };
        }
        const newChat = repo.conversations.createChat(body.title ?? `${chat.title} (fork)`, null);
        const newBranch = repo.conversations.listBranches(newChat.id)[0]!;
        const idMap = new Map<string, string>();
        for (const msg of path) {
          const copy = repo.conversations.appendMessage({
            chatId: newChat.id,
            branchId: newBranch.id,
            parentMessageId: msg.parent_message_id ? idMap.get(msg.parent_message_id) ?? null : null,
            role: msg.role,
            content: msg.content,
            status: msg.status,
            contextExcluded: msg.context_excluded === 1,
            settings: msg.settings_json
              ? { ...(JSON.parse(msg.settings_json) as Record<string, unknown>), forkedFrom: msg.id, forkedFromChat: id }
              : { forkedFrom: msg.id, forkedFromChat: id },
          });
          idMap.set(msg.id, copy.id);
        }
        const newHead = idMap.get(body.fromMessageId) ?? null;
        if (newHead) repo.conversations.setBranchHead(newBranch.id, newHead);
        repo.conversations.updateChat(newChat.id, { activeBranchId: newBranch.id });
        const response = { chatId: newChat.id, branchId: newBranch.id, headMessageId: newHead, forked: true };
        repo.owner.saveIdempotency(userId, body.idempotencyKey, digestBody, response);
        return { kind: "created", payload: response };
      });
      const outcome = forkTx();
      if (outcome.kind === "conflict") return conflict(reply, "Idempotency key reused with a different payload");
      if (outcome.kind === "replay") return reply.code(201).send(outcome.payload);
      return reply.code(201).send(outcome.payload);
    }

    const branchTx = ctx.db.transaction(() => {
      const replayed = replayExisting();
      if (replayed !== null) return { replayed };
      const branch = repo.conversations.createBranch(id, sourceBranch.id, body.fromMessageId);
      repo.conversations.updateChat(id, { activeBranchId: branch.id });
      const response = { chatId: id, branchId: branch.id, headMessageId: body.fromMessageId, forked: false };
      repo.owner.saveIdempotency(userId, body.idempotencyKey, digestBody, response);
      return { response };
    });
    const outcome = branchTx();
    if (outcome.replayed !== undefined) return outcome.replayed;
    return reply.code(201).send(outcome.response);
  });

  app.post("/api/v1/chats/:id/regenerate", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(RegenerateRequest, request.body, reply);
    if (!body) return;
    const outcome = submitRegenerateTurn(ctx, repo, id, currentUser(request), body);
    if (!outcome.ok) {
      if (outcome.outcome === "not_found") return notFound(reply, outcome.message);
      if (outcome.outcome === "conflict") return conflict(reply, outcome.message);
      return unprocessable(reply, outcome.message, outcome.details);
    }
    return reply.code(outcome.status).send(outcome.response);
  });

  app.post("/api/v1/chats/:id/continue", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(ContinueRequest, request.body, reply);
    if (!body) return;
    const outcome = submitContinueTurn(ctx, repo, id, currentUser(request), body);
    if (!outcome.ok) {
      if (outcome.outcome === "not_found") return notFound(reply, outcome.message);
      if (outcome.outcome === "conflict") return conflict(reply, outcome.message, outcome.details);
      return unprocessable(reply, outcome.message, outcome.details);
    }
    return reply.code(outcome.status).send(outcome.response);
  });

  app.post("/api/v1/chats/:id/turns", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(TurnRequest, request.body, reply);
    if (!body) return;
    const result = await acceptTurn(repo, ctx, id, body, currentUser(request));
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
    const freshChat = repo.conversations.getChat(id);
    if (freshChat && freshChat.active_branch_id !== appended.branchId) {
      repo.conversations.updateChat(id, { activeBranchId: appended.branchId });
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
    // Per-turn effort belongs on the turn body, not in a persistent store.
    if (body.scope === "turn") {
      return unprocessable(reply, "Per-turn effort belongs on the turn request; only chat, model and user preferences persist");
    }
    const userId = currentUser(request);
    // One canonical logical key per scope: user + chat (chat scope) or user +
    // exact connection AND model (model scope). NULL key fields never match
    // the UNIQUE index, so the upsert must be scoped explicitly; a clear
    // (null effort) removes every row for that exact logical key so an older
    // value cannot be revived by the read filter.
    const txn = ctx.db.transaction(() => {
      const now = new Date().toISOString();
      if (body.scope === "chat") {
        if (!body.chatId) return false;
        ctx.db
          .prepare("DELETE FROM effort_preferences WHERE user_id = ? AND scope = 'chat' AND chat_id = ?")
          .run(userId, body.chatId);
        if (body.effort != null) {
          ctx.db
            .prepare(
              "INSERT INTO effort_preferences (id, user_id, scope, chat_id, connection_id, model_id, effort, updated_at) VALUES (?, ?, 'chat', ?, NULL, NULL, ?, ?)",
            )
            .run(newId("pref"), userId, body.chatId, body.effort, now);
        }
        return true;
      }
      if (body.scope === "model") {
        if (!body.connectionId || !body.modelId) return false;
        ctx.db
          .prepare("DELETE FROM effort_preferences WHERE user_id = ? AND scope = 'model' AND connection_id = ? AND model_id = ?")
          .run(userId, body.connectionId, body.modelId);
        if (body.effort != null) {
          ctx.db
            .prepare(
              "INSERT INTO effort_preferences (id, user_id, scope, chat_id, connection_id, model_id, effort, updated_at) VALUES (?, ?, 'model', NULL, ?, ?, ?, ?)",
            )
            .run(newId("pref"), userId, body.connectionId, body.modelId, body.effort, now);
        }
        return true;
      }
      // user scope: the ONE shared writer keeps the canonical preference and
      // the legacy settings.default_effort mirror coherent — a clear here
      // also clears the mirror, so Settings and resolution agree.
      writeUserDefaultEffort(ctx.db, userId, body.effort, now);
      return true;
    });
    if (!txn()) return unprocessable(reply, "chat scope requires chatId; model scope requires both connectionId and modelId");
    return { ok: true };
  });

  app.patch("/api/v1/messages/:id/context-exclusion", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(ContextExclusionSchema, request.body, reply);
    if (!body) return;
    const row = ctx.db.prepare("SELECT id, branch_id FROM messages WHERE id = ?").get(id) as { id: string; branch_id: string } | undefined;
    if (!row) return notFound(reply, "Message not found");
    const branch = ctx.db.prepare("SELECT chat_id FROM branches WHERE id = ?").get(row.branch_id) as { chat_id: string } | undefined;
    if (!branch || !repo.conversations.getChat(branch.chat_id)) return notFound(reply, "Message not found");
    ctx.db.prepare("UPDATE messages SET context_excluded = ? WHERE id = ?").run(body.excluded ? 1 : 0, id);
    return { ok: true, messageId: id, excluded: body.excluded };
  });

  app.get("/api/v1/drafts", async (request) => {
    const userId = currentUser(request);
    const rows = ctx.db
      .prepare("SELECT d.branch_id, d.text, d.attachment_ids_json, d.mcp_selection_json, d.updated_at FROM drafts d WHERE d.user_id = ?")
      .all(userId) as Array<Record<string, unknown>>;
    return {
      drafts: rows.map((r) => {
        const safe = redactSecrets({ ...r }) as Record<string, unknown>;
        // Preserve "missing attachment map entry" (check 12): a row whose
        // stored list is NULL stays undefined so the client's unloaded state
        // is distinguishable from a deliberately empty list.
        return {
          ...safe,
          ...(r["attachment_ids_json"] != null ? { attachmentIds: JSON.parse(r["attachment_ids_json"] as string) } : {}),
          ...(r["mcp_selection_json"] != null ? { mcpSelection: JSON.parse(r["mcp_selection_json"] as string) } : {}),
        };
      }),
    };
  });

  app.put("/api/v1/drafts", async (request, reply) => {
    const body = validate(DraftRequest, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    // Check 12: a text-only save from a client that has NOT loaded the
    // attachment map (field absent) must not wipe stored IDs. Omitted field
    // preserves the existing list; an explicit array (including empty, a
    // deliberate removal) replaces it.
    const existingRow = ctx.db
      .prepare("SELECT attachment_ids_json, mcp_selection_json FROM drafts WHERE user_id = ? AND branch_id = ?")
      .get(userId, body.branchId) as { attachment_ids_json: string | null; mcp_selection_json: string | null } | undefined;
    // A delayed save must never recreate a draft for a deleted or expired
    // scope: validate the branch's chat is still live in the same transaction
    // that writes the row.
    const branch = ctx.db
      .prepare("SELECT b.id, c.temporary, c.temporary_expires_at FROM branches b JOIN chats c ON c.id = b.chat_id WHERE b.id = ?")
      .get(body.branchId) as { id: string; temporary: number; temporary_expires_at: string | null } | undefined;
    if (!branch) return notFound(reply, "Branch not found");
    if (branch.temporary && (!branch.temporary_expires_at || branch.temporary_expires_at <= new Date().toISOString())) {
      return notFound(reply, "Branch belongs to an expired temporary chat");
    }
    const now = new Date().toISOString();
    const write = ctx.db.transaction(() => {
      // Re-check inside the transaction: a purge may race the write.
      const live = ctx.db.prepare("SELECT 1 FROM branches WHERE id = ?").get(body.branchId);
      if (!live) throw new Error("branch_deleted");
      // Omitted attachmentIds = the client never resolved the map (held GET,
      // another tab writing, offline hydration): keep the stored list.
      // Explicit array (even empty = deliberate remove-all) replaces it.
      const keepIds =
        body.attachmentIds === undefined
          ? existingRow?.attachment_ids_json ?? null
          : JSON.stringify(body.attachmentIds);
      // §10: selection metadata persists with the draft; omitted = keep,
      // null = explicit clear, object = replace.
      const keepSelection =
        body.mcpSelection === undefined
          ? existingRow?.mcp_selection_json ?? null
          : body.mcpSelection === null
            ? null
            : JSON.stringify(body.mcpSelection);
      ctx.db
        .prepare(
          "INSERT INTO drafts (id, user_id, branch_id, text, attachment_ids_json, mcp_selection_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, branch_id) DO UPDATE SET text = excluded.text, attachment_ids_json = excluded.attachment_ids_json, mcp_selection_json = excluded.mcp_selection_json, updated_at = excluded.updated_at",
        )
        .run(newId("draft"), userId, body.branchId, body.text, keepIds, keepSelection, now);
    });
    try {
      write();
    } catch {
      return notFound(reply, "Branch was deleted before the draft could be saved");
    }
    return { ok: true };
  });
}
