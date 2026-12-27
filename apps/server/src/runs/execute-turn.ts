import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { createAdapter } from "@noesis/providers";
import type { AcceptedBehavioralPolicy, ContentPart, DispatchRequest, EffortRequest, EffortSelection, PortableMessage, ProviderAdapter, ConnectionKind } from "@noesis/contracts";
import type { SourceService, McpClientManager } from "@noesis/sources";
import { estimateMessagesTokens, verifyAcceptedPolicy, frozenPolicyTextForExecution } from "@noesis/runtime";
import { estimateTokens } from "@noesis/sources/util";
import { Repository } from "../db/repository.js";
import { resolveModelEffort } from "../conversations/resolve-model-settings.js";
import type { SecretVault } from "../storage/vault.js";
import type { BlobStore } from "../storage/blobs.js";
import { assembleTurnContext, type FrozenSourceRef, type FrozenAttachmentRef } from "../context/assemble-turn.js";
import type { ToolResultCache } from "./tool-cache.js";
import { cropRegionPng } from "../storage/images.js";
import type { LeaseToken, AttemptUsage } from "./dispatch-attempt.js";
import { reserveToolRead, type PendingToolCall } from "./dispatch-attempt.js";
import { routeModelForResponsibility, type RoutingResponsibility } from "../conversations/model-routing.js";
import { prepareRequest, dispatchPrepared } from "./prepared-request.js";
import { decodeAcceptedInput, type FrozenChildBinding } from "./accepted-input.js";
import { resolveTurnTools, executeExternalToolCall, parseToolArguments, SPAWN_SUBAGENT_TOOL } from "./tools.js";
import { executeSourceToolCall, materializeSourceFiles, SOURCE_TOOL_NAMES } from "./source-tools.js";
import { isReadOnlyHint } from "./tool-cache.js";
import type { MaterialFile } from "./evidence-store.js";
import type { RemoteReceipt } from "./investigation-plan.js";
import { executeSubagentCall, type SubagentConfig } from "./subagents.js";
import { runInvestigation } from "./investigation.js";

/**
 * Streaming-delta coalescer (audit Edit 2.1): the old path wrote ONE SQLite
 * event row per token chunk (~400 write transactions/second under four
 * concurrent 100 tok/s runs, all contending on the single WAL writer).
 * Deltas buffer in memory and flush to `run_events` every 100 ms or 512
 * chars (whichever first), plus mandatory flushes at terminal boundaries.
 * SSE clients read the same events through their 250 ms poll — the extra
 * latency of one coalescing window is invisible there.
 */
export class DeltaCoalescer {
  private buffer = "";
  private timer: NodeJS.Timeout | null = null;
  private closed = false;
  constructor(
    private readonly runId: string,
    private readonly messageId: string,
    private readonly append: (runId: string, type: string, payload: unknown) => void,
  ) {}

  push(text: string): void {
    if (this.closed) return;
    this.buffer += text;
    if (this.buffer.length >= 512) {
      this.flushNow();
      return;
    }
    if (this.timer == null) {
      this.timer = setTimeout(() => this.flushNow(), 100);
      this.timer.unref?.();
    }
  }

  private flushNow(): void {
    if (this.timer != null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.buffer.length === 0) return;
    const text = this.buffer;
    this.buffer = "";
    this.append(this.runId, "response.delta", { messageId: this.messageId, text });
  }

  /** Mandatory synchronous flush: tool calls, stage boundaries, finalize. */
  flush(): void {
    this.flushNow();
  }

  close(): void {
    this.flushNow();
    this.closed = true;
  }

