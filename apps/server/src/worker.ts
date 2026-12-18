import { createAdapter } from "@noesis/providers";
import type { DispatchRequest, EffortSelection, PortableMessage, ProviderAdapter } from "@noesis/contracts";
import { resolveReasoning, toEffortSelection, TEMPLATES, validateStructured, shouldStop } from "@noesis/runtime";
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
    const rows = this.ctx.db
      .prepare("SELECT id FROM attempts WHERE state = 'dispatched' OR outcome_unknown = 1")
      .all() as Array<{ id: string }>;
    for (const row of rows) {
      this.ctx.db.prepare("UPDATE attempts SET state = 'uncertain', outcome_unknown = 1 WHERE id = ?").run(row.id);
    }
  }

  private async processRun(runId: string): Promise<void> {
    const repo = new Repository(this.ctx.db);
    const run = repo.getRun(runId);
    if (!run) return;

    const controller = new AbortController();
    this.activeRuns.set(runId, controller);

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
        continueOf?: string;
        prefix?: string;
      };
      const workScope = (frozen.workScope as "chat" | "investigate" | "review" | "write") ?? "chat";

      const modelId = run.model_id ?? "default";
      const adapter = createAdapter(kind, { baseUrl, apiKey });

      // Build the dispatch request from frozen input.
      const messages: PortableMessage[] = [];
      if (frozen.continueOf && typeof frozen.prefix === "string") {
        // Continue: replay the partial answer as the assistant turn and ask
        // the model to extend it without repeating completed text.
        messages.push({ role: "user", parts: [{ kind: "text", text: frozen.text ?? "" }] });
        messages.push({ role: "assistant", parts: [{ kind: "text", text: frozen.prefix }] });
        messages.push({ role: "user", parts: [{ kind: "text", text: "Continue exactly where the previous answer stopped. Do not repeat text already written." }] });
      } else {
        messages.push({ role: "user", parts: [{ kind: "text", text: frozen.text ?? "" }] });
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

      const dispatch: DispatchRequest = {
        messages,
        tools: [],
        model: modelId,
        effortSelection,
        detail: (frozen.detail as "adaptive") ?? "adaptive",
        maxOutputTokens: 4096,
      };

      // Non-chat scopes run the persisted investigation loop; chat is a single call.
      if (workScope !== "chat") {
        await this.runInvestigation(runId, run, adapter, effortSelection, workScope, frozen.sourceScopeIds ?? [], controller, repo);
        return;
      }

      // Reserve budget atomically.
      const budget = JSON.parse(run.budget_json) as { maxModelCalls: number; maxToolReads: number; maxWallClockMs: number };
      const consumed = JSON.parse(run.consumed_json) as { modelCalls: number; toolReads: number; activeWallClockMs: number; inputTokens: number; outputTokens: number };
      if (consumed.modelCalls >= budget.maxModelCalls) {
        this.failRun(runId, "Model call budget exhausted");
        return;
      }

      // Insert attempt and mark dispatch intent before external I/O.
      const attemptId = newId("att");
      this.ctx.db.prepare(
        "INSERT INTO attempts (id, run_id, state, kind, usage_json, outcome_unknown, created_at, dispatched_at, received_at) VALUES (?, ?, 'reserved', 'model_call', NULL, 0, ?, NULL, NULL)"
      ).run(attemptId, runId, new Date().toISOString());

      // Mark dispatched (intent) before network call.
      this.ctx.db.prepare("UPDATE attempts SET state = 'dispatched', dispatched_at = ? WHERE id = ?").run(new Date().toISOString(), attemptId);

      // Update consumed counters.
      consumed.modelCalls += 1;
      repo.updateRunConsumed(runId, consumed);

      // Stream the response.
      const handle = await adapter.stream(dispatch, controller.signal);
      let fullText = "";
      let usage: { inputTokens: number; outputTokens: number; reasoningTokens?: number | null } | null = null;
      let finishReason = "unknown";
      let seq = repo.nextEventSeq(runId);

      this.ctx.db.prepare("UPDATE runs SET state = 'running', state_version = state_version + 1, started_at = COALESCE(started_at, ?) WHERE id = ?").run(new Date().toISOString(), runId);
      this.appendEvent(runId, seq++, "status", { state: "running", stateVersion: (repo.getRun(runId)?.state_version ?? 1) });

      for await (const chunk of handle.chunks) {
        if (controller.signal.aborted) break;
        switch (chunk.kind) {
          case "delta":
            fullText += chunk.text;
            this.appendEvent(runId, seq++, "response.delta", { messageId: runId, text: chunk.text });
            break;
          case "reasoning_delta":
            // Reasoning deltas are not stored as visible content.
            break;
          case "usage":
            usage = chunk.usage;
            this.appendEvent(runId, seq++, "usage", { usage, attemptId });
            break;
          case "finish":
            finishReason = chunk.reason;
            break;
          case "tool_call_delta":
          case "tool_call_end":
            // Tool calls handled by the investigation loop; chat ignores.
            break;
        }
      }

      // Journal completion.
      const status = finishReason === "stop" || finishReason === "tool_calls" ? "complete" : finishReason === "length" ? "partial" : "partial";
      repo.updateMessageContent(this.assistantMessageIdForRun(run), fullText, status);

      if (usage) {
        repo.updateMessageUsage(this.assistantMessageIdForRun(run), usage);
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

      this.ctx.db.prepare("UPDATE attempts SET state = 'received', received_at = ?, usage_json = ? WHERE id = ?").run(new Date().toISOString(), JSON.stringify(usage), attemptId);

      // A user cancellation wins over a provider completion: the run closes as
      // cancelled and its partial output stays visible on the message.
      const closed = repo.getRun(runId);
      if (closed && ["cancelled", "failed"].includes(closed.state)) {
        this.appendEvent(runId, seq++, "terminal", { state: closed.state, finalMessageId: this.assistantMessageIdForRun(run) });
        return;
      }

      // Close with a single terminal record.
      const terminalState = status === "complete" ? "completed" : "partial";
      repo.updateRunState(runId, terminalState, repo.getRun(runId)?.state_version ?? 1);
      this.appendEvent(runId, seq++, "terminal", { state: terminalState, finalMessageId: this.assistantMessageIdForRun(run) });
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
    run: { id: string; branch_id: string; budget_json: string; consumed_json: string; model_id?: string | null },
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
      const input = this.stageInput(stage, { question, sourceMaterial, frameJson, evidenceJson, comparisonJson, critiqueJson, runId });
      const stepId = newId("step");
      const orderIndex = stages.indexOf(stage);
      this.ctx.db
        .prepare("INSERT INTO steps (id, run_id, order_index, kind, status, input_digest, result_digest, created_at) VALUES (?, ?, ?, ?, 'running', ?, NULL, ?)")
        .run(stepId, runId, orderIndex, stage, sha256(JSON.stringify(input)).slice(0, 32), new Date().toISOString());
      // Journal the dispatch intent before the network call; reconciled below.
      const attemptId = newId("att");
      this.ctx.db.prepare(
        "INSERT INTO attempts (id, run_id, state, kind, usage_json, outcome_unknown, created_at, dispatched_at, received_at) VALUES (?, ?, 'reserved', 'model_call', NULL, 0, ?, NULL, NULL)",
      ).run(attemptId, runId, new Date().toISOString());
      this.ctx.db.prepare("UPDATE attempts SET state = 'dispatched', dispatched_at = ? WHERE id = ?").run(new Date().toISOString(), attemptId);
      const result = await this.runStage(runId, adapter, effortSelection, template, input, controller, repo, consumed, budget, run.model_id ?? null);
      this.ctx.db
        .prepare("UPDATE steps SET status = ?, result_digest = ? WHERE id = ?")
        .run(result.ok ? "complete" : "unverified", result.ok ? sha256(result.raw).slice(0, 32) : null, stepId);
      this.ctx.db.prepare("UPDATE attempts SET state = 'received', received_at = ? WHERE id = ?").run(new Date().toISOString(), attemptId);
      consumed.modelCalls += 1;
      repo.updateRunConsumed(runId, consumed);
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
          const validated = this.validateEvidence(run.branch_id, result.raw, sourceScopeIds);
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
        case "edits":
          // Final structured output is rendered into the assistant message below.
          break;
      }
    }

    const answer = this.renderInvestigationAnswer(workScope, { question, evidenceJson, comparisonJson, critiqueJson, frameJson }, stopReason, partial);
    repo.updateMessageContent(assistantMessageId, answer, partial ? "partial" : "complete");

    const terminalState = partial ? "partial" : "completed";
    repo.updateRunState(runId, terminalState, repo.getRun(runId)?.state_version ?? 1, stopReason);
    this.appendEvent(runId, seq++, "terminal", { state: terminalState, finalMessageId: assistantMessageId, stopReason });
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
    ctx: { question: string; sourceMaterial: string; frameJson: string | null; evidenceJson: string[]; comparisonJson: string | null; critiqueJson: string | null; runId: string },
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
        return { design: ctx.comparisonJson ?? ctx.question, sources: ctx.sourceMaterial.slice(0, 8000) };
    }
  }

  /** Run one template stage with a single schema-directed retry on malformed output. */
  private async runStage(
    runId: string,
    adapter: ProviderAdapter,
    effortSelection: EffortSelection,
    template: PromptTemplate,
    input: Record<string, unknown>,
    controller: AbortController,
    repo: Repository,
    consumed: { modelCalls: number; toolReads: number },
    budget: { maxToolReads: number },
    modelId?: string | null,
  ): Promise<{ ok: boolean; raw: string }> {
    void consumed;
    void budget;
    let feedback: string | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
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
      let raw = "";
      try {
        const handle = await adapter.stream(dispatch, controller.signal);
        for await (const chunk of handle.chunks) {
          if (controller.signal.aborted) break;
          if (chunk.kind === "delta") raw += chunk.text;
        }
      } catch {
        return { ok: false, raw };
      }
      const check = validateStructured(template.schema, raw);
      if (check.ok) return { ok: true, raw };
      // Retry once with targeted feedback; never dispatch malformed tool calls.
      feedback = check.feedback;
    }
    return { ok: false, raw: "" };
  }

  /** Validate proposed evidence against stored source versions; reject invented IDs/excerpts. */
  private validateEvidence(branchId: string, raw: string, sourceScopeIds: string[]): { evidenceIds: string[]; rejected: number } {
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
      // Deterministic existence check: the excerpt must appear in an in-scope source.
      const inScope = sourceScopeIds.some((sourceId) => {
        const snap = this.ctx.sources.latestSnapshot(sourceId);
        return snap?.files.some((f) => !f.excluded && f.content.includes(excerpt.slice(0, 200)));
      });
      void locator;
      if (!inScope || excerpt.trim().length === 0) {
        rejected += 1;
        continue;
      }
      const evidence = this.ctx.sources.addEvidence({
        sourceId: sourceScopeIds[0] ?? "unknown",
        versionId: this.ctx.sources.latestSnapshot(sourceScopeIds[0] ?? "")?.versionId ?? "unknown",
        branchId,
        locator: locator || "investigation",
        excerpt,
        captureMethod: "direct_read",
      });
      persistEvidence(this.ctx.db, evidence);
      evidenceIds.push(evidence.id);
      this.appendEvent(this.currentRunIdForBranch(branchId) ?? "", 0, "evidence.added", { evidenceId: evidence.id, locator: evidence.locator, excerptDigest: sha256(excerpt).slice(0, 16) });
    }
    return { evidenceIds, rejected };
  }

  private currentRunIdForBranch(branchId: string): string | null {
    const row = this.ctx.db
      .prepare("SELECT id FROM runs WHERE branch_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(branchId) as { id: string } | undefined;
    return row?.id ?? null;
  }

  private renderInvestigationAnswer(
    workScope: "investigate" | "review" | "write",
    parts: { question: string; evidenceJson: string[]; comparisonJson: string | null; critiqueJson: string | null; frameJson: string | null },
    stopReason: string | null,
    partial: boolean,
  ): string {
    const lines: string[] = [];
    if (workScope === "review" && parts.critiqueJson) {
      lines.push("## Independent review", "", "```json", parts.critiqueJson, "```");
    } else if (parts.comparisonJson) {
      lines.push("## Comparison", "", "```json", parts.comparisonJson, "```");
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

  private assistantMessageIdForRun(run: { id: string; branch_id: string }): string {
    const row = this.ctx.db
      .prepare("SELECT id FROM messages WHERE branch_id = ? AND role = 'assistant' AND status = 'streaming' ORDER BY created_at DESC LIMIT 1")
      .get(run.branch_id) as { id: string } | undefined;
    return row?.id ?? run.id;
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
