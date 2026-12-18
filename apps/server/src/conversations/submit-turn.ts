import type { Repository } from "../db/repository.js";
import type { ServerContext } from "../context.js";
import { resolveReasoning, toEffortSelection, defaultBudgetFor } from "@noesis/runtime";
import type { TurnRequest } from "@noesis/contracts";
import { createHash } from "node:crypto";

function digest(obj: unknown): string {
  return createHash("sha256").update(JSON.stringify(obj)).digest("hex");
}

/**
 * Turn acceptance: everything between a validated TurnRequest and the
 * repository transaction. Owns reference checks, scope eligibility, model
 * resolution, reasoning resolution and the frozen input. Owns no HTTP
 * concerns — routes translate the returned outcome into statuses.
 *
 * Dependencies arrive narrowed: the repository, the source service and the db
 * handle only. Nothing here starts inference or builds prompts.
 */
export type AcceptTurnResult =
  | { outcome: "not_found"; message: string }
  | { outcome: "unprocessable"; message: string; details?: unknown }
  | { outcome: "conflict"; message: string; details?: unknown }
  | { outcome: "accepted"; response: Record<string, unknown> }
  | { outcome: "replayed"; response: Record<string, unknown> };

export async function acceptTurn(
  repo: Repository,
  ctx: Pick<ServerContext, "db" | "sources">,
  chatId: string,
  body: TurnRequest,
  userId: string,
): Promise<AcceptTurnResult> {
  const chat = repo.getChat(chatId);
  if (!chat) return { outcome: "not_found", message: "Chat not found" };

  // Resolve the branch before anything else. An explicit branch wins;
  // otherwise the chat's persisted active branch; otherwise the first.
  const branchId = body.branchId ?? chat.active_branch_id ?? repo.listBranches(chatId)[0]?.id;
  if (!branchId) return { outcome: "not_found", message: "No branch available" };
  const branch = repo.getBranch(branchId);
  if (!branch || branch.chat_id !== chatId) return { outcome: "not_found", message: "Branch not found" };

  // Referenced objects must exist before any mutation: a turn naming
  // missing attachments or sources would freeze a run that cannot honor
  // its declared inputs.
  for (const sourceId of body.sourceScopeIds) {
    const record = ctx.sources.getSource(sourceId);
    if (!record) return { outcome: "not_found", message: `Source ${sourceId} not found` };
    // Scope ownership: a source is eligible for this chat only if it is
    // chat-owned, owner-library scope, or project-scoped to the chat's
    // project. A matching ID alone never grants access.
    const chatRow = ctx.db.prepare("SELECT project_id FROM chats WHERE id = ?").get(chatId) as { project_id: string | null } | undefined;
    const eligible =
      record.chatId === chatId ||
      record.accessScope === "owner" ||
      (record.accessScope === "project" && record.projectId != null && record.projectId === chatRow?.project_id);
    if (!eligible) return { outcome: "not_found", message: `Source ${sourceId} is not in scope for this chat` };
  }
  for (const attachmentId of body.attachmentIds) {
    const row = ctx.db.prepare("SELECT id FROM attachments WHERE id = ?").get(attachmentId);
    if (!row) return { outcome: "not_found", message: `Attachment ${attachmentId} not found` };
  }

  // Resolve the model selection BEFORE any mutation so an invalid selection
  // cannot append a message, change the title or create a run.
  let connectionId: string | null = null;
  let modelId: string | null = null;
  if (body.modelRefId != null) {
    // Opaque catalog row identity — no colon-splitting, no ambiguity.
    const catalogRow = ctx.db.prepare("SELECT connection_id, model_id FROM models WHERE id = ?").get(body.modelRefId) as { connection_id: string; model_id: string } | undefined;
    if (!catalogRow) return { outcome: "unprocessable", message: "Selected model no longer exists in the catalog; pick a model again", details: { modelRefId: body.modelRefId } };
    connectionId = catalogRow.connection_id;
    modelId = catalogRow.model_id;
  } else if (body.connectionId != null) {
    connectionId = body.connectionId;
    if (!repo.getConnection(connectionId)) return { outcome: "not_found", message: "Connection not found" };
    modelId = body.modelId ?? (repo.getConnection(connectionId)?.["default_model_id"] as string | null) ?? null;
  } else if (body.modelId != null) {
    // Explicit model id without a connection: require exactly one owning
    // connection, otherwise the request is ambiguous.
    const owners = ctx.db.prepare("SELECT connection_id FROM models WHERE model_id = ?").all(body.modelId) as Array<{ connection_id: string }>;
    const distinct = [...new Set(owners.map((o) => o.connection_id))];
    if (distinct.length === 0) return { outcome: "unprocessable", message: `Model "${body.modelId}" is not in any connection catalog` };
    if (distinct.length > 1) {
      return {
        outcome: "unprocessable",
        message: `Model "${body.modelId}" exists in ${distinct.length} connections; select a specific model`,
        details: { modelRefIds: ctx.db.prepare(`SELECT id FROM models WHERE model_id = ? AND connection_id IN (${distinct.map(() => "?").join(",")})`).all(...distinct).map((r) => (r as { id: string }).id) },
      };
    }
    connectionId = distinct[0]!;
    modelId = body.modelId;
  } else {
    // Fall back to the persisted per-chat model (from the last turn) then the connection default.
    const lastAssistant = ctx.db.prepare(
      `SELECT settings_json FROM messages WHERE chat_id = ? AND role = 'assistant' AND settings_json IS NOT NULL ORDER BY created_at DESC LIMIT 1`,
    ).get(chatId) as { settings_json: string } | undefined;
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
        return { outcome: "unprocessable", message: "Multiple connections have default models; select a model for this turn" };
      }
    }
  }
  // No implicit first-row routing: a resolvable connection without a model
  // must be chosen explicitly per turn.
  if (connectionId != null && modelId == null) {
    return {
      outcome: "unprocessable",
      message: "No default model is configured for this connection; select a model for this turn or set a default",
      details: {
        connectionId,
        models: ctx.db.prepare("SELECT model_id FROM models WHERE connection_id = ? ORDER BY model_id").all(connectionId).map((r) => (r as { model_id: string }).model_id),
      },
    };
  }
  if (modelId == null) {
    return { outcome: "unprocessable", message: "No model is configured; add a connection and select a model before sending" };
  }

  const latestVersionId = (sourceId: string): string | null => {
    const row = ctx.db.prepare("SELECT id FROM source_versions WHERE source_id = ? ORDER BY observed_at DESC LIMIT 1").get(sourceId) as { id: string } | undefined;
    return row?.id ?? null;
  };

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
    chatId,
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
        // Bounded delegation is frozen with the turn (§7.1): the composer
        // opt-in is the authorization; the parent still decides whether to
        // spawn. Children inherit this run as root.
        subagents: body.subagents ?? { enabled: false, maxChildren: 2 },
      },
    },
    assistantSettings: { effort: resolution.effective, detail: resolution.effectiveDetail, workScope: body.workScope, model: modelId, connectionId },
    deriveTitle: true,
  });
  if (!appended.ok) {
    if (appended.reason === "replayed") return { outcome: "replayed", response: appended.response as unknown as Record<string, unknown> };
    if (appended.reason === "idempotency_conflict") {
      return { outcome: "conflict", message: "Idempotency key reused with a different payload" };
    }
    return {
      outcome: "conflict",
      message: "Branch head changed; reload and resubmit against the current head",
      details: { expectedHead: expectedHead, actualHead: appended.actualHead },
    };
  }
  return {
    outcome: "accepted",
    response: {
      ...(appended as unknown as Record<string, unknown>),
      branchId,
      // The client needs the resolved effort selection it displays/persists.
      resolution: toEffortSelection(resolution),
    },
  };
}