  /**
   * Fenced-out shutdown: drop buffered text WITHOUT writing it. A worker that
   * lost its lease must not flush stale deltas into the run now owned by
   * another worker (they would corrupt the new owner's event stream).
   */
  discard(): void {
    if (this.timer != null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.buffer = "";
    this.closed = true;
  }
}

export interface ExecuteTurnDeps {
  db: Database.Database;
  sources: SourceService;
  mcp: McpClientManager;
  vault: SecretVault;
  blobs: BlobStore;
  registerChildAbort?: (childRunId: string, controller: AbortController) => () => void;
  /** Optional read-only tool result cache (cost workstream §3); served only
   * after the live authorization recheck, user-scoped, TTL-bounded. */
  toolResultCache?: ToolResultCache;
}

interface FrozenTurnInput {
  text?: string;
  /** Connection revision captured at acceptance (C2 pre-dispatch recheck). */
  connectionConfigRevision?: number | null;
  /** Instructions + pins frozen at acceptance (audit flow). */
  frozenInstructions?: Array<{ id: string | null; kind: "instruction" | "pin" | "memory"; text: string }>;
  /** §behavioral: policy snapshot frozen at acceptance. null = legacy row
   * (core doctrine only — exactly what those runs did). */
  behavioralPolicy?: AcceptedBehavioralPolicy | null;
  effortSelection?: unknown;
  detail?: string;
  workScope?: string;
  sourceRefs?: FrozenSourceRef[];
  /** Legacy alias from earlier compare records; normalized at read boundary. */
  frozenSourceRefs?: FrozenSourceRef[];
  sourceScopeIds?: string[];
  sourceVersionIds?: string[];
  liveTools?: boolean;
  /** Accepted MCP tool ceiling (§review round 3 item 2). null = legacy row
   * (fails closed); [] = explicit empty selection; otherwise the exact
   * accepted names. */
  acceptedTools?: string[] | null;
  /** §R02: accepted grant identities behind each accepted tool. */
  acceptedToolBindings?: Array<{ grantId: string; scope?: string; scopeId?: string | null; serverId: string; toolName: string; alias: string; wireAlias?: string }> | null;
  /** §6 per-turn MCP selection snapshot (history + model hint). */
  mcpSelection?: { mode: "default" | "none" | "selected"; servers: Array<{ serverId: string; selectedToolNames?: string[] }> };
  attachmentRefs?: FrozenAttachmentRef[];
  attachmentIds?: string[];
  imageSelections?: Array<{
    selectionId: string;
    revisionId: string;
    assetId: string;
    label: string;
    note: string;
    kind: string;
    bbox: { x: number; y: number; width: number; height: number };
    blobRef: string;
    maskBlobRef: string | null;
    delivery: "crop" | "crop_and_overview" | "full";
  }>;
  continueOf?: string;
  prefix?: string;
  temperature?: number | null;
  topP?: number | null;
  maxOutputTokens?: number | null;
  subagents?: {
    enabled?: boolean;
    maxChildren?: number;
    modelRefId?: string | null;
    effort?: string | null;
    allowedReadTools?: string[];
    crossProviderConsent?: boolean;
    childBindings?: Array<{
      modelRefId: string;
      connectionId: string;
      connectionConfigRevision: number;
      protocol: "chat_completions" | "responses" | "anthropic_messages";
      modelId: string;
      crossProvider: boolean;
      consentAtAcceptance: boolean;
    }>;
  };
}

/**
 * Execute one claimed run (chat or investigation/review/write).
 * Single owner of the parent round loop: consumes frozen input, assembles
 * context, dispatches via `dispatchModelStream`, executes validated subagent
 * and MCP tool calls, persists correlated parts, and finalizes once through
 * `repo.finalizeRunFenced`.
 */
export async function executeClaimedRun(
  deps: ExecuteTurnDeps,
  runId: string,
  signal: AbortSignal,
  lease: LeaseToken,
): Promise<void> {
  const repo = new Repository(deps.db);
  const run = repo.runs.getRun(runId);
  if (!run) return;
  if (["completed", "partial", "failed", "cancelled"].includes(run.state)) return;

  const assistantMessageId = run.assistant_message_id ?? run.id;
  const userRow = deps.db.prepare("SELECT id FROM users ORDER BY created_at ASC LIMIT 1").get() as { id: string } | undefined;
  const userId = userRow?.id ?? "unknown";

  const connectionId = run.connection_id;
  const connection = connectionId ? (repo.catalog.getConnection(connectionId) as Record<string, unknown> | null) : null;
  if (!connection) {
    repo.runs.finalizeRunFenced({
      runId,
      state: "failed",
      error: "No connection configured for this run",
      leaseOwner: lease.owner,
      fencingGeneration: lease.fencingGeneration,
      assistantMessageId,
    });
    return;
  }

  // ONE decode path (§A): the accepted-input decoder fails closed for
  // legacy/unbound/malformed shapes before any connection or adapter work.
  const decoded = decodeAcceptedInput(run.frozen_input_json);
  if (!decoded.executable || decoded.job.operation !== "turn") {
    const message = decoded.executable ? "This run is not a provider turn" : decoded.message;
    repo.runs.finalizeRunFenced({
      runId,
      state: signal.aborted ? "cancelled" : "failed",
      error: message,
      leaseOwner: lease.owner,
      fencingGeneration: lease.fencingGeneration,
      assistantMessageId,
    });
    return;
  }
  const job = decoded.job;
  const frozen = job as unknown as FrozenTurnInput;
  // §behavioral: the EXACT bytes the provider received are frozen on the
  // accepted snapshot (`policyText`) — execution never re-renders from the
  // module registry, so later profile/module edits cannot rewrite accepted
  // work (review P0). Legacy rows (null) predate the policy layer and render
  // no policy block: legacy execution, not doctrine-only.
  // Review P1 (acceptance audit): integrity is ENFORCED here — a snapshot
  // whose frozen text no longer hashes to its digest is rejected, never
  // executed. The verification result (integrity + informational registry
  // drift) is exposed to run metadata below.
  const behavioralVerification = frozen.behavioralPolicy
    ? verifyAcceptedPolicy(frozen.behavioralPolicy)
    : null;
  if (behavioralVerification && !behavioralVerification.intact) {
    throw new Error(
      `behavioral_policy_integrity_failed:${behavioralVerification.tampered}${behavioralVerification.tamperedStage ? `:${behavioralVerification.tamperedStage}` : ""}`,
    );
  }
  const behavioralPolicyText = frozen.behavioralPolicy
    ? frozenPolicyTextForExecution(frozen.behavioralPolicy)
    : null;

  // C2: the connection must still be enabled and unmodified since the turn
  // was accepted. A disabled or reconfigured connection never receives I/O:
  // the run settles partial with a recoverable explanation and no automatic
  // rerouting or retry.
  const acceptedRevision = frozen.connectionConfigRevision;
  const recheck = (conn: Record<string, unknown> | null): string | null => {
    if (!conn) return "Connection removed after this turn was accepted";
    if (conn["enabled"] === 0) return "Connection was disabled after this turn was accepted";
    if (
      acceptedRevision != null &&
      repo.catalog.getConnectionRevision(connectionId!) != null &&
      repo.catalog.getConnectionRevision(connectionId!) !== acceptedRevision
    ) {
      return "Connection was reconfigured after this turn was accepted; reload the composer and resend";
    }
    return null;
  };
  const initialRejection = recheck(connection);
  if (initialRejection) {
    repo.runs.finalizeRunFenced({
      runId,
      state: "partial",
      error: initialRejection,
      leaseOwner: lease.owner,
      fencingGeneration: lease.fencingGeneration,
      assistantMessageId,
    });
    return;
  }

  const baseUrl = String(connection["base_url"]);
  const kind = connection["kind"] as ConnectionKind;
  const apiKey = connection["secret_ref"] ? deps.vault.decrypt(String(connection["secret_ref"])) : undefined;
  const adapter = createAdapter(kind, { baseUrl, apiKey }, run.chat_id);

  const workScope = (frozen.workScope as "chat" | "investigate" | "review" | "write") ?? "chat";
  const modelId = run.model_id ?? "default";

  let effortSelection: EffortSelection;
  if (frozen.effortSelection) {
    effortSelection = frozen.effortSelection as EffortSelection;
  } else {
    const resolved = resolveModelEffort({
      db: deps.db,
      connectionId,
      modelId,
      connectionKind: kind,
      detail: (frozen.detail as "adaptive") ?? "adaptive",
      workScope,
      responseAllowance: frozen.maxOutputTokens ?? null,
    });
    if (!resolved.ok) {
      repo.runs.finalizeRunFenced({
        runId,
        state: "failed",
        error: resolved.message,
        leaseOwner: lease.owner,
        fencingGeneration: lease.fencingGeneration,
        assistantMessageId,
      });
      return;
    }
    effortSelection = resolved.selection;
  }

  const budget = JSON.parse(run.budget_json) as { maxModelCalls: number; maxToolReads: number; maxWallClockMs: number };

  // E: the wall-clock deadline must arm for investigation scopes too — the
  // probe showed a held first stage running at 1806 ms against a 500 ms
  // budget. Compose the worker cancellation signal with the deadline here so
  // both the chat round loop and every investigation stage abort.
  // P0-6: the budget counts ACTIVE time. A resumed run has already spent
  // active_elapsed_ms before the pause, so arm the deadline with the
  // REMAINING budget, not the full amount again.
  const priorActiveMs =
    (deps.db.prepare("SELECT active_elapsed_ms FROM run_control WHERE run_id = ?").get(runId) as
      | { active_elapsed_ms: number }
      | undefined)?.active_elapsed_ms ?? 0;
  const deadlineController = new AbortController();
  const deadlineTimer =
    budget.maxWallClockMs > 0
      ? setTimeout(() => deadlineController.abort(), Math.max(1, budget.maxWallClockMs - priorActiveMs))
      : null;
  deadlineTimer?.unref?.();
  const composedSignal = signal.addEventListener
    ? (() => {
        const composed = new AbortController();
        signal.addEventListener("abort", () => composed.abort(), { once: true });
        deadlineController.signal.addEventListener("abort", () => composed.abort(), { once: true });
        return composed.signal;
      })()
    : signal;

  // Chat-loop settle state, declared BEFORE the try/finally so the tail
  // after the finally can read it (audit Edit 0.4.2).
  let fullText = "";
  let totalUsage: AttemptUsage | null = null;
  let lastFinishReason: string | null = null;
  let finalStatus: "complete" | "partial" | "cancelled" | "failed" = "partial";
  let runError: string | null = null;
  let reasoningPersisted = false;
  // Streaming deltas coalesce into bounded SQLite writes (audit Edit 2.1);
  // flushed synchronously before tool execution, stage boundaries, and the
  // terminal finalize below.
  const deltaCoalescer = new DeltaCoalescer(runId, assistantMessageId, (rid, type, payload) =>
    repo.runs.appendEventAuto(rid, type, payload),
  );

  // Audit Edit 0.4.2: everything after timer creation lives in try/finally —
  // the investigation branch returned early at "if (workScope !== 'chat')"
  // and every lease-loss / abort exit skipped the bare clearTimeout at the
  // chat tail, leaking an armed timer (up to the full wall-clock budget)
  // holding closure references for the process lifetime.
  let leaseLost = false;
  // If the worker loses the lease mid-stream, abort fires while dispatch is
  // still pushing deltas — before any return path runs. Discard on abort so
  // the coalescer timer can never flush stale text after fencing, regardless
  // of which cleanup path eventually executes. abort("lease_lost") carries
  // the reason; ordinary cancellation keeps its flush semantics.
  const onLeaseLostAbort = () => {
    if (signal.reason === "lease_lost") {
      leaseLost = true;
      deltaCoalescer.discard();
    }
  };
  signal.addEventListener("abort", onLeaseLostAbort, { once: true });
  try {

  // Model responsibility routing (cost workstream §4): the routing table
  // applies ONLY to the subtask responsibilities it names; a composer-pinned
  // model is an explicit user choice for the TURN itself and is never
  // overridden. Each routed responsibility re-checks the destination is
  // live at dispatch time and falls back to the turn's destination when the
  // configured model was deleted — routing never blocks a run.
  const routingJson = (deps.db.prepare("SELECT routing_json FROM settings WHERE user_id = ?").get(userId) as
    | { routing_json: string | null }
    | undefined)?.routing_json ?? null;
  const routeFor = (responsibility: RoutingResponsibility): { connectionId: string; modelId: string; source: "responsibility" | "default" } =>
    routeModelForResponsibility(deps.db, routingJson, responsibility, { connectionId: connectionId!, modelId, userId });

  // Delegate non-chat scopes to the persisted investigation pipeline.
  if (workScope !== "chat") {
    await runInvestigation({
      routeFor,
      vault: deps.vault,
      db: deps.db,
      sources: deps.sources,
      blobs: deps.blobs,
      mcp: deps.mcp,
      runId,
      chatId: run.chat_id,
      branchId: run.branch_id,
      assistantMessageId,
      userId,
      connectionId,
      modelId,
      adapter,
      effortSelection,
      workScope,
      frozen,
      signal: composedSignal,
      hasDeadline: deadlineTimer !== null,
      acceptedConnectionRevision: acceptedRevision,
      lease,
    });
    // §R06: a paused run leaves NO terminal publication — the durable
    // checkpoint row is the state of record; the run is 'paused' and the
    // worker will not reschedule it until resume re-queues it.
    return;
  }

  const frozenSourceRefs = frozen.sourceRefs ?? frozen.frozenSourceRefs;

  const effectiveDetail = (frozen.detail as "adaptive" | "brief" | "standard" | "comprehensive" | undefined) ?? "adaptive";
  const defaultDetailCap =
    effectiveDetail === "brief" ? 1024 : effectiveDetail === "standard" ? 2048 : 4096;
  // ONE output policy (audit effort): when the user did not pin an explicit
  // cap, the RESOLVED selection decides the wire ceiling — the total budget
  // (wireMaxOutputTokens: visible target + reasoning) so elevated effort
  // expands output instead of starving it, falling back to the visible
  // target on legacy frozen rows. The local `effortSelection` is read, not
  // `frozen.effortSelection`: scheduled runs freeze no selection, and the
  // resolved local is exactly what this run will dispatch with.
  // Explicit user values stay authoritative.
  const effectiveMaxOutputTokens =
    frozen.maxOutputTokens ??
    effortSelection.wireMaxOutputTokens ??
    effortSelection.responseTokens ??
    defaultDetailCap;

  // Assemble authoritative chat context (shared with preview).
  let initialMessages: PortableMessage[];
  if (frozen.continueOf && typeof frozen.prefix === "string") {
    const assembled = assembleTurnContext(
      { db: deps.db, sources: deps.sources, blobs: deps.blobs },
      {
        chatId: run.chat_id,
        branchId: run.branch_id,
        parentMessageId: run.parent_message_id,
        runIdHint: run.id,
        text: "",
        sourceRefs: frozenSourceRefs,
        sourceScopeIds: frozen.sourceScopeIds,
        sourceVersionIds: frozen.sourceVersionIds,
        attachmentRefs: frozen.attachmentRefs,
        attachmentIds: frozen.attachmentIds,
        imageSelectionsCount: frozen.imageSelections?.length ?? 0,
        connectionId,
        modelId,
        detail: effectiveDetail,
        maxOutputTokens: effectiveMaxOutputTokens,
        effort: effortSelection.effective ?? null,
        evidenceInScope:
          ((frozenSourceRefs as unknown[] | undefined)?.length ?? 0) + ((frozen.attachmentIds ?? []) as unknown[]).length > 0,
        userId,
        frozenInstructions: frozen.frozenInstructions as
          | Array<{ id: string | null; kind: "instruction" | "pin" | "memory"; text: string }>
          | undefined,
        behavioralPolicyText,
      },
    );
    // History-only assembly: strip the synthetic empty user draft appended by assembleRequest
    // when text === "" so the model receives the clean prior ancestry, the visible partial prefix
    // once, and the continuation instruction.
    const historyWithoutEmptyDraft = assembled.messages.filter(
      (m, idx) =>
        !(
          idx === assembled.messages.length - 1 &&
          m.role === "user" &&
          m.parts.length === 1 &&
          m.parts[0]?.kind === "text" &&
          m.parts[0].text === ""
        ),
    );
    initialMessages = [
      ...historyWithoutEmptyDraft,
      { role: "assistant", parts: [{ kind: "text", text: frozen.prefix }] },
      { role: "user", parts: [{ kind: "text", text: "Continue exactly where the previous answer stopped. Do not repeat text already written." }] },
    ];
  } else {
    const assembled = assembleTurnContext(
      { db: deps.db, sources: deps.sources, blobs: deps.blobs },
      {
        chatId: run.chat_id,
        branchId: run.branch_id,
        parentMessageId: run.parent_message_id,
        runIdHint: run.id,
        text: frozen.text ?? "",
        sourceRefs: frozenSourceRefs,
        sourceScopeIds: frozen.sourceScopeIds,
        sourceVersionIds: frozen.sourceVersionIds,
        attachmentRefs: frozen.attachmentRefs,
        attachmentIds: frozen.attachmentIds,
        imageSelectionsCount: frozen.imageSelections?.length ?? 0,
        connectionId,
        modelId,
        detail: effectiveDetail,
        maxOutputTokens: effectiveMaxOutputTokens,
        effort: effortSelection.effective ?? null,
        evidenceInScope:
          ((frozenSourceRefs as unknown[] | undefined)?.length ?? 0) + ((frozen.attachmentIds ?? []) as unknown[]).length > 0,
        userId,
        frozenInstructions: frozen.frozenInstructions as
          | Array<{ id: string | null; kind: "instruction" | "pin" | "memory"; text: string }>
          | undefined,
        mcpSelection: frozen.mcpSelection as
          | { mode: "default" | "none" | "selected"; servers: Array<{ serverId: string; selectedToolNames?: string[] }> }
          | undefined,
        mcpServerNames: Object.fromEntries(
          deps.mcp.listConfigs().map((c) => [c.id, c.name]),
        ) as Record<string, string>,
        behavioralPolicyText,
      },
    );
    initialMessages = assembled.messages;
  }

  // Materialize frozen Stage 2 image region selections: crop strictly to the
  // authorized pixel bounding box (and mask out unselected pixels for irregular
  // shapes) so pixels outside the selection never leak on crop-only requests.
  if (Array.isArray(frozen.imageSelections) && frozen.imageSelections.length > 0 && deps.blobs) {
    const selectionParts: ContentPart[] = [];
    const emittedOverviews = new Set<string>();
    for (const sel of frozen.imageSelections) {
      const srcBytes = deps.blobs.get(sel.blobRef);
      if (!srcBytes) continue;
      if (sel.delivery === "full" || sel.delivery === "crop_and_overview") {
        if (!emittedOverviews.has(sel.revisionId)) {
          emittedOverviews.add(sel.revisionId);
          selectionParts.push({ kind: "text", text: `[Image overview · revision ${sel.revisionId}]` });
          selectionParts.push({ kind: "image", data: Buffer.from(srcBytes).toString("base64"), mediaType: "image/png" });
        }
      }
      if (sel.delivery !== "full") {
        const maskBytes = sel.maskBlobRef ? deps.blobs.get(sel.maskBlobRef) : null;
        const cropped = await cropRegionPng(srcBytes, sel.bbox, maskBytes);
        const labelText = sel.note
          ? `[Selected region ${sel.label} (${cropped.box.x},${cropped.box.y} ${cropped.box.width}x${cropped.box.height}): ${sel.note}]`
          : `[Selected region ${sel.label} (${cropped.box.x},${cropped.box.y} ${cropped.box.width}x${cropped.box.height})]`;
        selectionParts.push({ kind: "text", text: labelText });
        selectionParts.push({ kind: "image", data: cropped.png.toString("base64"), mediaType: "image/png" });
      }
    }
    if (selectionParts.length > 0) {
      let lastUserIdx = -1;
      for (let i = initialMessages.length - 1; i >= 0; i--) {
        if (initialMessages[i]!.role === "user") {
          lastUserIdx = i;
          break;
        }
      }
      if (lastUserIdx >= 0) {
        const target = initialMessages[lastUserIdx]!;
        initialMessages[lastUserIdx] = { ...target, parts: [...target.parts, ...selectionParts] };
      } else {
        initialMessages.push({ role: "user", parts: selectionParts });
      }
    }
  }

  const chatRow = deps.db.prepare("SELECT project_id FROM chats WHERE id = ?").get(run.chat_id) as { project_id: string | null } | undefined;
  const projectId = chatRow?.project_id ?? null;

  // Delegation policy: off by default; never advertise when maxModelCalls <= 1 (unaffordable).
  const delegationRequested = frozen.subagents?.enabled === true;
  const delegationAffordable = budget.maxModelCalls >= 2;
  const delegationEnabled = delegationRequested && delegationAffordable;
  // Re-check live owner ceiling & revocation at dispatch time (§2.2).
  const liveOwnerSettings = deps.db
    .prepare("SELECT subagents_json FROM settings WHERE user_id = ?")
    .get(userId) as { subagents_json: string | null } | undefined;
  const liveOwnerSub = liveOwnerSettings?.subagents_json
    ? (JSON.parse(liveOwnerSettings.subagents_json) as { maxChildren?: number; crossProviderConsent?: boolean })
    : {};
  const liveOwnerCap = Math.min(2, Math.max(1, liveOwnerSub.maxChildren ?? 2));
  const maxChildren = Math.min(liveOwnerCap, Math.max(1, frozen.subagents?.maxChildren ?? liveOwnerCap));

  // Resolve optional child model/adapter and independent child effort (§2.2).
  const subagentConfig = resolveSubagentConfig({
    deps,
    repo,
    parentAdapter: adapter,
    chatId: run.chat_id,
    parentConnectionId: connectionId,
    acceptedConnectionRevision: acceptedRevision,
    parentKind: kind,
    parentModelId: modelId,
    parentEffort: effortSelection,
    detail: (frozen.detail as "adaptive" | "brief" | "standard" | "comprehensive") ?? "adaptive",
    maxOutputTokens: frozen.maxOutputTokens ?? 4096,
    frozenSubagents: frozen.subagents,
    liveCrossProviderConsent: liveOwnerSub.crossProviderConsent === true,
    delegationEnabled,
    maxChildren,
  });

  // Single authorized tool enumeration for this turn.
  // When liveTools === false (e.g. Compare), omit external MCP tools completely.
  // One resolver, two directions of time (§review round 3 item 2): the
  // accepted selection is the immutable ceiling for THIS job; live grants
  // inside it decide what is actually offered now.
  // - acceptedTools === [] → no external tools (explicit empty selection).
  // - acceptedTools === null → legacy row: resolution fails closed per-call
  //   (enumeration denies everything; no widening is possible).
  // - otherwise → intersect live enumeration with the accepted names.
  const acceptedToolCeiling: string[] | null = frozen.acceptedTools ?? null;
  const toolsDeniedByCeiling = acceptedToolCeiling !== null && acceptedToolCeiling.length === 0;
  // §R02: accepted grant identities (null = legacy row; fail closed).
  type AcceptedBinding = { grantId: string; scope?: string; scopeId?: string | null; serverId: string; toolName: string; alias: string; wireAlias?: string };
  const acceptedBindings: AcceptedBinding[] | null =
    Array.isArray(frozen.acceptedToolBindings)
      ? frozen.acceptedToolBindings.map((b) => ({ grantId: b.grantId, scope: b.scope, scopeId: b.scopeId, serverId: b.serverId, toolName: b.toolName, alias: b.alias, wireAlias: b.wireAlias }))
      : null;
  // Built-in source tools (audit Edit 1.2): offered whenever the turn
  // froze authorized source refs. Frozen pairs are strictly
  // (sourceId, versionId) — the execution path has already failed closed
  // on legacy shapes before this point.
  const frozenSourcePairs = (frozenSourceRefs ?? []) as Array<{ sourceId?: unknown; versionId?: unknown }>;
  const sourcesInScope =
    frozenSourcePairs.length > 0 &&
    frozenSourcePairs.every((r) => typeof r.sourceId === "string" && typeof r.versionId === "string");
  // Files backing the built-in source tools: materialized ONCE per turn
  // from the frozen snapshots (already liveness-checked at acceptance).
  // Empty when no sources are in scope. Receipts gathered by source reads
  // in this turn (per-turn state; investigation keeps its own).
  const sourceToolFiles: MaterialFile[] = sourcesInScope ? materializeSourceFiles(deps.sources, frozenSourcePairs as Array<{ sourceId: string; versionId: string }>) : [];
  // Chronology for SOURCE_DIFF ordering: observed_at straight from
  // source_versions (the same ordering the store itself uses), never the
  // random UUID string comparison the tool previously used.
  const sourceVersionTimestamps = sourcesInScope
    ? deps.db
        .prepare(
          `SELECT id AS versionId, source_id AS sourceId, observed_at AS observedAt
           FROM source_versions WHERE id IN (${frozenSourcePairs.map(() => "?").join(", ")})
           ORDER BY observed_at ASC, rowid ASC`,
        )
        .all(...frozenSourcePairs.map((r) => r.versionId)) as Array<{ sourceId: string; versionId: string; observedAt: string }>
    : [];
  const sourceToolReceipts: RemoteReceipt[] = [];
  const turnTools = resolveTurnTools(
    { db: deps.db, mcp: deps.mcp },
    {
      chatId: run.chat_id,
      projectId,
      includeDelegation: delegationEnabled,
      includeExternalTools: frozen.liveTools !== false && !toolsDeniedByCeiling,
      acceptedToolNames: acceptedToolCeiling ?? [],
      acceptedToolBindings: acceptedBindings ?? [],
      sourceContext: sourcesInScope
        ? {
            db: deps.db,
            sources: deps.sources,
            sourceRefs: frozenSourceRefs as Array<{ sourceId: string; versionId: string }>,
          }
        : null,
    },
  );

  // Mark run running and emit status once before the loop.
  deps.db
    .prepare(
      "UPDATE runs SET state = 'running', state_version = state_version + 1, started_at = COALESCE(started_at, ?) WHERE id = ? AND state NOT IN ('completed','partial','failed','cancelled')",
    )
    .run(new Date().toISOString(), runId);
  repo.runs.appendEventAuto(runId, "status", { state: "running", stateVersion: repo.runs.getRun(runId)?.state_version ?? 1 });

  // Resource dependencies bound to every chat round (§rounds): each
  // attachment/source whose bytes the prepared context carries. The
  // reservation transaction re-validates them before EVERY dispatch, so a
  // deletion during the first provider call stops the post-tool round from
  // replaying withdrawn bytes.
  const chatResourceDeps: Array<{ kind: "attachment"; id: string } | { kind: "source"; id: string }> = [
    ...((frozen.attachmentIds ?? []) as string[]).map((id: string) => ({ kind: "attachment" as const, id })),
    ...((frozen.attachmentRefs ?? []) as Array<{ attachmentId: string }>).map((r) => ({ kind: "attachment" as const, id: r.attachmentId })),
    ...((frozenSourceRefs ?? []) as Array<{ sourceId: string }>).map((r) => ({ kind: "source" as const, id: r.sourceId })),
    // A crop suppresses parent DELIVERY, never its authorization dependency
    // (§derived): the parent attachment must stay live for the selected
    // region to remain authorized.
    ...((frozen.imageSelections ?? []) as Array<{ parentAttachmentId?: string | null }>)
      .map((sel) => sel.parentAttachmentId)
      .filter((id): id is string => typeof id === "string" && id.length > 0)
      .map((id: string) => ({ kind: "attachment" as const, id })),
  ];
  // Known context window for the final-payload fit rule (§window).
  let chatWindowTokens: number | null = null;
  {
    const mRow = deps.db
      .prepare("SELECT context_tokens FROM models WHERE connection_id = ? AND model_id = ?")
      .get(connectionId, modelId) as { context_tokens: number | null } | undefined;
    chatWindowTokens = mRow?.context_tokens ?? null;
  }
  const convo: PortableMessage[] = [...initialMessages];
  let childCount = 0;
  let rejectionCount = 0;

  for (;;) {
    const currentRun = repo.runs.getRun(runId);
    if (!currentRun || ["cancelled", "failed", "completed", "partial"].includes(currentRun.state) || signal.aborted) {
      finalStatus = "cancelled";
      break;
    }

    // C2: recheck before EVERY outbound request, not only the first — a
    // disable or reconfiguration mid-run must stop the next round from
    // reaching the revoked destination.
    const midRejection = recheck(
      connectionId ? (repo.catalog.getConnection(connectionId) as Record<string, unknown> | null) : null,
    );
    if (midRejection) {
      finalStatus = "partial";
      runError = midRejection;
      break;
    }

    const roundReq: DispatchRequest = {
      // Internal correlation IDs stop here: providers never see messageId
      // (contracts comment obligation, round-4 review P2).
      messages: convo.map(({ messageId: _internal, ...rest }) => rest),
      tools: turnTools.tools,
      model: modelId,
      effortSelection,
      detail: effectiveDetail,
      maxOutputTokens: effectiveMaxOutputTokens,
      temperature: frozen.temperature ?? undefined,
      topP: frozen.topP ?? undefined,
      // Keep the routing hint stable across follow-ups without sending internal IDs.
      promptCacheKey: createHash("sha256")
        .update(JSON.stringify(["noesis-v1", userId, connectionId, modelId, run.chat_id ?? run.id]))
        .digest("hex"),
    };

    // NO pre-loop historic-revocation veto (§review round 3 item 2): the
    // accepted ceiling decides what THIS job may use; the per-call gate
    // (mcp.authorizeCall) checks the CURRENT positive grant immediately
    // before each SDK effect. A historic revoked row never blacklists a
    // fresh, separately authorized call — revoke-then-re-grant works both
    // within a job and across jobs.

    const round = await dispatchPrepared(deps.db, prepareRequest({
      request: roundReq,
      executingRunId: runId,
      connectionId,
      modelId,
      acceptedConnectionRevision: acceptedRevision ?? null,
      resourceDeps: chatResourceDeps,
      windowTokens: chatWindowTokens ?? null,
    }), {
      userId,
      adapter,
      signal: composedSignal,
      lease,
      onDelta: (delta) => {
        fullText += delta;
        deltaCoalescer.push(delta);
      },
    });

    if (round.leaseLost) {
      // Lost lease: abort immediately without touching terminal state or message.
      // Discard NOW, not in finally — the 100 ms coalescer timer could fire
      // between this point and cleanup and flush stale text into the run the
      // new owner is writing.
      leaseLost = true;
      deltaCoalescer.discard();
      return;
    }

    if (round.usage) {
      // Absent counters accumulate as absent (unknown), never as zero —
      // the run total is complete only if every round's receipt was.
      totalUsage = totalUsage
        ? {
            ...(round.usage.inputTokens != null || totalUsage.inputTokens != null
              ? { inputTokens: (totalUsage.inputTokens ?? 0) + (round.usage.inputTokens ?? 0) }
              : {}),
            ...(round.usage.outputTokens != null || totalUsage.outputTokens != null
              ? { outputTokens: (totalUsage.outputTokens ?? 0) + (round.usage.outputTokens ?? 0) }
              : {}),
            reasoningTokens: (totalUsage.reasoningTokens ?? 0) + (round.usage.reasoningTokens ?? 0),
            cachedInputTokens: (totalUsage.cachedInputTokens ?? 0) + (round.usage.cachedInputTokens ?? 0),
            cost: round.usage.cost ?? totalUsage.cost ?? null,
          }
        : round.usage;
    }

    if (round.finishReason && round.finishReason !== "unknown") {
      lastFinishReason = round.finishReason;
    }

    // Reasoning trace (audit Edit 1.4.2): persist a bounded summary so the
    // run details show HOW elevated effort deliberated. Only the first
    // round's trace is recorded — follow-up tool rounds re-deliberate the
    // same grounding, and the durable record would drown in duplication.
    if (round.reasoningText && !reasoningPersisted) {
      reasoningPersisted = true;
      repo.runs.appendEventAuto(runId, "reasoning.trace", {
        messageId: assistantMessageId,
        chars: round.reasoningText.length,
        excerpt: round.reasoningText.slice(0, 8_000),
      });
    }

    if (round.budgetExhausted) {
      // Budget exhausted before completing another round: partial, never falsely complete.
      finalStatus = "partial";
      runError = round.error ?? "Budget exhausted";
      break;
    }

    const afterRun = repo.runs.getRun(runId);
    // A revoked destination (disabled, reconfigured, or a legacy row without
    // an accepted revision) is NOT a user cancellation: settle partial with
    // the recoverable explanation instead of "cancelled".
    if (!round.ok && round.finishReason === "connection_unauthorized") {
      finalStatus = "partial";
      runError = round.error ?? "Destination no longer authorized for this turn";
      break;
    }

    if (signal.reason === "lease_lost") {
      // Lease lost between rounds: same discard-now rule as above.
      leaseLost = true;
      deltaCoalescer.discard();
    }
    if (round.aborted || signal.aborted || !afterRun || afterRun.state === "cancelled") {
      finalStatus = "cancelled";
      break;
    }

    if (!round.ok) {
      finalStatus = "failed";
      runError = round.error ?? "Provider dispatch failed";
      break;
    }

    rejectionCount += round.rejectedToolCalls.length;

    if (round.toolCalls.length === 0) {
      // Only text produced by this run counts. convo also contains earlier turns.
      if (rejectionCount > 0 && !fullText.trim()) {
        finalStatus = "partial";
        runError = `Provider tool call rejected by protocol validation (${rejectionCount} call${rejectionCount === 1 ? "" : "s"} rejected; no usable output).`;
        break;
      }
      // G: a terminal response with NO usable output from this run is not a
      // successful answer. Empty stop, refusal-only deltas and content
      // filtering all land here: settle partial with a safe explanation
      // instead of a blank complete row. Legitimate continuations (tool
      // rounds already produced output) are unaffected.
      if (!fullText.trim() && rejectionCount === 0) {
        finalStatus = "partial";
        runError =
          round.finishReason === "content_filter"
            ? "Provider content filter blocked the response; no usable output from this turn"
            : `Provider returned no usable output (finish: ${round.finishReason ?? "unknown"})`;
        break;
      }
      finalStatus = round.finishReason === "stop" ? "complete" : "partial";
      break;
    }

    // Persist assistant tool-call parts before executing tools.
    const assistantParts: Array<Record<string, unknown>> = [
      ...(round.text ? [{ kind: "text", text: round.text }] : []),
      ...round.toolCalls.map((tc) => {
        const parsed = parseToolArguments(tc.args);
        return {
          kind: "tool_call",
          id: tc.callId,
          name: tc.name,
          arguments: parsed.ok ? parsed.value : { __malformed_raw: tc.args.slice(0, 500) },
        };
      }),
    ];
    convo.push({
      role: "assistant",
      parts: assistantParts as PortableMessage["parts"],
    });
    persistMessageParts(deps.db, assistantMessageId, assistantParts);

    // Partition calls: internal subagent spawns vs external MCP tool calls.
    // Internal subagent calls are governed by model-call & child limits, NOT `maxToolReads`!
    const subagentCalls = round.toolCalls.filter((tc) => tc.name === SPAWN_SUBAGENT_TOOL);
    const externalCalls = round.toolCalls.filter((tc) => tc.name !== SPAWN_SUBAGENT_TOOL);
    const resultByCallId = new Map<string, { content: string; isError: boolean }>();

    // Execute subagent calls (up to 2 concurrently when independent calls arrive in one round).
    if (subagentCalls.length > 0) {
      const toRun: typeof subagentCalls = [];
      // The accepted child destination binding is the ONLY set this job may
      // dispatch against (§A); it is resolved once per round from the frozen
      // accepted input and re-checked against live authority per transport.
      const spawnBinding = frozen.subagents?.childBindings?.find(
        (b) =>
          // Explicit child model: bind to ITS accepted row.
          (frozen.subagents?.modelRefId && b.modelRefId === frozen.subagents.modelRefId) ||
          // No explicit child model: the same-provider default binding
          // (modelRefId "" captured at acceptance) applies.
          (!frozen.subagents?.modelRefId && b.modelRefId === ""),
      );
      for (const sc of subagentCalls) {
        if (!delegationEnabled) {
          resultByCallId.set(sc.callId, {
            content: "Subagent delegation is disabled or unaffordable for this turn.",
            isError: true,
          });
          continue;
        }
        if (childCount >= maxChildren) {
          resultByCallId.set(sc.callId, {
            content: `Subagent limit reached for this turn (max ${maxChildren}). Reconcile the findings you already have and produce the final answer.`,
            isError: true,
          });
          continue;
        }
        if (!spawnBinding) {
          // The acceptance factory guarantees a binding for every executable
          // delegation job (§A); a missing binding means a legacy shape the
          // decoder would already have failed. Decline rather than guess.
          resultByCallId.set(sc.callId, {
            content: "Subagent unavailable: no accepted child destination binding for this job.",
            isError: true,
          });
          continue;
        }
        if (spawnBinding.crossProvider) {
          const liveConsentNow = (
            deps.db.prepare("SELECT subagents_json FROM settings WHERE user_id = ?").get(userId) as { subagents_json: string | null } | undefined
          )?.subagents_json;
          const liveConsent = liveConsentNow
            ? (JSON.parse(liveConsentNow) as { crossProviderConsent?: boolean }).crossProviderConsent === true
            : false;
          if (!(spawnBinding.consentAtAcceptance && liveConsent)) {
            resultByCallId.set(sc.callId, {
              content: "Cross-provider subagent dispatch requires explicit durable owner consent in Settings → Subagents.",
              isError: true,
            });
            continue;
          }
        }
        childCount += 1;
        toRun.push(sc);
      }

      if (toRun.length > 0) {
        // Every queued iteration passed the !spawnBinding guard above.
        const binding = spawnBinding as FrozenChildBinding;
        const settled = await Promise.all(
          toRun.map((sc) =>
            executeSubagentCall({
              db: deps.db,
              mcp: deps.mcp,
              parentRunId: runId,
              rootRunId: run.root_run_id ?? runId,
              chatId: run.chat_id,
              branchId: run.branch_id,
              projectId,
              userId,
              callId: sc.callId,
              rawArgs: sc.args,
              config: subagentConfig,
              parentSignal: signal,
              lease,
              registerChildAbort: deps.registerChildAbort,
              // The task text is derived content: it inherits the parent
              // round's resource dependencies (§B) — the child must not
              // dispatch when a parent-authorized input was withdrawn.
              parentResourceDeps: chatResourceDeps,
              // The accepted binding re-checked before EVERY child transport.
              childBinding: binding,
              // Child tools are bounded by the parent's accepted ceiling.
              parentAcceptedTools: acceptedToolCeiling ?? [],
              parentAcceptedBindings: acceptedBindings ?? [],
              // §behavioral: the child executes the parent's frozen
              // methodology (instructions only; isolation preserved).
              parentBehavioralPolicy: frozen.behavioralPolicy ?? undefined,
            }),
          ),
        );
        for (const r of settled) {
          resultByCallId.set(r.callId, { content: r.content, isError: r.isError });
        }
      }
    }

    // Durable checkpoint before any side effect: a coalesced delta window
    // must not outlive a crash boundary (audit Edit 2.1).
    deltaCoalescer.flush();
    // Execute external MCP tool calls sequentially with atomic `reserveToolRead`.
    let hadMalformed = false;
    // Built-in source tools (audit Edit 1.2) run FIRST and locally: no MCP
    // transport, no grant consumption. A read charged against maxToolReads
    // like any other read; its receipt joins the run's receipt set so
    // evidence validation can verify quotes against the exact lines read.
    const sourceCalls = externalCalls.filter((ec) => SOURCE_TOOL_NAMES.includes(ec.name as never));
    const mcpCalls = externalCalls.filter((ec) => !SOURCE_TOOL_NAMES.includes(ec.name as never));
    if (sourceCalls.length > 0 && sourcesInScope) {
      const sourceCtx = {
        db: deps.db,
        sources: deps.sources,
        sourceRefs: frozenSourcePairs as Array<{ sourceId: string; versionId: string }>,
        files: sourceToolFiles,
        // Chronology for SOURCE_DIFF ordering (observed_at, not UUID order).
        versionTimestamps: sourceVersionTimestamps,
      };
      for (const sc of sourceCalls) {
        if (signal.aborted) break;
        // Charge the read against maxToolReads (same atomic accounting
        // path as MCP reads; never against external MCP grants) BEFORE
        // executing. A refused reservation leaves an error result.
        const reserve = reserveToolRead(deps.db, run.root_run_id ?? runId, lease);
        if (!reserve.ok) {
          resultByCallId.set(sc.callId, {
            content: reserve.message ?? "Tool read budget exhausted",
            isError: true,
          });
          continue;
        }
        const parsed = parseToolArguments(sc.args);
        if (!parsed.ok) {
          resultByCallId.set(sc.callId, { content: parsed.error, isError: true });
          hadMalformed = true;
          continue;
        }
        const res = executeSourceToolCall(sourceCtx, sc.name, sc.callId, parsed.value);
        resultByCallId.set(sc.callId, { content: res.content, isError: !res.ok });
        if (res.receipt) sourceToolReceipts.push(res.receipt);
        repo.runs.appendEventAuto(runId, "activity", {
          summary: `source tool ${sc.name} → ${res.ok ? "ok" : "error"}`,
          detail: { tool: sc.name, ok: res.ok },
        });
      }
    } else if (sourceCalls.length > 0) {
      for (const sc of sourceCalls) {
        resultByCallId.set(sc.callId, { content: "No sources are authorized for this turn.", isError: true });
      }
    }
    // NO historic-revocation veto here either (§review round 3 item 2):
    // each call re-checks the CURRENT positive grant inside the manager's
    // per-call gate, immediately before the SDK effect.
    // Read-only-partitioned execution (audit Edit 2.3.1): calls whose tool
    // advertises readOnlyHint run with bounded concurrency (4); stateful
    // or unhinted calls stay strictly sequential — a provider ordering
    // guarantee is never assumed for writes.
    const runOne = async (ec: PendingToolCall): Promise<void> => {
      const tr = await executeExternalToolCall({
        db: deps.db,
        mcp: deps.mcp,
        rootRunId: run.root_run_id ?? runId,
        origin: "model",
        runId,
        userId,
        callId: ec.callId,
        rawName: ec.name,
        rawArgs: ec.args,
        aliasMap: turnTools.aliasMap,
        signal: composedSignal,
        lease,
        toolCache: deps.toolResultCache,
      });
      if (tr.malformedArgs) hadMalformed = true;
      resultByCallId.set(ec.callId, { content: tr.content, isError: tr.isError });
    };
    const readonlyCalls: PendingToolCall[] = [];
    const statefulCalls: PendingToolCall[] = [];
    for (const ec of mcpCalls) {
      const entry = turnTools.aliasMap.get(ec.name);
      // The alias map stores resolved MCP entries; the descriptor's
      // annotations ride the entry when the server advertised them.
      const annotations = (entry as { annotations?: Record<string, unknown> } | undefined)?.annotations;
      if (isReadOnlyHint(annotations)) readonlyCalls.push(ec);
      else statefulCalls.push(ec);
    }
    const READONLY_CONCURRENCY = 4;
    for (let i = 0; i < readonlyCalls.length && !signal.aborted; i += READONLY_CONCURRENCY) {
      const wave = readonlyCalls.slice(i, i + READONLY_CONCURRENCY);
      await Promise.all(wave.map((ec) => runOne(ec)));
    }
    for (const ec of statefulCalls) {
      if (signal.aborted) break;
      await runOne(ec);
    }

    // Preserve exact original tool call order when appending tool results.
    // Bound optional tool output to the known context window (§rounds grow):
    // an oversized tool result must shrink with a visible truncation marker
    // so the follow-up round fits instead of silently overflowing the model
    // window. Required material stays; only the bounded result text is cut.
    // Per-part estimate: image parts count at the fixed vision estimate, so
    // a base64 image in `convo` cannot inflate the tool-output budget math
    // (or starve every tool result) by its byte length.
    const assistantMsgEstimate = estimateMessagesTokens(convo, turnTools.tools);
    const toolContentBudgetTokens =
      chatWindowTokens != null && chatWindowTokens > 0
        ? Math.max(0, Math.floor(chatWindowTokens) - assistantMsgEstimate - effectiveMaxOutputTokens - 128)
        : null;
    const boundedResults = [...resultByCallId.entries()];
    const perResultBudget =
      toolContentBudgetTokens != null && boundedResults.length > 0
        ? Math.max(64, Math.floor(toolContentBudgetTokens / boundedResults.length))
        : null;
    const toolResultMessages: PortableMessage[] = [];
    for (const tc of round.toolCalls) {
      const res = resultByCallId.get(tc.callId) ?? { content: "Tool call cancelled", isError: true };
      let content = res.content;
      if (perResultBudget != null && estimateTokens(content) > perResultBudget) {
        const maxChars = Math.max(200, perResultBudget * 4);
        content = `${content.slice(0, maxChars)}\n[tool output truncated to fit the model context window; ${content.length - maxChars} characters omitted]`;
      }
      toolResultMessages.push({
        role: "tool",
        parts: [{ kind: "tool_result", callId: tc.callId, content, isError: res.isError }],
      });
    }
    convo.push(...toolResultMessages);
    appendMessageParts(
      deps.db,
      assistantMessageId,
      toolResultMessages.flatMap((m) => m.parts as unknown as Array<Record<string, unknown>>),
    );

    if (signal.aborted) {
      finalStatus = "cancelled";
      break;
    }

    // Check if budget is already exhausted after tool cycle (cannot synthesize -> partial, never complete).
    const postToolRun = repo.runs.getRun(runId);
    if (postToolRun) {
      const postConsumed = JSON.parse(postToolRun.consumed_json) as { modelCalls: number };
      if (postConsumed.modelCalls >= budget.maxModelCalls) {
        finalStatus = "partial";
        runError = hadMalformed ? "Malformed tool arguments and model-call budget exhausted" : "Model-call budget exhausted before synthesis";
        break;
      }
    }
  }

  } finally {
    // Durable tail: no buffered delta outlives the executor (audit Edit 2.1) —
    // EXCEPT after lease loss, where buffered text must be discarded without
    // writing: the run now belongs to another worker and flushing stale
    // deltas would corrupt the new owner's event stream.
    if (leaseLost) deltaCoalescer.discard();
    else deltaCoalescer.close();
    // Clear the armed deadline on EVERY exit path — early investigation
    // return, lease loss, throw, and the normal chat tail alike. The
    // non-null form satisfies the DOM lib typing (Timeout | null); Node
    // no-ops on 0/undefined, and `deadlineTimer` is null exactly when no
    // timer was armed (maxWallClockMs = 0).
    if (deadlineTimer !== null) clearTimeout(deadlineTimer);
    // Detach the lease-loss abort listener on every exit path — { once: true
    // } only self-removes after firing; an executor that exits without an
    // abort would otherwise leak the closure (and its coalescer reference)
    // for the lifetime of the signal.
    signal.removeEventListener("abort", onLeaseLostAbort);
  }

  // The deadline aborts the same composed signal as user cancellation;
  // distinguish them honestly: user cancellation keeps "cancelled", a wall
  // clock timeout settles partial (usable prefix preserved) with a precise
  // reason.
  const deadlineHit = deadlineController.signal.aborted && !signal.aborted;
  if (deadlineHit && finalStatus !== "complete") {
    finalStatus = "partial";
    runError = runError ?? `Wall-clock time limit reached (${budget.maxWallClockMs} ms active); usable output preserved`;
  }

  const terminalState: "completed" | "partial" | "failed" | "cancelled" =
    finalStatus === "complete"
      ? "completed"
      : finalStatus === "cancelled"
        ? "cancelled"
        : finalStatus === "failed"
          ? "failed"
          : "partial";

  repo.runs.finalizeRunFenced({
    runId,
    state: terminalState,
    error: runError,
    leaseOwner: lease.owner,
    fencingGeneration: lease.fencingGeneration,
    assistantMessageId,
    finalContent: fullText,
    messageStatus: finalStatus,
    settingsPatch: {
      finishReason: lastFinishReason ?? null,
      model: modelId,
      connectionId: connectionId ?? null,
      workScope,
      effort: effortSelection.effective ?? null,
    },
    usage: totalUsage,
  });
}

function resolveSubagentConfig(params: {
  deps: ExecuteTurnDeps;
  repo: Repository;
  chatId: string;
  parentAdapter: ProviderAdapter;
  parentConnectionId: string | null;
  acceptedConnectionRevision?: number | null;
  parentKind: ConnectionKind;
  parentModelId: string;
  parentEffort: EffortSelection;
  detail: "adaptive" | "brief" | "standard" | "comprehensive";
  maxOutputTokens: number;
  frozenSubagents?: FrozenTurnInput["subagents"];
  liveCrossProviderConsent: boolean;
  delegationEnabled: boolean;
  maxChildren: number;
}): SubagentConfig {
  let adapter = params.parentAdapter;
  let connectionId = params.parentConnectionId;
  let kind: ConnectionKind = params.parentKind;
  let modelId = params.parentModelId;
  // The child dispatches against the revision accepted FOR THE CHILD. When a
  // different child connection is resolved below, its own current revision is
  // captured here; otherwise the parent's accepted revision applies (§1).
  let acceptedChildRevision = params.acceptedConnectionRevision;
  let unavailableReason: string | undefined;

  // Child destination comes ONLY from the binding frozen at acceptance (§A).
  // Live configuration may SHRINK authority (disabled/rotated/consent
  // withdrawn); it can never expand or redirect it. No live revision
  // substitution: the accepted revision must still be current at dispatch
  // (the reservation re-verifies it) — a drifted revision is a decline, not
  // a redirect to today's config.
  const acceptedBinding = params.frozenSubagents?.childBindings?.find((b) => b.modelRefId === params.frozenSubagents?.modelRefId);
  if (params.delegationEnabled && params.frozenSubagents?.modelRefId) {
    if (!acceptedBinding) {
      unavailableReason = `Configured subagent model reference "${params.frozenSubagents.modelRefId}" was not resolvable at acceptance; no child destination was bound.`;
    } else {
      // Consent may only shrink: cross-provider requires consent at acceptance AND now.
      const consentedNow = !acceptedBinding.crossProvider
        || (acceptedBinding.consentAtAcceptance && params.liveCrossProviderConsent);
      if (!consentedNow) {
        unavailableReason = "Cross-provider subagent dispatch requires explicit durable owner consent in Settings → Subagents.";
      } else {
        const childConn = params.repo.catalog.getConnection(acceptedBinding.connectionId) as Record<string, unknown> | null;
        if (!childConn || childConn["enabled"] === 0) {
          unavailableReason = "Configured subagent connection is disabled or unavailable.";
        } else {
          kind = acceptedBinding.protocol as ConnectionKind;
          const childKey = childConn["secret_ref"] ? params.deps.vault.decrypt(String(childConn["secret_ref"])) : undefined;
          adapter = createAdapter(kind, { baseUrl: String(childConn["base_url"]), apiKey: childKey }, params.chatId);
          connectionId = acceptedBinding.connectionId;
          modelId = acceptedBinding.modelId;
          acceptedChildRevision = acceptedBinding.connectionConfigRevision;
        }
      }
    }
  }

  // Independently resolve child effort against the child's own catalog capability & protocol (§2.2).
  let childEffortSelection = params.parentEffort;
  let childMaxOut = params.maxOutputTokens;
  if (params.delegationEnabled && !unavailableReason) {
    const requestedChildEffort = (params.frozenSubagents?.effort ?? params.parentEffort.requested ?? "auto") as EffortRequest;
    const childEffortRes = resolveModelEffort({
      db: params.deps.db,
      connectionId,
      modelId,
      connectionKind: kind,
      requestedEffort: requestedChildEffort,
      detail: params.detail,
      workScope: "chat",
      responseAllowance: params.maxOutputTokens,
    });
    if (!childEffortRes.ok) {
      unavailableReason = `Child model "${modelId}" cannot satisfy effort "${requestedChildEffort}": ${childEffortRes.message}`;
    } else {
      childEffortSelection = childEffortRes.selection;
      childMaxOut = childEffortRes.maxOutputTokens;
    }
  }

  return {
    enabled: params.delegationEnabled,
    maxChildren: params.maxChildren,
    adapter,
    connectionId,
    connectionConfigRevision: acceptedChildRevision,
    modelId,
    effortSelection: childEffortSelection,
    detail: params.detail,
    maxOutputTokens: childMaxOut,
    windowTokens: (() => {
      const row = params.deps.db
        .prepare("SELECT context_tokens FROM models WHERE connection_id = ? AND model_id = ?")
        .get(connectionId, modelId) as { context_tokens: number | null } | undefined;
      return row?.context_tokens ?? null;
    })(),
    allowedReadTools: params.frozenSubagents?.allowedReadTools ?? [],
    unavailableReason,
  };
}

function persistMessageParts(db: Database.Database, messageId: string, parts: Array<Record<string, unknown>>): void {
  db.prepare("UPDATE messages SET parts_json = ? WHERE id = ?").run(JSON.stringify(parts), messageId);
}

function appendMessageParts(db: Database.Database, messageId: string, extra: Array<Record<string, unknown>>): void {
  if (extra.length === 0) return;
  const row = db.prepare("SELECT parts_json FROM messages WHERE id = ?").get(messageId) as { parts_json: string | null } | undefined;
  const existing = row?.parts_json ? (JSON.parse(row.parts_json) as Array<Record<string, unknown>>) : [];
  persistMessageParts(db, messageId, [...existing, ...extra]);
}
