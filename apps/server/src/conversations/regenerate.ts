import { createHash } from "node:crypto";
import type { z } from "zod";
import type { ConnectionKind, EffortRequest, RegenerateRequest, WorkScope } from "@noesis/contracts";
import { AcceptedBehavioralPolicy } from "@noesis/contracts";
import { defaultBudgetFor } from "@noesis/runtime";
import type { ServerContext } from "../context.js";
import type { Repository } from "../db/repository.js";
import { lookupEffortPreference, resolveModelEffort } from "./resolve-model-settings.js";
import { buildAcceptedInput } from "../runs/accepted-input.js";

function digest(obj: unknown): string {
  return createHash("sha256").update(JSON.stringify(obj)).digest("hex");
}

export type RegenerateOutcome =
  | { ok: true; status: 202; response: Record<string, unknown> }
  | { ok: false; outcome: "not_found" | "conflict" | "unprocessable"; message: string; details?: Record<string, unknown> };

export function submitRegenerateTurn(
  ctx: Pick<ServerContext, "db" | "enqueueRun">,
  repo: Repository,
  chatId: string,
  userId: string,
  body: z.infer<typeof RegenerateRequest>,
): RegenerateOutcome {
  const chat = repo.conversations.getChat(chatId);
  if (!chat) return { ok: false, outcome: "not_found", message: "Chat not found" };

  const requestDigest = digest({ op: "regenerate", chatId, body });
  const existing = repo.owner.findByIdempotency(userId, body.idempotencyKey);
  if (existing) {
    if (existing.request_digest === requestDigest) {
      return { ok: true, status: 202, response: JSON.parse(existing.response_json) as Record<string, unknown> };
    }
    return { ok: false, outcome: "conflict", message: "Idempotency key reused with a different payload" };
  }

  const userMessage = repo.conversations.getMessage(body.userMessageId);
  if (!userMessage || userMessage.chat_id !== chatId) return { ok: false, outcome: "not_found", message: "User message not found" };
  if (userMessage.role !== "user") return { ok: false, outcome: "unprocessable", message: "Regeneration requires a user message" };

  const sourceBranch = repo.conversations.getBranch(userMessage.branch_id);
  if (!sourceBranch) return { ok: false, outcome: "not_found", message: "Branch not found" };

  const originalRun = (
    body.assistantMessageId
      ? ctx.db
          .prepare(
            "SELECT id, connection_id, model_id, work_scope, budget_json, frozen_input_json FROM runs WHERE chat_id = ? AND assistant_message_id = ? LIMIT 1",
          )
          .get(chatId, body.assistantMessageId)
      : ctx.db
          .prepare(
            "SELECT id, connection_id, model_id, work_scope, budget_json, frozen_input_json FROM runs WHERE chat_id = ? AND parent_message_id = ? ORDER BY created_at DESC LIMIT 1",
          )
          .get(chatId, userMessage.id)
  ) as
    | {
        id: string;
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
          .get(chatId, body.assistantMessageId)
      : ctx.db
          .prepare(
            "SELECT settings_json FROM messages WHERE chat_id = ? AND parent_message_id = ? AND role = 'assistant' ORDER BY created_at DESC LIMIT 1",
          )
          .get(chatId, userMessage.id)
  ) as { settings_json: string | null } | undefined;

  const originalAssistantSettings = originalAssistant?.settings_json
    ? (JSON.parse(originalAssistant.settings_json) as Record<string, unknown>)
    : {};
  const originalFrozen = originalRun?.frozen_input_json
    ? (JSON.parse(originalRun.frozen_input_json) as Record<string, unknown>)
    : {};
  // §review round 3 item 2: keep the original accepted tool ceiling.
  const originalAcceptedTools = Array.isArray(originalFrozen["acceptedTools"])
    ? (originalFrozen["acceptedTools"] as string[])
    : null;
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
    const connRow = repo.catalog.getConnection(connectionId) as Record<string, unknown> | null;
    modelId = (connRow?.["default_model_id"] as string | null) ?? null;
  }
  if (!connectionId || !modelId) {
    return { ok: false, outcome: "unprocessable", message: "No resolvable model for regeneration; select a model and retry" };
  }
  const connection = repo.catalog.getConnection(connectionId) as Record<string, unknown> | null;
  if (!connection || connection["enabled"] === 0) {
    return { ok: false, outcome: "unprocessable", message: "The connection used for this turn is unavailable; select another model" };
  }
  // Serialize against the original turn's run (§A): regenerating while the
  // original run is still queued/running would fork from an answer that has
  // not settled — the same race the ordinary submit path rejects.
  const originalRunId = originalRun?.id ?? null;
  if (originalRunId) {
    const originalState = repo.runs.getRun(originalRunId);
    if (originalState && (originalState.state === "queued" || originalState.state === "running")) {
      return {
        ok: false,
        outcome: "conflict",
        message: "The original turn has not finished; wait for it or stop it before regenerating",
        details: { activeRunId: originalRunId, state: originalState.state },
      };
    }
  }

  const workScope = (originalRun?.work_scope ?? userSettings["workScope"] ?? "chat") as WorkScope;
  const inheritedBudget = originalRun?.budget_json
    ? { ...defaultBudgetFor(workScope), ...(JSON.parse(originalRun.budget_json) as Record<string, unknown>) }
    : defaultBudgetFor(workScope);
  const detail = (originalFrozen["detail"] ?? userSettings["detail"] ?? "adaptive") as "adaptive" | "brief" | "standard" | "comprehensive";
  // Frozen intent first (the composer's choice at send time); for auto/absent,
  // fall back to the stored effort preference like a fresh turn would.
  let requestedEffort = (userSettings["effort"] as EffortRequest | null | undefined) ?? undefined;
  let effortInherited = false;
  if (requestedEffort === undefined || requestedEffort === "auto") {
    const pref = lookupEffortPreference(ctx.db, { userId, chatId, connectionId, modelId });
    if (pref) {
      requestedEffort = pref;
      effortInherited = true;
    }
  }
  const sourceScopeIds = Array.isArray(originalFrozen["sourceScopeIds"]) ? (originalFrozen["sourceScopeIds"] as string[]) : [];

  const effortRes = resolveModelEffort({
    db: ctx.db,
    connectionId,
    modelId,
    connectionKind: (connection["kind"] as ConnectionKind | undefined) ?? "chat_completions",
    requestedEffort,
    inherited: effortInherited,
    detail,
    workScope,
    responseAllowance: typeof originalFrozen["maxOutputTokens"] === "number" ? originalFrozen["maxOutputTokens"] : null,
    evidenceInScope: sourceScopeIds.length > 0,
  });
  if (!effortRes.ok) {
    return { ok: false, outcome: "unprocessable", message: effortRes.message, details: { code: effortRes.code, modelId } };
  }
  const { selection: effortSelection, resolution } = effortRes;

  const tx = ctx.db.transaction(() => {
    const sibling = repo.conversations.createBranch(chatId, sourceBranch.id, userMessage.id);
    const run = repo.runs.createRun({
      chatId,
      branchId: sibling.id,
      parentMessageId: userMessage.id,
      workScope,
      connectionId,
      modelId,
      budget: inheritedBudget,
      frozenInput: buildAcceptedInput({ operation: "turn", payload: {
        ...originalFrozen,
        text: userMessage.content,
        effortSelection,
        detail: resolution.effectiveDetail,
        workScope,
        regeneratedFrom: userMessage.id,
        // §review round 3 item 2: regeneration is a deliberate user
        // operation over the SAME parent content, so it keeps the
        // original ceiling verbatim (null → fail closed per call).
        acceptedTools: originalAcceptedTools,
        // §behavioral: regeneration keeps the original turn's frozen policy
        // (spread via originalFrozen; legacy rows decode as null). Same
        // straightforward pattern as continue.ts (review P2).
        behavioralPolicy: AcceptedBehavioralPolicy.nullable().safeParse(
          originalFrozen["behavioralPolicy"] ?? null,
        ).success
          ? (originalFrozen["behavioralPolicy"] ?? null)
          : null,
      } }),
    });
    const assistantMessage = repo.conversations.appendMessage({
      chatId,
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
    repo.conversations.setBranchHead(sibling.id, assistantMessage.id);
    repo.conversations.updateChat(chatId, { activeBranchId: sibling.id });
    const response = {
      runId: run.id,
      messageId: assistantMessage.id,
      branchId: sibling.id,
      userMessageId: userMessage.id,
      headMessageId: assistantMessage.id,
      stateVersion: run.state_version,
      resolution: effortSelection,
    };
    repo.owner.saveIdempotency(userId, body.idempotencyKey, requestDigest, response);
    return { runId: run.id, response };
  });

  const committed = tx();
  ctx.enqueueRun(committed.runId);
  return { ok: true, status: 202, response: committed.response };
}
