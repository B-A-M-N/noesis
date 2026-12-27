import { createHash } from "node:crypto";
import type { z } from "zod";
import type { ConnectionKind, ContinueRequest, EffortRequest } from "@noesis/contracts";
import { AcceptedBehavioralPolicy } from "@noesis/contracts";
import { defaultBudgetFor } from "@noesis/runtime";
import type { ServerContext } from "../context.js";
import type { Repository } from "../db/repository.js";
import { lookupEffortPreference, resolveModelEffort } from "./resolve-model-settings.js";
import { buildAcceptedInput } from "../runs/accepted-input.js";

function digest(obj: unknown): string {
  return createHash("sha256").update(JSON.stringify(obj)).digest("hex");
}

export type ContinueOutcome =
  | { ok: true; status: 202; response: Record<string, unknown> }
  | { ok: false; outcome: "not_found" | "conflict" | "unprocessable"; message: string; details?: Record<string, unknown> };

export function submitContinueTurn(
  ctx: Pick<ServerContext, "db" | "enqueueRun">,
  repo: Repository,
  chatId: string,
  userId: string,
  body: z.infer<typeof ContinueRequest>,
): ContinueOutcome {
  const chat = repo.conversations.getChat(chatId);
  if (!chat) return { ok: false, outcome: "not_found", message: "Chat not found" };

  const requestDigest = digest({ op: "continue", chatId, body });
  const existing = repo.owner.findByIdempotency(userId, body.idempotencyKey);
  if (existing) {
    if (existing.request_digest === requestDigest) {
      return { ok: true, status: 202, response: JSON.parse(existing.response_json) as Record<string, unknown> };
    }
    return { ok: false, outcome: "conflict", message: "Idempotency key reused with a different payload" };
  }

  const assistant = repo.conversations.getMessage(body.assistantMessageId);
  if (!assistant || assistant.chat_id !== chatId) return { ok: false, outcome: "not_found", message: "Assistant message not found" };
  if (assistant.role !== "assistant") return { ok: false, outcome: "unprocessable", message: "Continue requires an assistant message" };
  if (assistant.status === "streaming") return { ok: false, outcome: "conflict", message: "Cannot continue an active streaming message" };

  const settings = (assistant.settings_json ? JSON.parse(assistant.settings_json) : {}) as Record<string, unknown>;
  const resumableStatus =
    assistant.status === "partial" ||
    assistant.status === "cancelled" ||
    assistant.status === "interrupted" ||
    settings["finishReason"] === "length";
  if (!resumableStatus) {
    return { ok: false, outcome: "unprocessable", message: "Only partial, interrupted, or cancelled answers can be continued" };
  }

  const branchId = body.branchId ?? assistant.branch_id;
  const branch = repo.conversations.getBranch(branchId);
  if (!branch || branch.chat_id !== chatId) return { ok: false, outcome: "not_found", message: "Branch not found" };
  if (body.expectedHeadMessageId && branch.head_message_id !== body.expectedHeadMessageId) {
    return {
      ok: false,
      outcome: "conflict",
      message: "Branch head changed; reload before continuing",
      details: { expectedHead: body.expectedHeadMessageId, actualHead: branch.head_message_id },
    };
  }
  if (branch.head_message_id !== assistant.id) {
    return {
      ok: false,
      outcome: "conflict",
      message: "Only the current branch tip can be continued; use Branch from this message for older answers",
      details: { expectedHead: assistant.id, actualHead: branch.head_message_id },
    };
  }

  const originalRun = ctx.db
    .prepare("SELECT id, state, connection_id, model_id, budget_json, frozen_input_json FROM runs WHERE assistant_message_id = ? LIMIT 1")
    .get(assistant.id) as
    | { id: string; state: string; connection_id: string | null; model_id: string | null; budget_json: string | null; frozen_input_json: string | null }
    | undefined;
  // Serialize against the original run (§A): continuing an answer that is
  // still streaming would append to an unsettled message — the same race
  // the ordinary submit path rejects with an actionable conflict.
  if (originalRun && (originalRun.state === "queued" || originalRun.state === "running")) {
    return {
      ok: false,
      outcome: "conflict",
      message: "The original answer has not finished; wait for it or stop it before continuing",
      details: { activeRunId: originalRun.id, state: originalRun.state },
    };
  }
  const originalFrozen = originalRun?.frozen_input_json
    ? (JSON.parse(originalRun.frozen_input_json) as Record<string, unknown>)
    : {};
  // §review round 3 item 2: the continuation inherits the original job's
  // accepted tool ceiling verbatim, including an explicit empty list. A
  // legacy row without the field decodes as null (fail closed per call).
  const originalAcceptedTools = Array.isArray(originalFrozen["acceptedTools"])
    ? (originalFrozen["acceptedTools"] as string[])
    : null;
  // §behavioral: a continuation of an accepted turn keeps THAT turn's frozen
  // behavioral policy (spread via originalFrozen below); legacy rows decode
  // as null and the executor applies the core doctrine alone.
  const inheritedBehavioralPolicy = AcceptedBehavioralPolicy.nullable().safeParse(
    originalFrozen["behavioralPolicy"] ?? null,
  );
  const behavioralPolicy = inheritedBehavioralPolicy.success
    ? inheritedBehavioralPolicy.data
    : null;
  const inheritedBudget = originalRun?.budget_json
    ? { ...defaultBudgetFor("chat"), ...(JSON.parse(originalRun.budget_json) as Record<string, unknown>) }
    : defaultBudgetFor("chat");
  const connectionId = (settings["connectionId"] as string | null | undefined) ?? originalRun?.connection_id ?? null;
  const modelId = (settings["model"] as string | null | undefined) ?? originalRun?.model_id ?? null;
  if (connectionId == null || modelId == null) {
    return { ok: false, outcome: "unprocessable", message: "The partial answer has no resolvable model; select a model and retry" };
  }
  const connection = repo.catalog.getConnection(connectionId) as Record<string, unknown> | null;
  if (!connection || connection["enabled"] === 0) {
    return { ok: false, outcome: "unprocessable", message: "The connection used for this answer is unavailable" };
  }

  // Frozen-input consistency (§R-036 family): a continuation reuses the effort
  // the original answer was generated with — carried on the assistant message's
  // settings by the composer — falling back to the stored preference for auto.
  const originalEffort = settings["effort"] as EffortRequest | null | undefined;
  let requestedEffort = originalEffort ?? undefined;
  let effortInherited = false;
  if (requestedEffort === undefined || requestedEffort === "auto") {
    const userMessage = assistant.parent_message_id
      ? repo.conversations.getMessage(assistant.parent_message_id)
      : undefined;
    const userSettings = userMessage?.settings_json ? (JSON.parse(userMessage.settings_json) as Record<string, unknown>) : {};
    const userEffort = userSettings["effort"] as EffortRequest | null | undefined;
    requestedEffort = userEffort ?? undefined;
    if (requestedEffort === undefined || requestedEffort === "auto") {
      const pref = lookupEffortPreference(ctx.db, { userId, chatId, connectionId, modelId });
      if (pref) {
        requestedEffort = pref;
        effortInherited = true;
      }
    }
  }
  const effortRes = resolveModelEffort({
    db: ctx.db,
    connectionId,
    modelId,
    inherited: effortInherited,
    connectionKind: (connection["kind"] as ConnectionKind | undefined) ?? "chat_completions",
    requestedEffort,
    detail: (settings["detail"] as "adaptive") ?? "adaptive",
    workScope: "chat",
    responseAllowance: typeof originalFrozen["maxOutputTokens"] === "number" ? originalFrozen["maxOutputTokens"] : null,
    evidenceInScope: Array.isArray(originalFrozen["sourceScopeIds"]) && originalFrozen["sourceScopeIds"].length > 0,
  });
  if (!effortRes.ok) {
    return { ok: false, outcome: "unprocessable", message: effortRes.message, details: { code: effortRes.code, modelId } };
  }
  const { selection: effortSelection, resolution } = effortRes;

  const tx = ctx.db.transaction(() => {
    const replay = repo.owner.findByIdempotency(userId, body.idempotencyKey);
    if (replay) {
      if (replay.request_digest === requestDigest) {
        return { kind: "replayed" as const, response: JSON.parse(replay.response_json) as Record<string, unknown> };
      }
      return { kind: "idempotency_conflict" as const };
    }
    const freshBranch = repo.conversations.getBranch(branchId);
    if (!freshBranch || freshBranch.head_message_id !== assistant.id) {
      return { kind: "stale_head" as const, actualHead: freshBranch?.head_message_id ?? null };
    }

    const run = repo.runs.createRun({
      chatId,
      branchId,
      parentMessageId: assistant.id,
      workScope: "chat",
      connectionId,
      modelId,
      budget: inheritedBudget,
      frozenInput: buildAcceptedInput({ operation: "turn", payload: {
        ...originalFrozen,
        text: "",
        continueOf: assistant.id,
        prefix: assistant.content,
        effortSelection,
        detail: resolution.effectiveDetail,
        workScope: "chat",
        // §review round 3 item 2: continuation retains the ORIGINAL
        // accepted ceiling. Continuation of an existing attempt keeps the
        // original authority; it never re-enumerates current rights.
        acceptedTools: originalAcceptedTools,
        behavioralPolicy,
      } }),
    });
    const continueMessage = repo.conversations.appendMessage({
      chatId,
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
    repo.conversations.setBranchHead(branchId, continueMessage.id);
    const response = {
      runId: run.id,
      messageId: continueMessage.id,
      branchId,
      continues: assistant.id,
      headMessageId: continueMessage.id,
      stateVersion: run.state_version,
      resolution: effortSelection,
    };
    repo.owner.saveIdempotency(userId, body.idempotencyKey, requestDigest, response);
    return { kind: "accepted" as const, runId: run.id, response };
  });

  const committed = tx();
  if (committed.kind === "replayed") return { ok: true, status: 202, response: committed.response };
  if (committed.kind === "idempotency_conflict") {
    return { ok: false, outcome: "conflict", message: "Idempotency key reused with a different payload" };
  }
  if (committed.kind === "stale_head") {
    return {
      ok: false,
      outcome: "conflict",
      message: "Branch head changed; reload before continuing",
      details: { expectedHead: assistant.id, actualHead: committed.actualHead },
    };
  }
  ctx.enqueueRun(committed.runId);
  return { ok: true, status: 202, response: committed.response };
}
