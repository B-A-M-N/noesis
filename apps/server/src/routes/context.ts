import type { FastifyInstance, FastifyRequest } from "fastify";
import { ContextPreviewRequest } from "@noesis/contracts";
import type { ServerContext } from "../context.js";
import type { Repository } from "../db/repository.js";
import { assembleTurnContext } from "../context/assemble-turn.js";
import { resolveTurnImageSelections } from "../conversations/submit-turn.js";
import { conflict, notFound, unprocessable, validate } from "./http.js";

export function registerContextRoutes(
  app: FastifyInstance,
  ctx: Pick<ServerContext, "db" | "sources" | "blobs">,
  repo: Repository,
  currentUser: (request: FastifyRequest) => string,
): void {
  app.get("/api/v1/chats/:id/context", async (request, reply) => {
    const { id } = request.params as { id: string };
    const chat = repo.conversations.getChat(id);
    if (!chat) return notFound(reply, "Chat not found");
    const qBranchId = (request.query as { branchId?: string }).branchId;
    const branchId = qBranchId ?? chat.active_branch_id ?? repo.conversations.listBranches(id)[0]?.id;
    if (!branchId) return notFound(reply, "No branch");
    const branch = repo.conversations.getBranch(branchId);
    if (!branch || branch.chat_id !== id) return notFound(reply, "Branch not found");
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

  app.post("/api/v1/chats/:id/context/preview", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(ContextPreviewRequest, request.body, reply);
    if (!body) return;
    const chat = repo.conversations.getChat(id);
    if (!chat) return notFound(reply, "Chat not found");
    const branchId = body.branchId ?? chat.active_branch_id ?? repo.conversations.listBranches(id)[0]?.id;
    if (!branchId) return notFound(reply, "No branch");
    const branch = repo.conversations.getBranch(branchId);
    if (!branch || branch.chat_id !== id) return notFound(reply, "Branch not found");
    if (body.expectedHeadMessageId !== undefined && body.expectedHeadMessageId !== branch.head_message_id) {
      return conflict(reply, "Branch head changed; reload before previewing", {
        expectedHead: body.expectedHeadMessageId,
        actualHead: branch.head_message_id,
      });
    }
    const userId = currentUser(request);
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
      const row = ctx.db.prepare("SELECT connection_id, model_id FROM models WHERE id = ?").get(body.modelRefId) as
        | { connection_id: string; model_id: string }
        | undefined;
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
          // D2: the preview names the mode it describes so the user can see
          // the scope the dispatch will actually use.
          workScope: body.workScope ?? "chat",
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
}
