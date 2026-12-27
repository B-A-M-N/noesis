import { createHash } from "node:crypto";
import type { CompareRequest, ConnectionKind } from "@noesis/contracts";
import type { z } from "zod";
import { defaultBudgetFor } from "@noesis/runtime";
import { Repository } from "../db/repository.js";
import type { ServerContext } from "../context.js";
import { resolveFrozenSources } from "./submit-turn.js";
import { lookupEffortPreference, resolveModelEffort } from "./resolve-model-settings.js";
import { resolveBehavioralPolicy } from "../behavioral/resolve.js";
import { buildAcceptedInput } from "../runs/accepted-input.js";
import { applicableInstructionParts, selectApplicablePins, type FrozenAttachmentRef, type FrozenSourceRef } from "../context/assemble-turn.js";
import { resolveTurnTools } from "../runs/tools.js";

function digest(obj: unknown): string {
  return createHash("sha256").update(JSON.stringify(obj)).digest("hex");
}

export type CompareOutcome =
  | { ok: true; status: 200; response: Record<string, unknown>; runIds: string[] }
  | { ok: false; outcome: "not_found" | "conflict" | "unprocessable"; message: string; details?: Record<string, unknown> };

type CompareBody = z.infer<typeof CompareRequest>;

export function submitCompareTurn(
  ctx: Pick<ServerContext, "db" | "sources" | "mcp" | "enqueueRun">,
  userId: string,
  body: CompareBody,
): CompareOutcome {
  const repo = new Repository(ctx.db);

  const existing = repo.owner.findByIdempotency(userId, body.idempotencyKey);
  if (existing) {
    if (existing.request_digest === digest(body)) {
      return { ok: true, status: 200, response: JSON.parse(existing.response_json) as Record<string, unknown>, runIds: [] };
    }
    return { ok: false, outcome: "conflict", message: "Idempotency key reused with a different payload" };
  }

  const connA = repo.catalog.getConnection(body.connectionAId) as Record<string, unknown> | null;
  const connB = repo.catalog.getConnection(body.connectionBId) as Record<string, unknown> | null;
  if (!connA) return { ok: false, outcome: "not_found", message: "Connection A not found" };
  if (!connB) return { ok: false, outcome: "not_found", message: "Connection B not found" };
  if (connA["enabled"] === 0) return { ok: false, outcome: "unprocessable", message: "Connection A is disabled" };
  if (connB["enabled"] === 0) return { ok: false, outcome: "unprocessable", message: "Connection B is disabled" };

  if (!body.branchId) return { ok: false, outcome: "not_found", message: "Branch not found" };
  const branch = repo.conversations.getBranch(body.branchId);
  if (!branch) return { ok: false, outcome: "not_found", message: "Branch not found" };
  const chat = repo.conversations.getChat(branch.chat_id);
  if (!chat) return { ok: false, outcome: "not_found", message: "Chat not found" };

  const branchPath = repo.conversations.ancestorPath(branch.id);
  const parentMessageId = body.parentMessageId !== undefined ? body.parentMessageId : branch.head_message_id;
  if (parentMessageId != null) {
    if (!branchPath.some((m) => m.id === parentMessageId)) {
      return { ok: false, outcome: "unprocessable", message: "Parent message is not on the selected branch path" };
    }
  }

  // If comparing an existing user message, inherit its frozen evidence/attachments/selections
  // when the caller did not supply an explicit sourceScopeIds override.
  let effectiveSourceScopeIds = body.sourceScopeIds;
  let inheritedSourceRefs: FrozenSourceRef[] | null = null;
  let inheritedAttachmentIds: string[] = [];
  let inheritedAttachmentRefs: FrozenAttachmentRef[] = [];
  let inheritedImageSelections: unknown[] | undefined;

  if (body.sourceMessageId) {
    const srcMsg = branchPath.find((m) => m.id === body.sourceMessageId);
    if (!srcMsg || srcMsg.chat_id !== branch.chat_id) {
      return { ok: false, outcome: "unprocessable", message: "Source message is not on the selected branch path" };
    }
    const priorRun = ctx.db
      .prepare(
        "SELECT frozen_input_json FROM runs WHERE chat_id = ? AND parent_message_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(branch.chat_id, srcMsg.id) as { frozen_input_json: string | null } | undefined;
    if (priorRun?.frozen_input_json) {
      try {
        const priorFrozen = JSON.parse(priorRun.frozen_input_json) as {
          sourceRefs?: FrozenSourceRef[];
          frozenSourceRefs?: FrozenSourceRef[];
          sourceScopeIds?: string[];
          attachmentIds?: string[];
          attachmentRefs?: FrozenAttachmentRef[];
          imageSelections?: unknown[];
        };
        const priorRefs = priorFrozen.sourceRefs ?? priorFrozen.frozenSourceRefs;
        if (effectiveSourceScopeIds.length === 0) {
          if (Array.isArray(priorRefs) && priorRefs.length > 0) {
            effectiveSourceScopeIds = priorRefs.map((r) => r.sourceId);
            inheritedSourceRefs = priorRefs;
          } else if (Array.isArray(priorFrozen.sourceScopeIds) && priorFrozen.sourceScopeIds.length > 0) {
            effectiveSourceScopeIds = priorFrozen.sourceScopeIds;
          }
        }
        if (Array.isArray(priorFrozen.attachmentIds)) {
          inheritedAttachmentIds = priorFrozen.attachmentIds;
        }
        if (Array.isArray(priorFrozen.attachmentRefs)) {
          inheritedAttachmentRefs = priorFrozen.attachmentRefs;
        }
        if (Array.isArray(priorFrozen.imageSelections) && priorFrozen.imageSelections.length > 0) {
          inheritedImageSelections = priorFrozen.imageSelections;
        }
      } catch {
        // Ignore malformed legacy JSON; proceed with explicit request inputs.
      }
    }
  }

  // Validate, deduplicate, and freeze immutable source versions once across both sides.
  const sourceRes = resolveFrozenSources(ctx, {
    chatId: branch.chat_id,
    projectId: chat.project_id,
    sourceScopeIds: effectiveSourceScopeIds,
  });
  if (!sourceRes.ok) {
    return { ok: false, outcome: sourceRes.outcome, message: sourceRes.message, details: sourceRes.details };
  }

  // If we inherited exact frozen versions from the originating user message, preserve them
  // whenever those snapshots are still present and belong to the authorized sources.
  let frozenSourceRefs = sourceRes.refs;
  if (inheritedSourceRefs && inheritedSourceRefs.length > 0) {
    const inheritedBySource = new Map(inheritedSourceRefs.map((r) => [r.sourceId, r.versionId]));
    frozenSourceRefs = sourceRes.refs.map((ref) => {
      const priorVer = inheritedBySource.get(ref.sourceId);
      if (priorVer && ctx.sources.getSnapshot(priorVer)) {
        return { sourceId: ref.sourceId, versionId: priorVer };
      }
      return ref;
    });
  }
  const frozenSourceIds = frozenSourceRefs.map((s) => s.sourceId);
  const frozenSourceVersionIds = frozenSourceRefs.map((s) => s.versionId);

  const budget = defaultBudgetFor("chat");
  const sideSpecs = [
    { connectionId: body.connectionAId, modelId: body.modelAId, connection: connA },
    { connectionId: body.connectionBId, modelId: body.modelBId, connection: connB },
  ] as const;

  type EffortOk = Extract<ReturnType<typeof resolveModelEffort>, { ok: true }>;
  const resolvedSides: Array<{
    connectionId: string;
    connectionConfigRevision: number | null;
    modelId: string;
    effortSelection: EffortOk["selection"];
    resolution: EffortOk["resolution"];
  }> = [];

  for (const side of sideSpecs) {
    // Model identity normalization happens ONCE per side, against THAT side's
    // own connection: an opaque catalog reference resolves to (connection_id,
    // model_id) and the raw id must belong to the selected connection. A raw
    // model id is used as-is. Ambiguous or cross-connection input is rejected
    // before either side dispatches; a global catalog lookup that could
    // silently cross connections is never performed.
    let rawModelId: string;
    let effortInherited = false;
    const refRow = ctx.db
      .prepare("SELECT connection_id, model_id FROM models WHERE id = ?")
      .get(side.modelId) as { connection_id: string; model_id: string } | undefined;
    if (refRow) {
      // Opaque catalog reference: must belong to the side's connection.
      if (refRow.connection_id !== side.connectionId) {
        return {
          ok: false,
          outcome: "unprocessable",
          message: "Selected model does not belong to its compare connection; pick the model again",
          details: { modelId: side.modelId, connectionId: side.connectionId },
        };
      }
      rawModelId = refRow.model_id;
    } else {
      // Raw model id: must exist on THIS side's connection.
      const onConnection = ctx.db
        .prepare("SELECT id FROM models WHERE connection_id = ? AND model_id = ?")
        .get(side.connectionId, side.modelId) as { id: string } | undefined;
      if (!onConnection) {
        return {
          ok: false,
          outcome: "unprocessable",
          message: `Model "${side.modelId}" is not in the selected connection's catalog`,
          details: { modelId: side.modelId, connectionId: side.connectionId },
        };
      }
      rawModelId = side.modelId;
    }
    // Compare honors the same preference chain as ordinary turns: an explicit
    // per-request effort wins, otherwise the chat-scoped, model-scoped (per
    // side — equal model names on different connections stay isolated) and
    // owner-default preferences apply before Auto/provider behavior. The
    // model scope keys on the RAW model id within the side's connection.
    const preference = body.effort == null ? lookupEffortPreference(ctx.db, { userId, chatId: branch.chat_id, connectionId: side.connectionId, modelId: rawModelId }) : null;
    if (preference != null) effortInherited = true;
    const res = resolveModelEffort({
      db: ctx.db,
      connectionId: side.connectionId,
      modelId: rawModelId,
      connectionKind: (side.connection["kind"] as ConnectionKind | undefined) ?? "chat_completions",
      requestedEffort: body.effort ?? preference ?? undefined,
      inherited: effortInherited,
      detail: body.detail ?? "adaptive",
      workScope: "chat",
      responseAllowance: null,
      evidenceInScope: frozenSourceIds.length > 0,
    });
    if (!res.ok) {
      return { ok: false, outcome: "unprocessable", message: res.message, details: { code: res.code, modelId: rawModelId } };
    }
    resolvedSides.push({
      connectionId: side.connectionId,
      connectionConfigRevision: repo.catalog.getConnectionRevision(side.connectionId),
      modelId: rawModelId,
      effortSelection: res.selection,
      resolution: res.resolution,
    });
  }

  // Same connection is fine as long as the two sides resolve to different
  // models; comparing a model with itself is meaningless.
  const sideA = resolvedSides[0]!;
  const sideB = resolvedSides[1]!;
  if (sideA.connectionId === sideB.connectionId && sideA.modelId === sideB.modelId) {
    return { ok: false, outcome: "unprocessable", message: "Compare requires two distinct models" };
  }

  // §behavioral (review P2 acceptance audit): resolve the comparison policy
  // ONCE, before the per-side loop — both sides must run under the SAME
  // frozen snapshot by construction, not by coincidence of two identical
  // resolutions inside the loop.
  const compareBehavioralPolicy = resolveBehavioralPolicy(
    ctx.db,
    userId,
    body.behavioralProfile != null ? { profileId: body.behavioralProfile } : null,
  ).accepted;

  const tx = ctx.db.transaction(() => {
    const runs: Array<{ runId: string; messageId: string; branchId: string; connectionId: string; modelId: string }> = [];
    for (const side of resolvedSides) {
      // Isolated sibling branch sharing the same parent snapshot.
      const sibling = repo.conversations.createBranch(branch.chat_id, branch.id, parentMessageId);
      const userMessage = repo.conversations.appendMessage({
        chatId: branch.chat_id,
        branchId: sibling.id,
        parentMessageId,
        role: "user",
        content: body.text,
        status: "complete",
        settings: { effort: body.effort ?? null, detail: body.detail ?? null, workScope: "chat", compare: true },
      });
      const run = repo.runs.createRun({
        chatId: branch.chat_id,
        branchId: sibling.id,
        parentMessageId: userMessage.id,
        workScope: "chat",
        connectionId: side.connectionId,
        modelId: side.modelId,
        budget,
        frozenInput: buildAcceptedInput({ operation: "turn", payload: {
          text: body.text,
          attachmentIds: inheritedAttachmentIds,
          attachmentRefs: inheritedAttachmentRefs,
          sourceScopeIds: frozenSourceIds,
          sourceRefs: frozenSourceRefs,
          sourceVersionIds: frozenSourceVersionIds,
          ...(inheritedImageSelections ? { imageSelections: inheritedImageSelections } : {}),
          // Same per-request authorization as ordinary turns (audit flow):
          // a comparison side must not dispatch to a reconfigured endpoint.
          connectionConfigRevision: side.connectionConfigRevision,
          // Origin branch constraints carry into BOTH sibling branches
          // (audit flow): the unaffected side keeps the parent branch pin.
          frozenInstructions: [
            ...applicableInstructionParts(ctx.db, userId, branch.chat_id, chat.project_id ?? null, Boolean(chat.temporary))
              .map((text) => ({ id: null as string | null, kind: "instruction" as const, text })),
            ...selectApplicablePins(ctx.db, { projectId: chat.project_id ?? null, chatId: branch.chat_id, branchId: branch.id })
              .map((p) => ({ id: p.id as string | null, kind: "pin" as const, text: p.text })),
          ],
          effortSelection: side.effortSelection,
          detail: side.resolution.effectiveDetail,
          workScope: "chat",
          // §behavioral: both comparison sides run under the SAME resolved
          // policy — a comparison must not differ by methodology (resolved
          // once above, outside the per-side loop).
          behavioralPolicy: compareBehavioralPolicy,
          // Accepted tool ceiling (§review round 3 item 2): comparison
          // sides inherit the same selection rule as ordinary turns. An
          // explicit liveTools=false is an empty ceiling; otherwise the
          // current grants at acceptance bound every later dispatch.
          acceptedTools: resolveTurnTools(
            { db: ctx.db, mcp: ctx.mcp },
            {
              chatId: branch.chat_id,
              projectId: chat.project_id ?? null,
              includeExternalTools: body.liveTools !== false,
            },
          ).tools.map((t) => t.name),
        } }),
      });
      const assistantMessage = repo.conversations.appendMessage({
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
      repo.conversations.setBranchHead(sibling.id, assistantMessage.id);
      runs.push({
        runId: run.id,
        messageId: assistantMessage.id,
        branchId: sibling.id,
        connectionId: side.connectionId,
        modelId: side.modelId,
      });
    }
    const response = { runs, resolution: resolvedSides[0]!.effortSelection, liveTools: body.liveTools };
    repo.owner.saveIdempotency(userId, body.idempotencyKey, digest(body), response);
    return { runs, response };
  });

  const committed = tx();
  for (const r of committed.runs) ctx.enqueueRun(r.runId);
  return { ok: true, status: 200, response: committed.response, runIds: committed.runs.map((r) => r.runId) };
}
