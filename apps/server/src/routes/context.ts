import type { FastifyInstance, FastifyRequest } from "fastify";
import { ContextPreviewRequest, CompactionApplyRequest } from "@noesis/contracts";
import type { ServerContext } from "../context.js";
import type { Repository } from "../db/repository.js";
import { assembleTurnContext } from "../context/assemble-turn.js";
import { resolveBehavioralPolicy } from "../behavioral/resolve.js";
import { computeCost, parsePricing } from "../runs/pricing.js";
import { resolveTurnImageSelections } from "../conversations/submit-turn.js";
import { conflict, notFound, unprocessable, validate } from "./http.js";
import { applyCompactionSummary } from "../context/compaction.js";

/** Working window for the compact preview: small enough that a long history
 * shows real omission candidates, large enough to keep the essential frame
 * (output reserve + overhead + current request) satisfiable. */
const COMPACT_PREVIEW_WINDOW_TOKENS = 6_000;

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
      // §behavioral: ONE resolution shared by the assembled preview text and
      // the preview's accepted-policy metadata (review P2).
      const behavioral = resolveBehavioralPolicy(
        ctx.db, userId,
        body.behavioralProfile != null ? { profileId: body.behavioralProfile } : null,
      );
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
          // §behavioral: resolved ONCE below and shared with the preview
          // metadata (review P2: one resolution, not two) — the preview
          // describes ONE resolved policy.
          behavioralPolicyText: behavioral.text,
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
          // §behavioral: which profile governs and what it composes, so the
          // user can verify the effective policy without guessing. Same
          // resolution object as the preview text above (review P2).
          behavioralPolicy: behavioral.accepted,
          messageCount: assembled.messages.length,
          messages: assembled.messages.map((m) => ({
            role: m.role,
            preview: m.parts.map((p) => (p.kind === "text" ? p.text.slice(0, 200) : `[${p.kind}]`)).join(" "),
          })),
          modelContextTokens: assembled.modelContextTokens,
          effectiveOutputReserve: assembled.effectiveOutputReserve,
          sourceTruncations: assembled.sourceTruncations,
          attachmentWarnings: assembled.attachmentWarnings,
          // Pre-flight cost estimate (cost workstream §5): token estimate ×
          // stored pricing for the destination model, input + output reserve.
          // null when no pricing is configured — the UI shows "unknown".
          estimatedCost: (() => {
            if (!connectionId || !modelId) return null;
            const modelRow = ctx.db
              .prepare("SELECT pricing_json FROM models WHERE connection_id = ? AND model_id = ?")
              .get(connectionId, modelId) as { pricing_json: string | null } | undefined;
            const computed = computeCost(parsePricing(modelRow?.pricing_json), {
              inputTokens: assembled.report.tokenEstimate,
              outputTokens: assembled.effectiveOutputReserve,
            });
            return computed ? { amount: computed.amount, currency: computed.currency, priceVersion: computed.priceVersion } : null;
          })(),
        },
      };
    } catch (err) {
      return unprocessable(reply, String(err));
    }
  });

  // Compaction preview: does the branch head turn omit history, and which
  // messages would a summary need to cover?
  app.post("/api/v1/chats/:id/compact", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as { contextTokens?: number; maxSummaryChars?: number; branchId?: string } | null;
    const chat = repo.conversations.getChat(id);
    if (!chat) return notFound(reply, "Chat not found");
    // P1-3: an explicit branchId targets THAT branch — the active-branch
    // default compacts the wrong side when the caller previews a non-active
    // branch. The branch must belong to this chat.
    const branchId = body?.branchId
      ? (repo.conversations.getBranch(body.branchId)?.chat_id === id ? body.branchId : null)
      : (chat.active_branch_id ?? repo.conversations.listBranches(id)[0]?.id);
    if (!branchId) return notFound(reply, body?.branchId ? "Branch not found in this chat" : "No branch");
    const branch = repo.conversations.getBranch(branchId);
    if (!branch || branch.chat_id !== id) return notFound(reply, "Branch not found");
    try {
      const assembled = assembleTurnContext(
        { db: ctx.db, sources: ctx.sources, blobs: ctx.blobs },
        {
          chatId: id,
          branchId,
          includeHeadMessageId: branch.head_message_id ?? null,
          text: "",
          userId: currentUser(request),
          assumeBudgetWindow: true,
          // "What if" window: lets the caller preview compaction against a
          // smaller window than the destination model reports. Default: the
          // compacted-request budget — the model window minus the current
          // history, plus room for the (bounded) summary that replaces it.
          contextTokensOverride:
            typeof body?.contextTokens === "number" && body.contextTokens > 0
              ? Math.floor(body.contextTokens)
              // Compact preview default: a deliberately small working window
              // so the preview shows which oldest messages a summary would
              // replace; compaction is only ever worth it well before the
              // hard model window.
              : COMPACT_PREVIEW_WINDOW_TOKENS,
        },
      );
      // Candidates: the history prefix a NEW summary should cover — the
      // messages the context budget omitted (oldest first), minus anything
      // an applied summary already stands in for.
      const existingThrough = assembled.compactionSummary?.throughMessageId ?? null;
      const omittedIds = assembled.report.omitted
        .filter((o) => o.reason === "omitted: context budget")
        .map((o) => o.messageId);
      const candidates =
        existingThrough && omittedIds.includes(existingThrough)
          ? omittedIds.slice(omittedIds.indexOf(existingThrough) + 1)
          : omittedIds;
      return {
        compactionNeeded: candidates.length > 0,
        candidateMessageIds: candidates,
        // Size of what compaction would replace: kept wire estimate plus
        // the omitted prefix the candidates cover.
        estimatedTokens:
          assembled.report.tokenEstimate +
          repo.conversations
            .listMessages(branchId)
            .filter((m) => candidates.includes(m.id))
            .reduce((sum, m) => sum + Math.ceil(m.content.length / 4), 0),
      };
    } catch (err) {
      return unprocessable(reply, String(err));
    }
  });

  // Compaction apply: persist an explicit summary covering a history prefix.
  app.post("/api/v1/chats/:id/compact/apply", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(CompactionApplyRequest, request.body, reply);
    if (!body) return;
    const chat = repo.conversations.getChat(id);
    if (!chat) return notFound(reply, "Chat not found");
    const branchId = body.branchId
      ? (repo.conversations.getBranch(body.branchId)?.chat_id === id ? body.branchId : null)
      : (chat.active_branch_id ?? repo.conversations.listBranches(id)[0]?.id);
    if (!branchId) return notFound(reply, body.branchId ? "Branch not found in this chat" : "No branch");
    const coversThrough = body.coversThroughMessageId;
    if (!coversThrough) return unprocessable(reply, "coversThroughMessageId is required");
    const message = ctx.db
      .prepare("SELECT id FROM messages WHERE id = ? AND branch_id = ?")
      .get(coversThrough, branchId) as { id: string } | undefined;
    if (!message) return notFound(reply, "Covers-through message not found on this branch");
    // A summary covering the ENTIRE branch head is never applicable:
    // findApplicableSummary refuses to substitute a summary for messages
    // still on the wire, so accepting it here would silently store a
    // dead row while the caller believes the history was compacted.
    const branchHead = repo.conversations.getBranch(branchId)?.head_message_id;
    if (branchHead === coversThrough) {
      return unprocessable(reply, "Summary cannot cover the branch head; keep at least one raw message on the wire");
    }
    const row = applyCompactionSummary(ctx.db, {
      chatId: id,
      branchId,
      summaryText: body.summaryText,
      coversThroughMessageId: coversThrough,
    });
    return { applied: true, id: row.id };
  });
}
