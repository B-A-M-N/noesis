import type { ServerContext } from "./context.js";
import { Repository } from "./db/repository.js";
import { executeClaimedRun } from "./runs/execute-turn.js";
import { executeImageRun } from "./runs/execute-image.js";
import { readAcceptedOperation, buildAcceptedInput } from "./runs/accepted-input.js";
import { safeProviderError } from "./runs/dispatch-attempt.js";
import { resolveBehavioralPolicy } from "./behavioral/resolve.js";
import { INVESTIGATION_STAGES } from "@noesis/runtime";
import { BehavioralProfileId, WorkScope } from "@noesis/contracts";
import { ToolResultCache } from "./runs/tool-cache.js";
import { tickScheduler, markOccurrenceQueued, markOccurrenceFinished, staleClaims, type ScheduledJobRow, getSchedule } from "./automations/scheduler.js";

const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_POLL_MS = 500;
const DEFAULT_MAX_ACTIVE = 4;
const DEFAULT_POLL_BATCH = 5;

export interface RunWorkerOptions {
  workerId?: string;
  leaseMs?: number;
  pollMs?: number;
  maxActiveRuns?: number;
  pollBatchSize?: number;
  now?: () => number;
}

/**
 * Bounded, leased run scheduler (§2.2.1, §3.5).
 * Owns start/stop, active concurrency cap, periodic lease renewal with fencing
 * verification, cancellation handles (root + child), and expired-lease recovery.
 * Delegates execution to `runs/execute-turn.ts`.
 */
/** Maintenance cadence (audit Edit 2.2): lease recovery + automations. */
const MAINTENANCE_INTERVAL_MS = 5_000;

export class RunWorker {
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private maintenanceTimer: NodeJS.Timeout | null = null;
  private wakePending = false;
  private activeRuns = new Map<string, AbortController>();
  private activeTasks = new Set<Promise<void>>();
  /** Shared read-only tool result cache. When the server context supplies
   * one (production main.ts), the SAME instance serves execution and the
   * config-change invalidation hook — two caches would let an endpoint
   * replacement leave stale bytes in the worker's copy (round-3 P0 §3).
   * Without one (tests), lazily constructed for isolation. */
  private _toolResultCache?: ToolResultCache;
  /** One Repository for the worker's lifetime (audit Perf-5): the former
   * per-tick/per-call `new Repository(this.ctx.db)` allocations only added
   * garbage — the object is a thin facade over the same Database. */
  private readonly repo: Repository;
  private readonly workerId: string;
  private readonly leaseMs: number;
  private readonly pollMs: number;
  private readonly maxActiveRuns: number;
  private readonly pollBatchSize: number;
  private readonly now: () => number;

