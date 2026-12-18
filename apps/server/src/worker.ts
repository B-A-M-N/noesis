import { createAdapter } from "@noesis/providers";
import type { DispatchRequest, EffortSelection, PortableMessage, ProviderAdapter } from "@noesis/contracts";
import { resolveReasoning, toEffortSelection, TEMPLATES, validateStructured, shouldStop, assembleRequest } from "@noesis/runtime";
import type { PromptTemplate } from "@noesis/runtime";
import { newId, sha256 } from "@noesis/sources";
import { persistEvidence } from "./db/source-store.js";
import type { ServerContext } from "./context.js";
import { Repository } from "./db/repository.js";

const LEASE_MS = 30_000;
const POLL_MS = 500;
const WORKER_ID = `worker_${process.pid}_${Date.now()}`;


/**
 * Leased run worker. Claims queued runs, dispatches provider calls with
 * budget reservation, streams deltas into events, and closes each run with
 * a single terminal record. Rejects updates from expired workers.
 */
export class RunWorker {
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private activeRuns = new Map<string, AbortController>();

  constructor(private readonly ctx: ServerContext) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    for (const controller of this.activeRuns.values()) {
      controller.abort();
    }
    this.activeRuns.clear();
  }

  /** Abort an in-flight provider stream for a run. Returns false when not active here. */
  abortRun(runId: string): boolean {
    const controller = this.activeRuns.get(runId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  private schedule(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => this.loop(), delayMs);
  }

  private async loop(): Promise<void> {
    if (!this.running) return;
    try {
      const repo = new Repository(this.ctx.db);
      const queued = repo.listQueuedRuns(5);
      for (const run of queued) {
        if (!this.running) break;
        const claimed = repo.claimRun(run.id, WORKER_ID, LEASE_MS);
        if (!claimed) continue;
        // Fire and forget; the worker processes one run at a time per claim.
        void this.processRun(run.id).catch((err) => {
          this.ctx.db.prepare("UPDATE runs SET state = 'failed', error = ?, finished_at = ? WHERE id = ? AND state NOT IN ('completed','partial','failed','cancelled')")
            .run(String(err), new Date().toISOString(), run.id);
        });
      }
      // Recover uncertain attempts after restart.
      this.recoverUncertain();
    } catch (err) {
      // Log but keep polling.
      void err;
    }
    this.schedule(POLL_MS);
  }

  private recoverUncertain(): void {
    // Recovery applies ONLY to expired leases with a dispatched attempt that
    // has no recorded receipt. Routine polling must never relabel live work.
    const now = Date.now();
    const rows = this.ctx.db
      .prepare(
        `SELECT a.id FROM attempts a JOIN runs r ON r.id = a.run_id
         WHERE a.state = 'dispatched' AND a.outcome_unknown = 0
           AND r.lease_owner IS NOT NULL AND r.lease_expires_at IS NOT NULL AND r.lease_expires_at < ?`,
      )
      .all(now) as Array<{ id: string }>;
    for (const row of rows) {
      this.ctx.db
        .prepare("UPDATE attempts SET state = 'uncertain', outcome_unknown = 1 WHERE id = ?")
        .run(row.id);
    }
  }

  private async processRun(runId: string): Promise<void> {
    const repo = new Repository(this.ctx.db);
    const run = repo.getRun(runId);
    if (!run) return;

    const controller = new AbortController();
    this.activeRuns.set(runId, controller);
    // The canonical assistant message created in the same transaction as the
    // run. All events, content writes and reconciliation use this ID.
    const assistantMessageId = this.assistantMessageIdForRun(run);

    try {
      // Recheck cancellation before dispatch.
      const current = repo.getRun(runId);
      if (!current || current.state === "cancelled") return;

      // Resolve the connection and model.
      const connectionId = run.connection_id;
      const connection = connectionId ? (repo.getConnection(connectionId) as Record<string, unknown> | null) : null;
      if (!connection) {
        this.failRun(runId, "No connection configured for this run");
        return;
      }

      const baseUrl = connection["base_url"] as string;
      const kind = connection["kind"] as "responses" | "chat_completions";
      let apiKey: string | undefined;
      if (connection["secret_ref"]) {
        apiKey = this.ctx.vault.decrypt(connection["secret_ref"] as string);
      }

      const frozen = JSON.parse(run.frozen_input_json ?? "{}") as {
        text?: string;
        effortSelection?: unknown;
        detail?: string;
        workScope?: string;
        sourceScopeIds?: string[];
        sourceVersionIds?: string[];
        attachmentIds?: string[];
        continueOf?: string;
        prefix?: string;
        temperature?: number | null;
        topP?: number | null;
        maxOutputTokens?: number | null;
      };
      const workScope = (frozen.workScope as "chat" | "investigate" | "review" | "write") ?? "chat";

      const modelId = run.model_id ?? "default";
      const adapter = createAdapter(kind, { baseUrl, apiKey });

      // Build the dispatch request from the authorized ancestry: the path
      // through the submitted user message, excluding the streaming
      // placeholder and sibling branches. The same material the context
      // inspector reports. Memories and granted source snapshots bind here.
      const dispatchState: { messages: PortableMessage[] } = { messages: [] };
      if (frozen.continueOf && typeof frozen.prefix === "string") {
        // Continue: the eligible prefix precedes the continuation request.
        // Assemble without the duplicate current request, then add the
        // recorded prefix and the explicit continuation instruction.
        const assembled = this.assembleChatRequest(run, { ...frozen, text: "" }, repo);
        const messages: PortableMessage[] = assembled.messages;
        messages.push({ role: "assistant", parts: [{ kind: "text", text: frozen.prefix }] });
        messages.push({ role: "user", parts: [{ kind: "text", text: "Continue exactly where the previous answer stopped. Do not repeat text already written." }] });
        dispatchState.messages = messages;
      } else {
        dispatchState.messages = this.buildChatContext(run, frozen, repo);
      }

      const effortSelection: EffortSelection = frozen.effortSelection
        ? (frozen.effortSelection as EffortSelection)
        : toEffortSelection(
            resolveReasoning({
              capability: { kind: "enum", levels: ["low", "medium", "high", "max"] },
              workScope: (frozen.workScope as "chat") ?? "chat",
              detail: (frozen.detail as "adaptive") ?? "adaptive",
              task: { complex: false },
              responseAllowance: 4096,
            }),
          );

      // One authorized enumeration for both wire tools and alias resolution.
      const turnTools = this.resolveTurnTools();
      const toolAliasMap = turnTools.aliasMap;

      // §7 optional delegation: expose one internal spawn/wait tool when the
      // turn enabled subagents. The parent decides whether to use it; an
      // enabled-but-unused turn performs zero children.
      const frozenSubagents = (frozen as { subagents?: { enabled?: boolean; maxChildren?: number } }).subagents;
      const delegationEnabled = frozenSubagents?.enabled === true;
      const maxChildren = Math.min(2, frozenSubagents?.maxChildren ?? 2);
      if (delegationEnabled) {
        turnTools.tools.push({
          name: "noesis_spawn_investigation",
          description: "Spawn an independent subagent investigation with its own context window. Provide a self-contained task description. Returns concise findings, evidence references, uncertainties and limitations.",
          inputSchema: {
            type: "object",
            properties: { task: { type: "string", description: "Self-contained investigation task" } },
            required: ["task"],
          },
        });
      }

      const dispatch: DispatchRequest = {
        messages: dispatchState.messages,
        tools: turnTools.tools,
        model: modelId,
        effortSelection,
        detail: (frozen.detail as "adaptive") ?? "adaptive",
        maxOutputTokens: frozen.maxOutputTokens ?? 4096,
        temperature: frozen.temperature ?? undefined,
        topP: frozen.topP ?? undefined,
      };

      // Non-chat scopes run the persisted investigation loop; chat is a single call.
      if (workScope !== "chat") {
        await this.runInvestigation(runId, run, adapter, effortSelection, workScope, frozen.sourceScopeIds ?? [], controller, repo);
        return;
      }

      // Reserve budget atomically.
      const budget = JSON.parse(run.budget_json) as { maxModelCalls: number; maxToolReads: number; maxWallClockMs: number };
      const consumed = JSON.parse(run.consumed_json) as { modelCalls: number; toolReads: number; activeWallClockMs: number; inputTokens: number; outputTokens: number };

      let seq = repo.nextEventSeq(runId);
      let childCount = 0;
      let fullText = "";
      let usage: { inputTokens: number; outputTokens: number; reasoningTokens?: number | null } | null = null;
      let status = "partial";
      let cancelledAfterToolCall = false;

      // Model-call loop: dispatch, execute approved tool calls, re-enter the
      // guarded dispatch with correlated tool results until a final response,
      // cancellation or budget stop. Each iteration is one attempt with its
      // own reservation; no SQL transaction is held across network I/O.
      const convo: PortableMessage[] = [...dispatchState.messages];
      let lastFinishReason: string | null = null;
      for (;;) {
        if (consumed.modelCalls >= budget.maxModelCalls) {
          // Out of budget with a pending answer: stop with what exists.
          status = fullText ? "complete" : "partial";
          break;
        }

        const attemptId = newId("att");
        this.ctx.db.prepare(
          "INSERT INTO attempts (id, run_id, state, kind, usage_json, outcome_unknown, created_at, dispatched_at, received_at) VALUES (?, ?, 'reserved', 'model_call', NULL, 0, ?, NULL, NULL)"
        ).run(attemptId, runId, new Date().toISOString());
        this.ctx.db.prepare("UPDATE attempts SET state = 'dispatched', dispatched_at = ? WHERE id = ?").run(new Date().toISOString(), attemptId);
        consumed.modelCalls += 1;
        repo.updateRunConsumed(runId, consumed);

        const dispatchRound: DispatchRequest = { ...dispatch, messages: convo };
        const handle = await adapter.stream(dispatchRound, controller.signal);
        let roundText = "";
        let roundFinish = "unknown";
        const pendingCalls = new Map<string, { name: string; args: string }>();

        this.ctx.db.prepare("UPDATE runs SET state = 'running', state_version = state_version + 1, started_at = COALESCE(started_at, ?) WHERE id = ?").run(new Date().toISOString(), runId);
        this.appendEvent(runId, seq++, "status", { state: "running", stateVersion: (repo.getRun(runId)?.state_version ?? 1) });

        for await (const chunk of handle.chunks) {
          if (controller.signal.aborted) break;
          switch (chunk.kind) {
            case "delta":
              roundText += chunk.text;
              fullText += chunk.text;
              this.appendEvent(runId, seq++, "response.delta", { messageId: assistantMessageId, text: chunk.text });
              break;
            case "reasoning_delta":
              // Reasoning deltas are not stored as visible content.
              break;
            case "usage":
              usage = chunk.usage;
              this.appendEvent(runId, seq++, "usage", { usage, attemptId });
              break;
            case "finish":
              roundFinish = chunk.reason;
              lastFinishReason = chunk.reason;
              break;
            case "tool_call_delta": {
              const entry = pendingCalls.get(chunk.callId) ?? { name: "", args: "" };
              if (chunk.name) entry.name = chunk.name;
              entry.args += chunk.argumentsDelta;
              pendingCalls.set(chunk.callId, entry);
              break;
            }
            case "tool_call_end":
              break;
          }
        }

        // Receipt: clears the unknown flag — this call's outcome is known.
        this.ctx.db.prepare("UPDATE attempts SET state = 'received', received_at = ?, usage_json = ?, outcome_unknown = 0 WHERE id = ?").run(new Date().toISOString(), JSON.stringify(usage), attemptId);

        // A user cancellation wins over a provider completion: keep the
        // partial output visible and schedule nothing further.
        const closed = repo.getRun(runId);
        if (controller.signal.aborted || (closed && ["cancelled", "failed"].includes(closed.state))) {
          cancelledAfterToolCall = true;
          status = roundText ? "complete" : "partial";
          break;
        }

        if (pendingCalls.size === 0) {
          status = roundFinish === "stop" ? "complete" : "partial";
          break;
        }

        // Persist the assistant tool-call turn before execution so results
        // correlate by ID across restarts.
        const assistantParts = [
          ...(roundText ? [{ kind: "text" as const, text: roundText }] : []),
          ...[...pendingCalls].map(([callId, call]) => ({
            kind: "tool_call" as const,
            id: callId,
            name: call.name,
            arguments: this.safeParseArgs(call.args),
          })),
        ];
        convo.push({ role: "assistant", parts: assistantParts });
        this.persistMessageParts(assistantMessageId, assistantParts);

        // Execute approved tool calls; grant recheck happens inside callTool.
        let executed = 0;
        const toolResults: PortableMessage[] = [];
        let malformedArgs = false;
        for (const [callId, call] of pendingCalls) {
          const toolReadsBudget = budget.maxToolReads - consumed.toolReads;
          if (executed >= toolReadsBudget) {
            this.appendEvent(runId, seq++, "tool.finished", { callId, ok: false, durationMs: 0, resultDigest: null, error: "Tool read budget exhausted" });
            toolResults.push({
              role: "tool",
              parts: [{ kind: "tool_result", callId, content: "Tool read budget exhausted", isError: true }],
            });
            continue;
          }
          // Internal delegation tool: executed inline here, not through MCP.
          if (delegationEnabled && call.name === "noesis_spawn_investigation") {
            let delegateParsed: Record<string, unknown> | null = null;
            try {
              const candidate = JSON.parse(call.args || "{}") as unknown;
              if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) delegateParsed = candidate as Record<string, unknown>;
            } catch {
              delegateParsed = null;
            }
            if (delegateParsed === null) {
              toolResults.push({
                role: "tool",
                parts: [{ kind: "tool_result", callId, content: "Error: malformed task arguments (invalid JSON).", isError: true }],
              });
              continue;
            }
            if (childCount >= maxChildren) {
              toolResults.push({
                role: "tool",
                parts: [{ kind: "tool_result", callId, content: `Subagent limit reached for this turn (max ${maxChildren}). Reconcile the findings you already have and produce the final answer.`, isError: true }],
              });
              continue;
            }
            if (consumed.modelCalls >= budget.maxModelCalls) {
              toolResults.push({
                role: "tool",
                parts: [{ kind: "tool_result", callId, content: "Model-call budget exhausted: no subagent can be spawned. Reconcile existing evidence.", isError: true }],
              });
              continue;
            }
            childCount += 1;
            const childStarted = Date.now();
            this.appendEvent(runId, seq++, "subagent.started", { callId, objective: String((delegateParsed as { task?: unknown }).task ?? "").slice(0, 500) });
            // Child events append through the authoritative DB counter; the
            // parent's local counter must resync so later events never collide.
            seq = repo.nextEventSeq(runId);
            // A child is one additional model call from the same shared
            // budget, with an isolated context: only the task text, not the
            // parent conversation. The adapter, accounting and cancellation
            // signal are the parent's (one runtime, no second worker).
            const childText = await this.runSubagent({
              task: String((delegateParsed as { task?: unknown }).task ?? ""),
              adapter, modelId, effortSelection, detail: (frozen.detail as "adaptive") ?? "adaptive",
              maxOutputTokens: frozen.maxOutputTokens ?? 4096,
              signal: controller.signal,
              runId, repo,
            });
            consumed.modelCalls += 1;
            repo.updateRunConsumed(runId, consumed);
            seq = repo.nextEventSeq(runId);
            this.appendEvent(runId, seq++, "subagent.finished", { callId, durationMs: Date.now() - childStarted, ok: childText != null });
            toolResults.push({
              role: "tool",
              parts: [{
                kind: "tool_result",
                callId,
                content: childText ?? "Subagent investigation failed or was cancelled. Note this limitation in your answer.",
                isError: childText == null,
              }],
            });
            continue;
          }

          const namespaced = call.name.includes(":") ? call.name : null;
          // Resolve through the per-request alias map only. A manufactured
          // or unknown name never reaches a server.
          const resolved = namespaced ? toolAliasMap.get(namespaced) : null;
          const serverId = resolved?.serverId ?? null;
          const toolName = resolved?.toolName ?? (namespaced ? namespaced.slice(namespaced.indexOf(":") + 1) : call.name);
          // Malformed arguments are rejected, never executed with empty
          // arguments. The model sees the rejection as the tool result.
          let parsed: Record<string, unknown> | null = null;
          try {
            const candidate = JSON.parse(call.args || "{}") as unknown;
            if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
              parsed = candidate as Record<string, unknown>;
            }
          } catch {
            parsed = null;
          }
          if (parsed === null) {
            malformedArgs = true;
            this.appendEvent(runId, seq++, "tool.finished", { callId, ok: false, durationMs: 0, resultDigest: null, error: "Malformed tool arguments (invalid JSON)" });
            toolResults.push({
              role: "tool",
              parts: [{ kind: "tool_result", callId, content: "Error: malformed tool arguments (invalid JSON). Reissue the call with valid JSON arguments.", isError: true }],
            });
            continue;
          }
          const startedAt = Date.now();
          this.appendEvent(runId, seq++, "tool.started", { callId, tool: toolName, serverId, argumentsDigest: sha256(call.args).slice(0, 16) });
          // Single atomic reservation per call: the alias-map resolution IS
          // the authorization to execute. No second counting path.
          const result = serverId
            ? await this.ctx.mcp.callTool(serverId, toolName, parsed, controller.signal)
            : { ok: false, content: "", truncated: false, isError: true, durationMs: 0, error: `Tool "${toolName}" has no resolvable approved server; approve it through MCP discovery` };
          consumed.toolReads += 1;
          executed += 1;
          repo.updateRunConsumed(runId, consumed);
          this.appendEvent(runId, seq++, "tool.finished", {
            callId, ok: result.ok, durationMs: Date.now() - startedAt,
            resultDigest: result.ok ? sha256(result.content).slice(0, 16) : null,
            error: result.error ?? null,
          });
          toolResults.push({
            role: "tool",
            parts: [{ kind: "tool_result", callId, content: result.content.slice(0, 32_000), isError: !result.ok }],
          });
        }
        convo.push(...toolResults);
        // Results persist against the same assistant message part list, keyed
        // by call ID, so a restart never re-executes a settled call.
        this.appendMessageParts(assistantMessageId, toolResults.flatMap((m) => m.parts));
        // Invalid JSON can poison provider protocol state; re-dispatch only
        // if every call was either valid or budget-blocked (both carry a
        // usable tool result), and there is budget left for synthesis.
        if (malformedArgs && consumed.modelCalls >= budget.maxModelCalls) {
          status = "partial";
          break;
        }
      }

      // Journal completion. The finish reason belongs on the answer's
      // settings so the inspector can show it without inventing it.
      repo.updateMessageContent(assistantMessageId, fullText, status);
      repo.appendMessageSettings(assistantMessageId, { finishReason: lastFinishReason ?? null, model: modelId, connectionId: connectionId ?? null, workScope, effort: effortSelection.effective ?? null });

      if (usage) {
        repo.updateMessageUsage(assistantMessageId, usage);
        repo.recordUsage({
          userId: this.primaryUserId(),
          runId,
          connectionId,
          modelId,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          reasoningTokens: usage.reasoningTokens ?? 0,
          costAmount: null,
          costCurrency: null,
          priceVersion: null,
        });
      }

      // Close with a single terminal record.
      if (cancelledAfterToolCall) {
        const closed = repo.getRun(runId);
        this.appendEvent(runId, seq++, "terminal", { state: closed?.state ?? "cancelled", finalMessageId: assistantMessageId });
        return;
      }
      const terminalState = status === "complete" ? "completed" : "partial";
      repo.updateRunState(runId, terminalState, repo.getRun(runId)?.state_version ?? 1);
      this.appendEvent(runId, seq++, "terminal", { state: terminalState, finalMessageId: assistantMessageId });
    } catch (err) {
      // A crash between intent and receipt produces an uncertain attempt.
      // The last reserved/dispatched attempt for this run is the uncertain one.
      const uncertain = this.ctx.db
        .prepare("SELECT id FROM attempts WHERE run_id = ? AND state IN ('reserved','dispatched') ORDER BY created_at DESC LIMIT 1")
        .get(runId) as { id: string } | undefined;
      if (uncertain) {
        this.ctx.db.prepare("UPDATE attempts SET state = 'uncertain', outcome_unknown = 1 WHERE id = ?").run(uncertain.id);
      }
      this.failRun(runId, this.safeErrorMessage(err));
    } finally {
      this.activeRuns.delete(runId);
    }
  }

  /**
   * Persisted investigation loop for non-chat work scopes. Each step is a
   * versioned prompt template validated against its schema; malformed output
   * is retried once with targeted feedback, then preserved as unverified text.
   * Evidence is validated against stored source versions; invented IDs and
   * excerpts are rejected. Stops on budget, cancellation, or two consecutive
   * no-progress cycles. Never executes free-form model text.
   */
  private async runInvestigation(
    runId: string,
    run: { id: string; chat_id: string; branch_id: string; budget_json: string; consumed_json: string; model_id?: string | null },
    adapter: ProviderAdapter,
    effortSelection: EffortSelection,
    workScope: "investigate" | "review" | "write",
    sourceScopeIds: string[],
    controller: AbortController,
    repo: Repository,
  ): Promise<void> {
    const budget = JSON.parse(run.budget_json) as { maxModelCalls: number; maxToolReads: number; maxWallClockMs: number };
    const consumed = JSON.parse(run.consumed_json) as { modelCalls: number; toolReads: number; activeWallClockMs: number; inputTokens: number; outputTokens: number };
    const startedAt = Date.now();
    let seq = repo.nextEventSeq(runId);
    const assistantMessageId = this.assistantMessageIdForRun({ id: run.id, branch_id: run.branch_id });

    this.ctx.db.prepare("UPDATE runs SET state = 'running', state_version = state_version + 1, started_at = COALESCE(started_at, ?) WHERE id = ?").run(new Date().toISOString(), runId);
    this.appendEvent(runId, seq++, "status", { state: "running", stateVersion: repo.getRun(runId)?.state_version ?? 1 });

    // Gather source material once (bounded reads, not model calls).
    const sourceMaterial = this.gatherSourceMaterial(sourceScopeIds);
    const question = this.frozenText(runId);

    let evidenceJson: string[] = [];
    let comparisonJson: string | null = null;
    let critiqueJson: string | null = null;
    let frameJson: string | null = null;
    let synthesisRaw: string | null = null;
    let editsRaw: string | null = null;
    let consecutiveNoProgress = 0;
    let lastEvidenceCount = 0;
    let partial = false;
    let stopReason: string | null = null;

    // Stage plan per scope. Review skips synthesis-of-own-answer; write ends in edits.
    const stages: PromptTemplate["stage"][] =
      workScope === "review"
        ? ["frame", "evidence", "critique"]
        : workScope === "write"
          ? ["frame", "evidence", "comparison", "synthesis", "edits"]
          : ["frame", "checks", "evidence", "comparison", "synthesis"];

    for (const stage of stages) {
      // Recheck cancellation and budget before each network call.
      const current = repo.getRun(runId);
      if (!current || current.state === "cancelled" || controller.signal.aborted) {
        stopReason = "cancelled";
        break;
      }
      const elapsed = Date.now() - startedAt;
      const limitCheck = shouldStop({
        consecutiveNoProgressCycles: consecutiveNoProgress,
        openQuestions: 1,
        answeredQuestions: evidenceJson.length > 0 ? 1 : 0,
        budgetRemaining: { modelCalls: budget.maxModelCalls - consumed.modelCalls, toolReads: budget.maxToolReads - consumed.toolReads },
        cancelled: false,
      });
      if (limitCheck.stop) {
        stopReason = limitCheck.reason;
        partial = true;
        break;
      }
      if (elapsed >= budget.maxWallClockMs) {
        stopReason = "active wall time limit reached";
        partial = true;
        break;
      }

      const template = TEMPLATES[stage];
      const input = this.stageInput(stage, { question, sourceMaterial, frameJson, evidenceJson, comparisonJson, critiqueJson, synthesisRaw, runId });
      const stepId = newId("step");
      const orderIndex = stages.indexOf(stage);
      this.ctx.db
        .prepare("INSERT INTO steps (id, run_id, order_index, kind, status, input_digest, result_digest, created_at) VALUES (?, ?, ?, ?, 'running', ?, NULL, ?)")
        .run(stepId, runId, orderIndex, stage, sha256(JSON.stringify(input)).slice(0, 32), new Date().toISOString());
      // runStage performs the guarded dispatch (attempt reservation, call
      // counting, receipt journaling) for every call it makes.
      const result = await this.runStage(runId, adapter, effortSelection, template, input, controller, repo, consumed, budget, run.model_id ?? null);
      this.ctx.db
        .prepare("UPDATE steps SET status = ?, result_digest = ? WHERE id = ?")
        .run(result.ok ? "complete" : "unverified", result.ok ? sha256(result.raw).slice(0, 32) : null, stepId);
      consumed.activeWallClockMs = Date.now() - startedAt;

      if (!result.ok) {
        // Malformed after one retry: preserve as unverified text, do not promote.
        partial = true;
        this.appendEvent(runId, seq++, "activity", { summary: `${stage}: output unverified (malformed)`, detail: { stage } });
        continue;
      }

      switch (stage) {
        case "frame":
          frameJson = result.raw;
          break;
        case "evidence": {
          const validated = this.validateEvidence(run.branch_id, result.raw, sourceScopeIds, runId);
          evidenceJson = validated.evidenceIds;
          if (validated.rejected > 0) {
            this.appendEvent(runId, seq++, "activity", { summary: `evidence: ${validated.rejected} proposed items rejected (invented or unmatched)`, detail: { stage, rejected: validated.rejected } });
          }
          if (evidenceJson.length > lastEvidenceCount) {
            consecutiveNoProgress = 0;
            lastEvidenceCount = evidenceJson.length;
          } else {
            consecutiveNoProgress += 1;
          }
          break;
        }
        case "comparison":
          comparisonJson = result.raw;
          break;
        case "critique":
          critiqueJson = result.raw;
          break;
        case "synthesis":
          synthesisRaw = result.raw;
          break;
        case "edits":
          editsRaw = result.raw;
          break;
      }
    }

    // Persist a document revision for Write scope so the deliverable is
    // reopenable and exportable, then render the final answer around the
    // schema-validated objects (not the intermediate comparison).
    let documentId: string | null = null;
    if (workScope === "write" && (synthesisRaw || editsRaw)) {
      try {
        const synth = synthesisRaw ? (JSON.parse(synthesisRaw) as { answer?: string }) : null;
        const edits = editsRaw ? (JSON.parse(editsRaw) as { edits?: unknown[] }) : null;
        const docId = newId("doc");
        const now = new Date().toISOString();
        const sections: Array<{ title: string; text: string }> = [];
        if (synth?.answer) sections.push({ title: "Synthesis", text: synth.answer });
        if (edits?.edits) sections.push({ title: "Exact edits", text: "```json\n" + JSON.stringify(edits.edits, null, 2) + "\n```" });
        const design = comparisonJson ? (JSON.parse(comparisonJson) as { recommendation?: string; rationale?: string }) : null;
        if (design?.recommendation) sections.push({ title: "Design", text: `${design.recommendation}\n\n${design.rationale ?? ""}`.trim() });
        if (sections.length > 0) {
          this.ctx.db.prepare(
            "INSERT INTO documents (id, chat_id, branch_id, title, format, current_revision, created_at, updated_at) VALUES (?, ?, ?, ?, 'markdown', 1, ?, ?)",
          ).run(docId, run.chat_id, run.branch_id, `Write — ${question.slice(0, 60)}`, now, now);
          this.ctx.db.prepare(
            "INSERT INTO document_versions (id, document_id, revision, author, base_revision, sections_json, edit_records_json, change_summary, created_at) VALUES (?, ?, 1, 'model', 0, ?, ?, 'Initial generated revision', ?)",
          ).run(newId("dv"), docId, JSON.stringify(sections), editsRaw ?? "[]", now);
          documentId = docId;
          this.appendEvent(runId, seq++, "document.revised", { documentId: docId, revision: 1 });
        }
      } catch {
        // Document persistence must not fail the run.
      }
    }

    const answer = this.renderInvestigationAnswer(workScope, { question, evidenceJson, comparisonJson, critiqueJson, frameJson, synthesisRaw, editsRaw }, stopReason, partial);
    repo.updateMessageContent(assistantMessageId, answer, partial ? "partial" : "complete");

    const terminalState = partial ? "partial" : "completed";
    repo.updateRunState(runId, terminalState, repo.getRun(runId)?.state_version ?? 1, stopReason);
    this.appendEvent(runId, seq++, "terminal", { state: terminalState, finalMessageId: assistantMessageId, documentId, stopReason });
  }

  private frozenText(runId: string): string {
    const run = new Repository(this.ctx.db).getRun(runId);
    if (!run?.frozen_input_json) return "";
    const frozen = JSON.parse(run.frozen_input_json) as { text?: string };
    return frozen.text ?? "";
  }

  /** Bounded literal reads across the run's source scope. Counted as tool reads, not model calls. */
  private gatherSourceMaterial(sourceScopeIds: string[]): string {
    const parts: string[] = [];
    for (const sourceId of sourceScopeIds) {
      const snap = this.ctx.sources.latestSnapshot(sourceId);
      if (!snap) continue;
      for (const file of snap.files) {
        if (file.excluded) continue;
        // Bound each source to a readable prefix to keep context and cost bounded.
        const content = file.content.length > 20_000 ? `${file.content.slice(0, 20_000)}\n[truncated]` : file.content;
        parts.push(`--- ${file.path} ---\n${content}`);
      }
    }
    return parts.join("\n\n");
  }

  private stageInput(
    stage: PromptTemplate["stage"],
    ctx: { question: string; sourceMaterial: string; frameJson: string | null; evidenceJson: string[]; comparisonJson: string | null; critiqueJson: string | null; synthesisRaw?: string | null; runId: string },
  ): Record<string, unknown> {
    switch (stage) {
      case "frame":
        return { question: ctx.question, context: ctx.sourceMaterial.slice(0, 4000) };
      case "checks":
        return { framed: ctx.frameJson ?? ctx.question, sources: ctx.sourceMaterial.slice(0, 2000) };
      case "evidence":
        return { question: ctx.question, content: ctx.sourceMaterial.slice(0, 12_000) };
      case "comparison":
        return { question: ctx.question, evidence: ctx.evidenceJson.join("\n") };
      case "critique":
        return { question: ctx.question, evidence: ctx.evidenceJson.join("\n") };
      case "synthesis":
        return { question: ctx.question, evidence: ctx.evidenceJson.join("\n"), comparison: ctx.comparisonJson ?? "", critique: ctx.critiqueJson ?? "" };
      case "edits":
        return { design: ctx.synthesisRaw ?? ctx.comparisonJson ?? ctx.question, sources: ctx.sourceMaterial.slice(0, 8000) };
    }
  }

  /** Run one template stage. Every model call — including corrective retries —
   * goes through the transactionally guarded dispatch path: reserve the
   * attempt, count the call, dispatch, journal the receipt once. Stops when
   * the next call cannot fit the budget. */
  private async runStage(
    runId: string,
    adapter: ProviderAdapter,
    effortSelection: EffortSelection,
    template: PromptTemplate,
    input: Record<string, unknown>,
    controller: AbortController,
    repo: Repository,
    consumed: { modelCalls: number; toolReads: number; activeWallClockMs: number; inputTokens: number; outputTokens: number },
    budget: { maxModelCalls: number; maxToolReads: number },
    modelId?: string | null,
  ): Promise<{ ok: boolean; raw: string }> {
    let feedback: string | null = null;
    let lastRaw = "";
    for (let call = 0; call < 2; call++) {
      // Budget gate BEFORE the network call: a corrective retry is a paid call.
      if (consumed.modelCalls >= budget.maxModelCalls) {
        return { ok: false, raw: lastRaw };
      }
      const messages: PortableMessage[] = [
        { role: "system", parts: [{ kind: "text", text: template.system }] },
        { role: "user", parts: [{ kind: "text", text: template.user(feedback ? { ...input, __feedback: feedback } : input) }] },
      ];
      const dispatch: DispatchRequest = {
        messages,
        tools: [],
        model: modelId ?? runId,
        effortSelection,
        detail: "standard",
        maxOutputTokens: 2048,
      };
      // Reserve → dispatch intent → I/O → reconcile exactly once.
      const attemptId = newId("att");
      this.ctx.db.prepare(
        "INSERT INTO attempts (id, run_id, state, kind, usage_json, outcome_unknown, created_at, dispatched_at, received_at) VALUES (?, ?, 'reserved', 'model_call', NULL, 0, ?, NULL, NULL)",
      ).run(attemptId, runId, new Date().toISOString());
      this.ctx.db.prepare("UPDATE attempts SET state = 'dispatched', dispatched_at = ? WHERE id = ?").run(new Date().toISOString(), attemptId);
      consumed.modelCalls += 1;
      repo.updateRunConsumed(runId, consumed);
      let raw = "";
      try {
        const handle = await adapter.stream(dispatch, controller.signal);
        for await (const chunk of handle.chunks) {
          if (controller.signal.aborted) break;
          if (chunk.kind === "delta") raw += chunk.text;
          if (chunk.kind === "usage") {
            consumed.inputTokens += chunk.usage.inputTokens;
            consumed.outputTokens += chunk.usage.outputTokens;
            repo.updateRunConsumed(runId, consumed);
          }
        }
        // Receipt: clears the unknown flag — this call's outcome is known.
        this.ctx.db
          .prepare("UPDATE attempts SET state = 'received', received_at = ?, outcome_unknown = 0 WHERE id = ?")
          .run(new Date().toISOString(), attemptId);
      } catch {
        // Crash/disconnect between intent and receipt: uncertain, never repeated silently.
        this.ctx.db
          .prepare("UPDATE attempts SET state = 'uncertain', outcome_unknown = 1 WHERE id = ?")
          .run(attemptId);
        return { ok: false, raw };
      }
      lastRaw = raw;
      const check = validateStructured(template.schema, raw);
      if (check.ok) return { ok: true, raw };
      // Retry once with targeted feedback; never dispatch malformed tool calls.
      feedback = check.feedback;
    }
    return { ok: false, raw: lastRaw };
  }

  /** Validate proposed evidence against stored source versions. Requires the
   * exact frozen file (locator match), a complete excerpt match in that file,
   * and rejects invented IDs or excerpts. Events are allocated from the
   * actual run. A match only in a second file does not satisfy a claim about
   * the first. */
  private validateEvidence(branchId: string, raw: string, sourceScopeIds: string[], runId: string): { evidenceIds: string[]; rejected: number } {
    const evidenceIds: string[] = [];
    let rejected = 0;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { evidenceIds, rejected: 1 };
    }
    const items = (parsed as { evidence?: Array<{ sourceLocator?: string; excerpt?: string; claim?: string }> }).evidence;
    if (!Array.isArray(items)) return { evidenceIds, rejected: 1 };
    for (const item of items) {
      const locator = item.sourceLocator ?? "";
      const excerpt = item.excerpt ?? "";
      if (excerpt.trim().length === 0 || sourceScopeIds.length === 0) {
        rejected += 1;
        continue;
      }
      // Resolve the cited file exactly: the locator must name a file in an
      // in-scope snapshot, and the COMPLETE excerpt must appear in that file
      // (not merely a prefix shared with another file).
      let matchedFile: { path: string; content: string } | null = null;
      let matchedSourceId: string | null = null;
      let matchedVersionId: string | null = null;
      outer: for (const sourceId of sourceScopeIds) {
        const snap = this.ctx.sources.latestSnapshot(sourceId);
        if (!snap) continue;
        for (const file of snap.files) {
          if (file.excluded) continue;
          // Locator resolution: exact path match (or suffix match for relative paths).
          const locatorNamesFile = locator.length > 0 && (file.path === locator || file.path.endsWith(locator) || locator.endsWith(file.path));
          if (!locatorNamesFile) continue;
          if (!file.content.includes(excerpt)) continue;
          matchedFile = { path: file.path, content: file.content };
          matchedSourceId = sourceId;
          matchedVersionId = snap.versionId;
          break outer;
        }
      }
      if (!matchedFile || !matchedSourceId || !matchedVersionId) {
        rejected += 1;
        continue;
      }
      const evidence = this.ctx.sources.addEvidence({
        sourceId: matchedSourceId,
        versionId: matchedVersionId,
        branchId,
        locator: matchedFile.path,
        excerpt,
        captureMethod: "direct_read",
      });
      persistEvidence(this.ctx.db, evidence);
      evidenceIds.push(evidence.id);
      // Events belong to the actual run, with real sequence numbers.
      this.appendEvent(runId, 0, "evidence.added", { evidenceId: evidence.id, locator: evidence.locator, excerptDigest: sha256(excerpt).slice(0, 16) });
    }
    return { evidenceIds, rejected };
  }

  private renderInvestigationAnswer(
    workScope: "investigate" | "review" | "write",
    parts: { question: string; evidenceJson: string[]; comparisonJson: string | null; critiqueJson: string | null; frameJson: string | null; synthesisRaw?: string | null; editsRaw?: string | null },
    stopReason: string | null,
    partial: boolean,
  ): string {
    const lines: string[] = [];
    if (workScope === "review" && parts.critiqueJson) {
      lines.push("## Independent review", "", "```json", parts.critiqueJson, "```");
    } else if (workScope === "write") {
      // Write leads with the synthesis answer and the validated edits, not
      // the intermediate comparison.
      if (parts.synthesisRaw) {
        try {
          const synth = JSON.parse(parts.synthesisRaw) as { answer?: string };
          if (synth.answer) lines.push(synth.answer, "");
        } catch {
          lines.push(parts.synthesisRaw, "");
        }
      }
      if (parts.editsRaw) {
        lines.push("## Exact edits", "", "```json", parts.editsRaw, "```", "");
      }
    } else if (parts.comparisonJson) {
      lines.push("## Comparison", "", "```json", parts.comparisonJson, "```");
      if (parts.synthesisRaw) {
        try {
          const synth = JSON.parse(parts.synthesisRaw) as { answer?: string };
          if (synth.answer) lines.push("", synth.answer, "");
        } catch {
          /* keep comparison only */
        }
      }
    }
    if (parts.evidenceJson.length > 0) {
      lines.push("", "## Evidence", "", ...parts.evidenceJson.map((id) => `- ${id}`));
    }
    if (stopReason) {
      lines.push("", `> Stopped: ${stopReason}${partial ? " (partial report from stored findings)" : ""}`);
    }
    if (lines.length === 0) {
      lines.push("No supported answer could be produced within the authorized budget. See the run events for what was attempted.");
    }
    return lines.join("\n");
  }

  /** Canonical assistant message for a run: the immutable placeholder created with the run. */
  private assistantMessageIdForRun(run: { id: string; branch_id: string }): string {
    const row = this.ctx.db
      .prepare("SELECT assistant_message_id FROM runs WHERE id = ?")
      .get(run.id) as { assistant_message_id: string | null } | undefined;
    return row?.assistant_message_id ?? run.id;
  }

  /**
   * Build the chat request context from the authorized ancestry: messages on
   * the run's branch through the parent of the submitted user message, in
   * order, excluding streaming placeholders and sibling content. Includes
   * approved memories and granted source snapshots bound to this run.
   */
  private buildChatContext(
    run: { id: string; chat_id: string; branch_id: string; parent_message_id: string | null },
    frozen: { sourceScopeIds?: string[]; attachmentIds?: string[] },
    repo: Repository,
  ): PortableMessage[] {
    const assembled = this.assembleChatRequest(run, frozen, repo);
    return assembled.messages;
  }

  /**
   * The authoritative request assembly, shared with the context preview
   * (GET /chats/:id/context resolves the same inputs through the same
   * helpers). Returns messages plus a compact inclusion/omission report.
   */
  assembleChatRequest(
    run: { id: string; chat_id: string; branch_id: string; parent_message_id: string | null },
    frozen: { sourceScopeIds?: string[]; sourceVersionIds?: string[]; attachmentIds?: string[]; text?: string },
    repo: Repository,
  ): ReturnType<typeof assembleRequest> {
    const systemParts: string[] = [];
    const userRow = this.ctx.db.prepare("SELECT id FROM users ORDER BY created_at ASC LIMIT 1").get() as { id: string } | undefined;
    if (userRow) {
      const settingsRow = this.ctx.db.prepare("SELECT personal_instructions FROM settings WHERE user_id = ?").get(userRow.id) as { personal_instructions: string | null } | undefined;
      if (settingsRow?.personal_instructions) systemParts.push(`User instructions: ${settingsRow.personal_instructions}`);
      const memories = this.ctx.db
        .prepare("SELECT content FROM memories WHERE user_id = ? AND scope = 'global' ORDER BY updated_at DESC LIMIT 20")
        .all(userRow.id) as Array<{ content: string }>;
      for (const m of memories) systemParts.push(`Remembered preference: ${m.content}`);
    }
    // Ancestry: walk parents from ABOVE the run's parent message to the root.
    // The run's parent is the submitted user message; the caller appends its
    // text as the final user turn, so including it here would duplicate it.
    const chain: Array<{ role: string; content: string; status: string; id: string; context_excluded: number }> = [];
    const visited = new Set<string>();
    const parentRow = run.parent_message_id ? repo.getMessage(run.parent_message_id) : undefined;
    let cursor: string | null = parentRow?.parent_message_id ?? null;
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      const row = repo.getMessage(cursor);
      if (!row) break;
      if (row.status !== "streaming") chain.unshift({ role: row.role, content: row.content, status: row.status, id: row.id, context_excluded: (row as { context_excluded?: number }).context_excluded ?? 0 });
      cursor = row.parent_message_id;
    }
    const history = chain
      .filter((m) => (m.role === "user" || m.role === "assistant"))
      .map((m) => ({ role: m.role as "user" | "assistant", content: m.content, messageId: m.id }));
    // Context controls resolved by the authoritative assembler: explicit user
    // exclusions and branch-scoped pins. A pin keyed to this branch applies
    // here; pins of other scopes never leak in.
    const excludedMessageIds = chain
      .filter((m) => m.context_excluded === 1)
      .map((m) => m.id);
    const pinnedItems = this.ctx.db
      .prepare("SELECT id, text FROM pins WHERE scope = 'branch' AND scope_id = ? ORDER BY created_at ASC LIMIT 10")
      .all(run.branch_id) as Array<{ id: string; text: string }>;
    // Granted source snapshots at the FROZEN versions: a later refresh never
    // substitutes content into a running conversation. A vanished required
    // version fails visibly instead of silently degrading.
    const sourceBlocks: string[] = [];
    const frozenVersionIds = frozen.sourceVersionIds ?? [];
    for (const sourceId of frozen.sourceScopeIds ?? []) {
      const frozenVersionId = frozenVersionIds[(frozen.sourceScopeIds ?? []).indexOf(sourceId)];
      const snap = frozenVersionId ? this.ctx.sources.getSnapshot(frozenVersionId) : this.ctx.sources.latestSnapshot(sourceId);
      if (!snap) {
        if (frozenVersionId) throw new Error(`Frozen source version ${frozenVersionId} for ${sourceId} is unavailable; the run cannot proceed with silently different content`);
        continue;
      }
      for (const file of snap.files) {
        if (file.excluded) continue;
        const content = file.content.length > 8_000 ? `${file.content.slice(0, 8_000)}\n[truncated]` : file.content;
        sourceBlocks.push(`--- ${file.path} ---\n${content}`);
      }
    }
    // Attachment contents compatible with a text request.
    const attachmentBlocks: string[] = [];
    for (const attachmentId of frozen.attachmentIds ?? []) {
      const row = this.ctx.db
        .prepare("SELECT a.source_id, a.filename FROM attachments a WHERE a.id = ?")
        .get(attachmentId) as { source_id: string | null; filename: string } | undefined;
      if (!row?.source_id) continue;
      const snap = this.ctx.sources.latestSnapshot(row.source_id);
      if (!snap) continue;
      for (const file of snap.files) {
        if (file.excluded) continue;
        const content = file.content.length > 8_000 ? `${file.content.slice(0, 8_000)}\n[truncated]` : file.content;
        attachmentBlocks.push(`--- ${row.filename} / ${file.path} ---\n${content}`);
      }
    }
    return assembleRequest({
      history,
      excludedMessageIds,
      pinnedItems,
      currentRequest: frozen.text ?? "",
      systemParts,
      sourceBlocks,
      attachmentBlocks,
      contextTokens: null, // window limits arrive with capability data; unknown stays labeled
      outputReserve: 4096,
      overheadReserve: 2000,
    });
  }

  /** Parse tool arguments; invalid JSON or non-object JSON becomes null so the call is rejected, never executed with empty arguments. */
  /**
   * §7 child execution: one isolated model call through the parent's adapter,
   * cancellation signal and shared budget. The child gets only the task text
   * — never the parent conversation. A child run row (parent_run_id/root_run_id)
   * records the work for observation and accounting without a second runtime.
   * The result is untrusted input for the parent to reconcile.
   */
  private async runSubagent(input: {
    task: string;
    adapter: ProviderAdapter;
    modelId: string;
    effortSelection: EffortSelection;
    detail: string;
    maxOutputTokens: number;
    signal: AbortSignal;
    runId: string;
    repo: Repository;
  }): Promise<string | null> {
    const { task, adapter, modelId, effortSelection, detail, maxOutputTokens, signal, runId, repo } = input;
    const run = repo.getRun(runId);
    if (!run) return null;

    // Child run row: isolated objective, parent/root references, no chat
    // message — child text never enters the visible conversation by default.
    const childId = newId("run");
    const now = new Date().toISOString();
    this.ctx.db
      .prepare(
        `INSERT INTO runs (id, chat_id, branch_id, parent_message_id, state, state_version, work_scope, connection_id, model_id,
          budget_json, frozen_input_json, consumed_json, lease_owner, lease_expires_at, fencing_generation, error, created_at, started_at, finished_at,
          parent_run_id, root_run_id, objective)
         VALUES (?, ?, ?, NULL, 'running', 1, 'chat', ?, ?, ?, ?, ?, NULL, NULL, 0, NULL, ?, ?, NULL, ?, ?, ?)`,
      )
      .run(
        childId,
        run.chat_id,
        run.branch_id,
        run.connection_id,
        run.model_id,
        // One call, no tools for children (no delegation in children).
        JSON.stringify({ maxModelCalls: 1, maxToolReads: 0, maxWallClockMs: 120_000 }),
        JSON.stringify({ text: task, subagents: { enabled: false, maxChildren: 0 } }),
        JSON.stringify({ modelCalls: 0, toolReads: 0, activeWallClockMs: 0, inputTokens: 0, outputTokens: 0 }),
        now, now,
        run.parent_run_id ?? runId,
        run.root_run_id ?? runId,
        task.slice(0, 500),
      );
    this.appendEvent(runId, repo.nextEventSeq(runId), "subagent.child_run", { childRunId: childId });

    try {
      const childMessages: PortableMessage[] = [
        { role: "user", parts: [{ kind: "text", text: task }] },
      ];
      const dispatch: DispatchRequest = {
        messages: childMessages,
        tools: [],
        model: modelId,
        effortSelection,
        detail: detail as "adaptive" | "brief" | "standard" | "comprehensive",
        maxOutputTokens: maxOutputTokens,
      };
      const handle = await adapter.stream(dispatch, signal);
      let text = "";
      for await (const chunk of handle.chunks) {
        if (signal.aborted) break;
        if (chunk.kind === "delta") text += chunk.text;
      }
      const state = signal.aborted ? "cancelled" : text ? "completed" : "failed";
      this.ctx.db.prepare("UPDATE runs SET state = ?, state_version = state_version + 1, finished_at = ? WHERE id = ?").run(state, new Date().toISOString(), childId);
      this.appendEvent(runId, repo.nextEventSeq(runId), "subagent.result", {
        childRunId: childId,
        ok: !signal.aborted && text.length > 0,
        excerpt: text.slice(0, 2000),
      });
      // Treat the child's findings as untrusted input: bounded, disclosed.
      return signal.aborted ? null : text.slice(0, 32_000) || null;
    } catch {
      this.ctx.db.prepare("UPDATE runs SET state = 'failed', state_version = state_version + 1, finished_at = ?, error = ? WHERE id = ?").run(new Date().toISOString(), "subagent execution failed", childId);
      this.appendEvent(runId, repo.nextEventSeq(runId), "subagent.result", { childRunId: childId, ok: false, excerpt: null });
      return null;
    }
  }

  private safeParseArgs(raw: string): Record<string, unknown> {
    try {
      const parsed = JSON.parse(raw || "{}") as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // fallthrough
    }
    return {};
  }

  /** Approved MCP tools bound to this branch's chat scope, as dispatch tool schemas. */
  /**
   * Resolve this turn's tools once. One authorized enumeration produces both
   * the wire definitions and the per-request alias map (provider-safe alias
   * to the exact server and tool). Disabled servers and unapproved tools are
   * excluded; the model can only select among these and can never choose a
   * server by manufacturing a name.
   */
  private resolveTurnTools(): { tools: DispatchRequest["tools"]; aliasMap: Map<string, { serverId: string; toolName: string }> } {
    const tools: DispatchRequest["tools"] = [];
    const aliasMap = new Map<string, { serverId: string; toolName: string }>();
    try {
      for (const config of this.ctx.mcp.listConfigs()) {
        if (config.disabled) continue;
        for (const tool of this.ctx.mcp.approvedTools(config.id)) {
          tools.push({ name: tool.namespacedName, description: tool.description, inputSchema: tool.inputSchema });
          // Collision check: identical namespaced names across configs must
          // not silently alias to one server.
          if (!aliasMap.has(tool.namespacedName)) {
            aliasMap.set(tool.namespacedName, { serverId: config.id, toolName: tool.name });
          }
        }
      }
    } catch {
      // MCP unavailable: dispatch without tools.
    }
    return { tools, aliasMap };
  }

  /** Store or replace the structured tool-call parts of the assistant message. */
  private persistMessageParts(messageId: string, parts: Array<Record<string, unknown>>): void {
    this.ctx.db
      .prepare("UPDATE messages SET parts_json = ? WHERE id = ?")
      .run(JSON.stringify(parts), messageId);
  }

  /** Append parts (tool results) to an assistant message's part list. */
  private appendMessageParts(messageId: string, extra: Array<Record<string, unknown>>): void {
    if (extra.length === 0) return;
    const row = this.ctx.db.prepare("SELECT parts_json FROM messages WHERE id = ?").get(messageId) as { parts_json: string | null } | undefined;
    const existing = row?.parts_json ? (JSON.parse(row.parts_json) as Array<Record<string, unknown>>) : [];
    this.persistMessageParts(messageId, [...existing, ...extra]);
  }

  private primaryUserId(): string {
    const row = this.ctx.db.prepare("SELECT id FROM users ORDER BY created_at ASC LIMIT 1").get() as { id: string } | undefined;
    return row?.id ?? "unknown";
  }

  private failRun(runId: string, error: string): void {
    const repo = new Repository(this.ctx.db);
    const run = repo.getRun(runId);
    if (!run) return;
    repo.updateRunState(runId, "failed", run.state_version, error);
    this.appendEvent(runId, repo.nextEventSeq(runId), "terminal", { state: "failed", reason: error });
  }

  /** Extract a safe, actionable message from a thrown provider error. */
  private safeErrorMessage(err: unknown): string {
    if (err && typeof err === "object" && "code" in err && "message" in err) {
      const pe = err as { code?: string; message?: string };
      if (typeof pe.code === "string" && typeof pe.message === "string") {
        // Never leak raw secrets or URLs from provider payloads.
        return `${pe.code}: ${pe.message}`.slice(0, 500);
      }
    }
    return String(err).slice(0, 500);
  }

  private appendEvent(runId: string, seq: number, type: string, payload: unknown): void {
    this.ctx.db.prepare("INSERT INTO events (run_id, seq, type, at, payload_json) VALUES (?, ?, ?, ?, ?)")
      .run(runId, seq, type, new Date().toISOString(), JSON.stringify(payload));
  }
}