  constructor(
    private readonly ctx: Pick<ServerContext, "db" | "sources" | "mcp" | "vault" | "blobs"> & { toolResultCache?: ToolResultCache; enqueueRun?: (runId: string) => void },
    options: RunWorkerOptions = {},
  ) {
    this.workerId = options.workerId ?? `worker_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.maxActiveRuns = options.maxActiveRuns ?? DEFAULT_MAX_ACTIVE;
    this.pollBatchSize = options.pollBatchSize ?? DEFAULT_POLL_BATCH;
    this.now = options.now ?? (() => Date.now());
    this.repo = new Repository(this.ctx.db);
  }

  /** Context-supplied shared cache when present; lazily created otherwise. */
  private get toolResultCache(): ToolResultCache {
    this._toolResultCache ??= this.ctx.toolResultCache ?? new ToolResultCache();
    return this._toolResultCache;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    // Decoupled maintenance passes (audit Edit 2.2): lease recovery and
    // automations ran on the 500 ms claim loop, paying 2 self-join queries
    // plus 3+ automation queries up to 10×/second while real work needed
    // only the queue check. Each pass owns its interval; the claim loop
    // stays cheap and event-driven wake handles the latency.
    this.maintenanceTimer = setInterval(() => {
      if (!this.running) return;
      try {
        this.recoverExpired();
        this.tickAutomations();
      } catch {
        // Maintenance failure must not kill the interval.
      }
    }, MAINTENANCE_INTERVAL_MS);
    this.maintenanceTimer.unref?.();
    void this.tick();
  }

  /**
   * Event-driven wake (audit Edit 2.2): an enqueued run claims in
   * milliseconds instead of waiting up to a full poll interval. Coalesced
   * — bursts collapse into one setImmediate pass; the fallback poll
   * remains the safety net for missed signals.
   */
  wake(): void {
    if (!this.running || this.wakePending) return;
    this.wakePending = true;
    setImmediate(() => {
      this.wakePending = false;
      if (this.running) void this.tick();
    });
  }

  /** Stop claiming new runs, abort in-flight work, and stop timers. */
  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = null;
    }
    for (const controller of this.activeRuns.values()) {
      controller.abort();
    }
    this.activeRuns.clear();
  }

  /** Graceful shutdown: stop claiming, abort active runs, and await tracked promises before closing SQLite. */
  async stopAndDrain(): Promise<void> {
    this.stop();
    if (this.activeTasks.size > 0) {
      await Promise.allSettled(this.activeTasks);
    }
  }

  /** Enqueue ONE occurrence as a normal durable run. Shared by scheduled
   * claims and operator Run-Now claims. The schedule's frozen_input_json is
   * its CONFIGURATION (prompt + destination authored at creation), not a
   * run's accepted-input record — it is parsed once here and re-wrapped
   * through buildAcceptedInput, producing the proper versioned job the run
   * engine decodes via the single decoder. Destination acceptance resolves
   * the CURRENT connection revision in this call — the same trust anchor a
   * composer turn receives; a missing/disabled destination fails the
   * occurrence with a typed error instead of enqueueing a doomed run. */
  private enqueueOccurrenceRun(store: { db: import("better-sqlite3").Database }, job: ScheduledJobRow, occurrence: Date): void {
    const repo = this.repo;
    const config = JSON.parse(job.frozen_input_json) as Record<string, unknown>;
    // §behavioral: occurrences attribute to the owner (the bootstrap user),
    // mirroring the aviarchy attribution rule.
    const ownerRow = this.ctx.db.prepare("SELECT id FROM users ORDER BY created_at ASC LIMIT 1").get() as { id: string } | undefined;
    const ownerUserId = ownerRow?.id ?? "unknown";
    const destConnectionId = (config["connectionId"] as string | null) ?? null;
    const destModelId = (config["modelId"] as string | null) ?? null;
    let revision: number | null = null;
    if (destConnectionId) {
      const conn = repo.catalog.getConnection(destConnectionId) as Record<string, unknown> | null;
      if (!conn || conn["enabled"] === 0) throw new Error("scheduled destination connection is missing or disabled");
      revision = repo.catalog.getConnectionRevision(destConnectionId) ?? null;
      if (revision == null) throw new Error("scheduled destination has no connection revision");
    }
    const frozen = buildAcceptedInput({
      operation: "turn",
      payload: {
        connectionId: destConnectionId ?? undefined,
        modelId: destModelId ?? undefined,
        connectionConfigRevision: revision,
        workScope: ((config["workScope"] as string) ?? "chat"),
        text: ((config["text"] as string) ?? ""),
        detail: ((config["detail"] as string) ?? "adaptive"),
        // NO frozen effortSelection: the executor resolves reasoning per
        // turn via resolveModelEffort against CURRENT model capabilities
        // (the schedule may outlive a model swap; a frozen wire parameter
        // could become invalid). Same lifecycle as the composer's Auto.
        liveTools: true,
        acceptedTools: [],
        acceptedToolBindings: [],
        // §behavioral (review P1-B): each occurrence resolves its own policy
        // snapshot at THIS acceptance boundary. A schedule-level explicit
        // profile is the schedule's configured choice; an omitted profile
        // inherits the owner's CURRENT default — the owner setting is never
        // frozen into the schedule. The owner's default may legitimately
        // change between occurrences; each run freezes what governed it.
        behavioralPolicy: resolveBehavioralPolicy(
          this.ctx.db,
          ownerUserId,
          config["behavioralProfile"] != null && BehavioralProfileId.safeParse(config["behavioralProfile"]).success
            ? { profileId: BehavioralProfileId.parse(config["behavioralProfile"]) }
            : null,
          // Workflow runs the conversational tool loop: no investigation
          // stage policies to freeze or verify (same shape as chat).
          ((config["workScope"] as string) ?? "chat") === "chat" || config["workScope"] === "workflow"
            ? undefined
            : INVESTIGATION_STAGES,
        ).accepted,
      },
    });
    // A chat-bound schedule continues its chat; otherwise each occurrence
    // creates its own conversation (self-contained reports). Chat/branch
    // creation happens INSIDE the turn transaction: a crash between
    // createChat and run creation previously leaked an orphaned
    // "Scheduled: …" chat with no run pointing at it.
    //
    // The scheduled prompt is a real user message anchored at the branch's
    // current head, plus an assistant placeholder bound to
    // runs.assistant_message_id BEFORE the worker can claim — without the
    // placeholder, execute-turn fell back to assistantMessageId = run.id
    // (zero message rows) and the model's reply was never persisted.
    const promptText = (config["text"] as string) ?? "";
    let chatId = job.chat_id;
    let branchId: string;
    let enqueueRun: string | null = null;
    this.ctx.db.transaction(() => {
      if (chatId) {
        const chat = repo.conversations.getChat(chatId);
        if (!chat) throw new Error("scheduled chat " + chatId + " no longer exists");
        branchId = chat.active_branch_id ?? repo.conversations.listBranches(chatId)[0]?.id ?? repo.conversations.createBranch(chatId, null, null).id;
      } else {
        const created = repo.conversations.createChat("Scheduled: " + job.name, null);
        chatId = created.id;
        branchId = created.active_branch_id!;
      }
      const currentHead = repo.conversations.getBranch(branchId)?.head_message_id ?? null;
      const userMessage = promptText.trim()
        ? repo.conversations.appendMessage({
            chatId,
            branchId,
            parentMessageId: currentHead,
            role: "user",
            content: promptText,
            status: "complete",
            settings: { scheduled: true, scheduleId: job.id },
          })
        : null;
      const assistantMessage = repo.conversations.appendMessage({
        chatId,
        branchId,
        parentMessageId: userMessage?.id ?? currentHead,
        role: "assistant",
        content: "",
        status: "streaming",
        settings: { scheduled: true, scheduleId: job.id },
      });
      repo.conversations.setBranchHead(branchId, assistantMessage.id);
      const created = repo.runs.createRun({
        chatId,
        branchId,
        parentMessageId: userMessage?.id ?? null,
        workScope: WorkScope.catch("chat").parse((frozen["workScope"] as string | undefined) ?? "chat"),
        connectionId: (frozen["connectionId"] as string | null) ?? null,
        modelId: (frozen["modelId"] as string | null) ?? null,
        frozenInput: frozen,
        budget: {
          maxModelCalls: job.max_model_calls ?? 10,
          maxToolReads: 20,
          maxWallClockMs: job.max_duration_ms ?? 10 * 60_000,
          // The schedule's monetary cap is enforced at dispatch reservation
          // time (dispatch-attempt.ts); stored-and-displayed-but-never-checked
          // was a placebo.
          maxCostAmount: job.max_cost_amount ?? null,
          maxCostCurrency: job.max_cost_currency ?? null,
        },
      });
      // Bind the reply destination BEFORE the worker can claim the run —
      // finalize writes the answer into THIS message row.
      this.ctx.db
        .prepare("UPDATE runs SET assistant_message_id = ? WHERE id = ?")
        .run(assistantMessage.id, created.id);
      markOccurrenceQueued(store, job.id, occurrence.toISOString(), created.id);
      enqueueRun = created.id;
    })();
    // The durable queue polls; no in-process wake is needed, but the call is
    // kept out of the transaction so a rolled-back turn never enqueues a
    // phantom run.
    const wake = this.ctx.enqueueRun;
    if (enqueueRun && wake) wake(enqueueRun);
  }

  /** Automations pass: claim due scheduled occurrences and enqueue each as
   * a normal durable run on the existing engine. Runs execute with the
   * schedule's frozen input and budget; the run engine owns leases,
   * recovery and cancellation, so scheduling adds no execution authority
   * of its own and no shell-out. Failures are logged, never fatal to the
   * poll loop; the occurrence row records the error for history. */
  private tickAutomations(): void {
    const store = { db: this.ctx.db };
    let claims;
    try {
      claims = tickScheduler(store, new Date(this.now()));
    } catch (err) {
      console.error("[noesis-worker] automations tick error:", safeProviderError(err));
      return;
    }
    for (const { job, occurrence } of claims) {
      try {
        this.enqueueOccurrenceRun(store, job, occurrence);
      } catch (err) {
        console.error("[noesis-worker] automation enqueue error:", safeProviderError(err));
        markOccurrenceFinished(store, job.id, occurrence.toISOString(), "failed", safeProviderError(err));
      }
    }
    // Run-Now pickup: operator-triggered claims (POST /automations/:id/run)
    // are inserted directly in 'claimed' state without going through the
    // cron window — pick them up here and enqueue through the same path.
    // No `j.enabled = 1` filter (P0-4d): Run-Now on a paused schedule is
    // standard operator UX — the pause governs the CRON fire, not explicit
    // manual runs. The route itself gates on enabled state as it chooses.
    const manual = store.db
      .prepare(
        `SELECT r.schedule_id, r.scheduled_for FROM scheduled_job_runs r
         JOIN scheduled_jobs j ON j.id = r.schedule_id
         WHERE r.state = 'claimed' AND r.run_id IS NULL
         ORDER BY r.claimed_at ASC LIMIT 8`,
      )
      .all() as Array<{ schedule_id: string; scheduled_for: string }>;
    for (const m of manual) {
      const job = getSchedule(store, m.schedule_id);
      if (!job) continue;
      try {
        this.enqueueOccurrenceRun(store, job, new Date(m.scheduled_for));
      } catch (err) {
        console.error("[noesis-worker] manual enqueue error:", safeProviderError(err));
        markOccurrenceFinished(store, job.id, m.scheduled_for, "failed", safeProviderError(err));
      }
    }
    // Crash recovery: claims older than 10 minutes with no finished run get
    // marked failed (the run engine's own fencing governs the original run;
    // this repairs only the scheduler's history). Honest failure beats a
    // silent zombie claim.
    for (const stale of staleClaims(store, 10 * 60_000, new Date(this.now()))) {
      markOccurrenceFinished(store, stale.schedule_id, stale.scheduled_for, "failed", "worker restart left the occurrence unresolved");
    }
  }

  /** Abort an in-flight root or child run. Returns false when not active on this worker. */
  abortRun(runId: string): boolean {
    const controller = this.activeRuns.get(runId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  /** Number of currently active top-level run tasks on this worker. */
  activeCount(): number {
    return this.activeTasks.size;
  }

  /** Run a single poll + recovery pass (public for deterministic testing). */
  async tick(): Promise<void> {
    if (!this.running) return;
    try {
      // Maintenance runs on its own interval (audit Edit 2.2); the claim
      // loop only drains the queue. A tests/legacy direct tick() still
      // performs one maintenance pass for parity.
      if (!this.maintenanceTimer) {
        this.recoverExpired();
        this.tickAutomations();
      }
      const capacity = Math.max(0, this.maxActiveRuns - this.activeTasks.size);
      if (capacity > 0) {
        const repo = this.repo;
        const queued = repo.runs.listQueuedRuns(Math.min(this.pollBatchSize, capacity));
        for (const run of queued) {
          if (!this.running || this.activeTasks.size >= this.maxActiveRuns) break;
          const claimed = repo.runs.claimRun(run.id, this.workerId, this.leaseMs, this.now());
          if (!claimed) continue;
          const claimedRow = repo.runs.getRun(run.id);
          if (!claimedRow) continue;

          const task = this.runWithLease(run.id, claimedRow.fencing_generation).finally(() => {
            this.activeTasks.delete(task);
          });
          this.activeTasks.add(task);
        }
      }
    } catch (err) {
      // Structured redacted logging; keep scheduler alive.
      console.error("[noesis-worker] poll error:", safeProviderError(err));
    }
    if (this.running) {
      this.timer = setTimeout(() => void this.tick(), this.pollMs);
      this.timer.unref?.();
    }
  }

  /**
   * Recover expired leases (both root and child runs):
   * - Any `dispatched` attempt on an expired lease becomes `uncertain` (never replayed!).
   * - Any expired `running` run with no uncertain attempt is failed cleanly if its lease
   *   expired without renewal (never leaving zombie running rows).
   */
  recoverExpired(): void {
    const nowMs = this.now();
    // Root attempts change only inside the conditional recovery transaction.
    // 1. Handle children whose execution has ended.
    const orphanedChildren = this.ctx.db
      .prepare(
        `SELECT c.id FROM runs c
         LEFT JOIN runs p ON p.id = c.root_run_id
         WHERE c.parent_run_id IS NOT NULL
           AND c.state IN ('queued', 'running')
           AND (
             (c.lease_expires_at IS NOT NULL AND c.lease_expires_at < ?)
             OR (p.id IS NOT NULL AND p.state IN ('completed', 'partial', 'failed', 'cancelled'))
           )`,
      )
      .all(nowMs) as Array<{ id: string }>;
    const repo = this.repo;
    for (const child of orphanedChildren) {
      // Conditional child recovery: eligibility (own expired lease vs parent
      // terminal) and the write are rechecked transactionally in the store, so
      // a child renewal, a fresh claim, or a concurrent terminal after
      // discovery is a no-op. Dispatched attempts without a receipt become
      // uncertain in the same transaction; no user-visible message is created.
      const childOutcome = repo.runs.recoverExpiredChild({
        runId: child.id,
        cutoffMs: nowMs,
        nowMs,
      });
      // Structured recovery log: owning operation + safe IDs only (no
      // prompts, tool args, or user content).
      if (childOutcome.ok) console.error(`[noesis-worker] recovered child run runId=${child.id} reason=lease_expired_or_parent_terminal`);
    }

    // 2. Recover EVERY expired root run (chat/investigation/image alike): a run
    // whose lease lapsed without renewal belongs to a dead worker. Candidates
    // are discovered with their observed owner/generation; the actual write is
    // a conditional recovery in the runs store that rechecks running state,
    // root role, exact owner, generation and lease expiry inside one
    // transaction. A renewal or a replacement claim (generation 2) makes the
    // recovery a no-op, so stale recovery can never clobber a live worker or
    // a newly claimed generation. Image rows keep their specific error text.
    const expiredRuns = this.ctx.db
      .prepare(
        `SELECT id, lease_owner, fencing_generation FROM runs
         WHERE state = 'running' AND parent_run_id IS NULL
           AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`,
      )
      .all(nowMs) as Array<{ id: string; lease_owner: string; fencing_generation: number }>;
    for (const row of expiredRuns) {
      const rootOutcome = repo.runs.recoverExpiredRoot({
        runId: row.id,
        owner: row.lease_owner,
        fencingGeneration: row.fencing_generation,
        cutoffMs: nowMs,
        nowMs,
        error: "Worker lease expired while the run was in flight; its outcome is unknown and it was not replayed",
        imageError: "Worker lease expired during image operation; outcome unknown",
      });
      if (rootOutcome.ok) console.error(`[noesis-worker] recovered root run runId=${row.id} reason=lease_expired_outcome_unknown`);
    }
  }

  private async runWithLease(runId: string, fencingGeneration: number): Promise<void> {
    // Diagnosis-only lifecycle tracing (NOESIS_WORKER_TRACE=1): when a run
    // stalls on a loaded CI runner this records claim→execute→finalize with
    // timestamps, so the stall point is observable from the server log.
    const trace = process.env["NOESIS_WORKER_TRACE"] === "1";
    const t0 = Date.now();
    if (trace) console.log(`[worker-trace] claim ${runId} at ${t0}`);
    const controller = new AbortController();
    this.activeRuns.set(runId, controller);
    const repo = this.repo;
    const lease = { owner: this.workerId, fencingGeneration };

    // Automations bookkeeping: the run is now actively executing, so its
    // owning occurrence moves queued → running (P0-4: history must show
    // the true lifecycle, and stale-claim matching depends on this state).
    try {
      this.ctx.db
        .prepare("UPDATE scheduled_job_runs SET state = 'running', started_at = ? WHERE run_id = ? AND state = 'queued'")
        .run(new Date(this.now()).toISOString(), runId);
    } catch {
      // not an automation run — ignore
    }

    // Periodically renew the lease at 1/3 of leaseMs; abort immediately if lease is lost.
    // The abort carries a distinct reason so executors can distinguish lease
    // loss (fenced out — must DISCARD buffered deltas) from ordinary
    // cancellation/timeout (must flush/cancel normally). See dispatch-attempt.
    const renewIntervalMs = Math.max(50, Math.floor(this.leaseMs / 3));
    const renewTimer = setInterval(() => {
      if (controller.signal.aborted) return;
      try {
        const ok = repo.runs.renewLease(runId, this.workerId, this.leaseMs, fencingGeneration, this.now());
        if (!ok) {
          if (trace) console.log(`[worker-trace] lease-lost ${runId} after ${Date.now() - t0}ms — aborting`);
          controller.abort("lease_lost");
        }
      } catch (renewErr) {
        if (trace) console.log(`[worker-trace] renew-error ${runId}: ${renewErr instanceof Error ? renewErr.message : String(renewErr)}`);
        controller.abort("lease_lost");
      }
    }, renewIntervalMs);
    renewTimer.unref?.();

    try {
      const runRow = repo.runs.getRun(runId);
      // ONE decode path for persisted accepted input (§A):
      // Routing-only classification (§A): which executor owns the run. This
      // grants NO execution authority — each executor decodes through
      // decodeAcceptedInput and fails closed on unbound/unknown shapes.
      const frozenOp = readAcceptedOperation(runRow?.frozen_input_json);
      if (frozenOp === "image_generate" || frozenOp === "image_edit") {
        await executeImageRun(
          { db: this.ctx.db, vault: this.ctx.vault, blobs: this.ctx.blobs, now: this.now },
          runId,
          controller.signal,
          lease,
        );
      } else {
        await executeClaimedRun(
          {
            db: this.ctx.db,
            sources: this.ctx.sources,
            mcp: this.ctx.mcp,
            vault: this.ctx.vault,
            blobs: this.ctx.blobs,
            toolResultCache: this.toolResultCache,
            registerChildAbort: (childRunId, childCtrl) => {
              this.activeRuns.set(childRunId, childCtrl);
              return () => {
                this.activeRuns.delete(childRunId);
              };
            },
          },
          runId,
          controller.signal,
          lease,
        );
      }
    } catch (err) {
      if (trace) console.log(`[worker-trace] error ${runId} after ${Date.now() - t0}ms: ${err instanceof Error ? err.message : String(err)}`);
      // Mark any still-dispatched attempt uncertain — but only if THIS lease
      // still owns the run: after lease expiry another worker owns it, and
      // an unfenced UPDATE here corrupted the new owner's attempt state.
      const uncertain = this.ctx.db
        .prepare(
          "SELECT a.id FROM attempts a JOIN runs r ON r.id = a.run_id WHERE a.run_id = ? AND a.state IN ('reserved','dispatched') AND r.lease_owner = ? AND r.fencing_generation = ? ORDER BY a.created_at DESC LIMIT 1",
        )
        .get(runId, lease.owner, lease.fencingGeneration) as { id: string } | undefined;
      if (uncertain) {
        this.ctx.db.prepare("UPDATE attempts SET state = 'uncertain', outcome_unknown = 1 WHERE id = ?").run(uncertain.id);
      }
      repo.runs.finalizeRunFenced({
        runId,
        state: "failed",
        error: safeProviderError(err),
        leaseOwner: lease.owner,
        fencingGeneration: lease.fencingGeneration,
      });
    } finally {
      clearInterval(renewTimer);
      this.activeRuns.delete(runId);
      if (trace) console.log(`[worker-trace] done ${runId} after ${Date.now() - t0}ms`);
      // Automations: mark the owning occurrence terminal from the run's
      // final state, so schedule history reflects what actually happened.
      try {
        const store = { db: this.ctx.db };
        const occ = this.ctx.db
          .prepare("SELECT schedule_id, scheduled_for FROM scheduled_job_runs WHERE run_id = ? AND state IN ('queued', 'running') ORDER BY claimed_at DESC LIMIT 1")
          .get(runId) as { schedule_id: string; scheduled_for: string } | undefined;
        if (occ) {
          // Guard: the run can be cascade-deleted mid-flight (chat
          // deletion); final.state dereference threw a TypeError here.
          const final = this.ctx.db.prepare("SELECT state, error FROM runs WHERE id = ?").get(runId) as { state: string; error: string | null } | undefined;
          if (!final) {
            markOccurrenceFinished(store, occ.schedule_id, occ.scheduled_for, "failed", "run deleted before completion");
          } else {
            // partial is a distinct outcome (degraded-but-real output),
            // not a generic failure.
            const occState = final.state === "completed" ? "completed" : final.state === "cancelled" ? "cancelled" : final.state === "partial" ? "partial" : "failed";
            markOccurrenceFinished(
              store,
              occ.schedule_id,
              occ.scheduled_for,
              occState,
              final.state === "completed" ? undefined : final.error ?? `run ended ${final.state}`,
            );
          }
        }
      } catch (err) {
        console.error("[noesis-worker] occurrence finalize error:", safeProviderError(err));
      }
    }
  }
}
