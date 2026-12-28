import type Database from "better-sqlite3";
import { newId } from "@noesis/sources/util";
import type { Budget, WorkScope } from "@noesis/contracts";
import type { ConversationStore } from "./conversations.js";

export interface RunRow {
  id: string;
  chat_id: string;
  branch_id: string;
  parent_message_id: string | null;
  state: string;
  state_version: number;
  work_scope: string;
  connection_id: string | null;
  model_id: string | null;
  /** Aviarchy project binding (artifact-producing scopes; NULL = legacy or
   * chat-scope). Provenance authority for generated document versions. */
  binding_id?: string | null;
  budget_json: string;
  frozen_input_json: string | null;
  consumed_json: string;
  assistant_message_id?: string | null;
  lease_owner: string | null;
  lease_expires_at: number | null;
  fencing_generation: number;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  parent_run_id?: string | null;
  root_run_id?: string | null;
  objective?: string | null;
}

export class FencedRollbackError extends Error {
  constructor(public readonly reason: "lease_lost" | "lease_expired" | "already_terminal" | "aborted") {
    super(`Fenced transaction rolled back: ${reason}`);
    this.name = "FencedRollbackError";
  }
}

/**
 * In-process notification bus (audit Perf-4): SSE streams subscribe per
 * runId and flush immediately when an event commits, instead of polling
 * SQLite every 250 ms (~8 queries/sec per connected stream). Zero deps —
 * a keyed Set of listeners; exceptions in a listener never break the
 * writer that notified it.
 */
export class RunEventBus {
  private listeners = new Map<string, Set<() => void>>();
  subscribe(runId: string, notify: () => void): () => void {
    let set = this.listeners.get(runId);
    if (!set) {
      set = new Set();
      this.listeners.set(runId, set);
    }
    set.add(notify);
    return () => {
      set.delete(notify);
      if (set.size === 0) this.listeners.delete(runId);
    };
  }
  emit(runId: string): void {
    const set = this.listeners.get(runId);
    if (!set) return;
    for (const notify of set) {
      try {
        notify();
      } catch {
        // Listener disconnects are expected; never propagate into writes.
      }
    }
  }
}

/**
 * One bus per database HANDLE (audit round-3): the route layer, worker and
 * executors each construct their own Repository/RunStore over the same
 * BetterSQLite3 handle — a per-store bus would split writers from
 * subscribers and the SSE wake-up would never fire. Keyed on the handle,
 * all stores in the process that share a database share a bus. (Different
 * handles/processes still need a bounded polling fallback — see routes.)
 */
const eventBusesByHandle = new WeakMap<Database.Database, RunEventBus>();

function eventBusFor(db: Database.Database): RunEventBus {
  let bus = eventBusesByHandle.get(db);
  if (!bus) {
    bus = new RunEventBus();
    eventBusesByHandle.set(db, bus);
  }
  return bus;
}

export class RunStore {
  /** Fired AFTER an appendEventAuto transaction commits, for SSE wake-ups. */
  readonly eventBus: RunEventBus;
  /** better-sqlite3 nests transactions as savepoints; depth 1 = outermost. */
  private txDepth = 0;
  constructor(
    private readonly db: Database.Database,
    private readonly conversations: Pick<ConversationStore, "updateMessageContent" | "appendMessageSettings" | "updateMessageUsage">,
  ) {
    this.eventBus = eventBusFor(db);
  }

  createRun(input: {
    chatId: string;
    branchId: string;
    parentMessageId: string | null;
    workScope: WorkScope;
    connectionId: string | null;
    modelId: string | null;
    /** Revision accepted for THIS run's destination (null = legacy row). */
    connectionConfigRevision?: number | null;
    /** Aviarchy project binding for artifact-producing scopes. Nullable for
     * legacy rows and chat-scope runs. */
    bindingId?: string | null;
    budget: Budget;
    frozenInput: unknown;
  }): RunRow {
    const id = newId("run");
    const now = new Date().toISOString();
    // Provenance guard: a binding is meaningful (and contract-required) for
    // the artifact-producing scopes; chat scope is Noesis-internal work and
    // is never binding-scoped. Reject the mismatch at creation instead of
    // storing authority that dispatch will refuse.
    const ARTIFACT_SCOPES: Record<string, true> = { investigate: true, review: true, write: true };
    if (input.bindingId != null && !ARTIFACT_SCOPES[input.workScope]) {
      throw new Error(`binding_id requires an artifact-producing workScope (investigate|review|write), got '${input.workScope}'`);
    }
    this.db.prepare(
      `INSERT INTO runs (id, chat_id, branch_id, parent_message_id, state, state_version, work_scope, connection_id, model_id, binding_id,
        budget_json, frozen_input_json, consumed_json, lease_owner, lease_expires_at, fencing_generation, error, created_at, started_at, finished_at)
       VALUES (?, ?, ?, ?, 'queued', 1, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL, ?, NULL, NULL)`,
    ).run(
      id, input.chatId, input.branchId, input.parentMessageId, input.workScope, input.connectionId, input.modelId, input.bindingId ?? null,
      JSON.stringify(input.budget), JSON.stringify(input.frozenInput),
      JSON.stringify({ modelCalls: 0, toolReads: 0, activeWallClockMs: 0, inputTokens: 0, outputTokens: 0 }), now,
    );
    return this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as RunRow;
  }

  getRun(id: string): RunRow | null {
    return this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | null;
  }

  listRunsByChat(chatId: string): RunRow[] {
    return this.db.prepare("SELECT * FROM runs WHERE chat_id = ? ORDER BY created_at").all(chatId) as RunRow[];
  }

  listQueuedRuns(limit = 20): RunRow[] {
    return this.db.prepare("SELECT * FROM runs WHERE state = 'queued' ORDER BY created_at LIMIT ?").all(limit) as RunRow[];
  }

  updateRunState(id: string, state: string, expectedVersion: number, error?: string | null): boolean {
    const now = new Date().toISOString();
    const terminal = state === "completed" || state === "partial" || state === "failed" || state === "cancelled";
    const result = this.db.prepare(
      `UPDATE runs SET state = ?, state_version = state_version + 1, error = ?, finished_at = CASE WHEN ? THEN ? ELSE finished_at END,
       lease_owner = CASE WHEN ? THEN NULL ELSE lease_owner END,
       lease_expires_at = CASE WHEN ? THEN NULL ELSE lease_expires_at END
       WHERE id = ? AND state_version = ? AND state NOT IN ('completed','partial','failed','cancelled')`,
    ).run(state, error ?? null, terminal ? 1 : 0, now, terminal ? 1 : 0, terminal ? 1 : 0, id, expectedVersion);
    return result.changes > 0;
  }

  claimRun(id: string, owner: string, leaseMs: number, nowMs = Date.now()): boolean {
    const result = this.db.prepare(
      `UPDATE runs SET lease_owner = ?, lease_expires_at = ?, fencing_generation = fencing_generation + 1,
       state = CASE WHEN state = 'queued' THEN 'running' ELSE state END,
       state_version = state_version + CASE WHEN state = 'queued' THEN 1 ELSE 0 END,
       started_at = CASE WHEN started_at IS NULL THEN ? ELSE started_at END
       WHERE id = ?
         AND state NOT IN ('completed','partial','failed','cancelled')
         AND (lease_owner IS NULL OR lease_expires_at < ? OR lease_owner = ?)`,
    ).run(owner, nowMs + leaseMs, new Date(nowMs).toISOString(), id, nowMs, owner);
    return result.changes > 0;
  }

  renewLease(id: string, owner: string, leaseMs: number, expectedFencing?: number, nowMs = Date.now()): boolean {
    if (expectedFencing !== undefined) {
      const result = this.db.prepare(
        `UPDATE runs SET lease_expires_at = ?
         WHERE id = ? AND lease_owner = ? AND fencing_generation = ?
           AND state NOT IN ('completed','partial','failed','cancelled')`,
      ).run(nowMs + leaseMs, id, owner, expectedFencing);
      return result.changes > 0;
    }
    const result = this.db.prepare(
      `UPDATE runs SET lease_expires_at = ?
       WHERE id = ? AND lease_owner = ?
         AND state NOT IN ('completed','partial','failed','cancelled')`,
    ).run(nowMs + leaseMs, id, owner);
    return result.changes > 0;
  }

  /**
   * Recover one expired-lease root run conditionally. Rechecks, inside the
   * finalize transaction, that the run is still a running non-child with the
   * exact observed owner/generation and a lease that is still expired at the
   * cutoff. A renewed lease, a replacement claim (new generation or owner), or
   * a concurrent terminal makes this a no-op. On success the run, its
   * dispatched attempt, the assistant placeholder and the terminal event are
   * written in one transaction (no replay, no redispatch).
   */
  recoverExpiredRoot(input: {
    runId: string;
    owner: string;
    fencingGeneration: number;
    cutoffMs: number;
    nowMs: number;
    error: string;
    imageError?: string;
  }): { ok: true } | { ok: false; reason: "replaced" | "renewed" | "not_applicable" } {
    const tx = this.db.transaction(() => {
      const run = this.getRun(input.runId);
      if (!run) return { ok: false as const, reason: "not_applicable" as const };
      if (run.state !== "running" || run.parent_run_id != null) {
        return { ok: false as const, reason: "not_applicable" as const };
      }
      if (run.lease_owner !== input.owner || run.fencing_generation !== input.fencingGeneration) {
        return { ok: false as const, reason: "replaced" as const };
      }
      if (run.lease_expires_at === null || run.lease_expires_at >= input.cutoffMs) {
        return { ok: false as const, reason: "renewed" as const };
      }
      // 1. Fenced, conditionally authorized run write (owner/generation/lease checked again inside).
      // Image rows keep their specific outcome-unknown error text.
      const upd = this.db
        .prepare(
          `UPDATE runs SET state = 'failed', state_version = state_version + 1,
           error = CASE
             WHEN (? IS NOT NULL AND json_extract(frozen_input_json, '$.operation') IN ('image_generate','image_edit'))
               THEN ? ELSE ? END,
           finished_at = ?,
           lease_owner = NULL, lease_expires_at = NULL
           WHERE id = ? AND state = 'running' AND parent_run_id IS NULL
             AND lease_owner = ? AND fencing_generation = ? AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`,
        )
        .run(
          input.imageError ?? null,
          input.imageError ?? null,
          input.error,
          new Date(input.nowMs).toISOString(),
          input.runId,
          input.owner,
          input.fencingGeneration,
          input.cutoffMs,
        );
      if (upd.changes !== 1) return { ok: false as const, reason: "replaced" as const };
      // §7: the root's turn grants die with the run here too (lease-loss
      // failure path) — same rule as finalizeRunFenced.
      this.db
        .prepare(
          `UPDATE grants SET revoked_at = ? WHERE subject_kind = 'mcp_server' AND scope = 'turn' AND scope_id = ? AND revoked_at IS NULL`,
        )
        .run(new Date(input.nowMs).toISOString(), input.runId);
      // 2. Attempts that were still dispatched under this exact lease become
      // uncertain; never replayed, never re-marked after a receipt.
      this.db
        .prepare(
          `UPDATE attempts SET state = 'uncertain', outcome_unknown = 1
           WHERE run_id = ? AND state = 'dispatched' AND outcome_unknown = 0 AND received_at IS NULL`,
        )
        .run(input.runId);
      // 3. Assistant placeholder: never a dangling streaming message.
      const assistantId = run.assistant_message_id ?? null;
      if (assistantId) {
        this.db
          .prepare(
            `UPDATE messages SET status = CASE WHEN content != '' THEN 'partial' ELSE 'failed' END
             WHERE id = ? AND status = 'streaming'`,
          )
          .run(assistantId);
      }
      // An unlinked run (including images) owns no chat placeholder.
      // 4. Exactly one authoritative terminal (appendEventAuto dedupes).
      this.appendEventAuto(input.runId, "terminal", {
        state: "failed",
        reason: this.getRun(input.runId)?.error ?? input.error,
        ...(assistantId ? { finalMessageId: assistantId } : {}),
      });
      return { ok: true as const };
    });
    return tx();
  }

  /**
   * Recover one child run conditionally, with the same transactional recheck
   * as root recovery. Eligible when the child's own lease expired OR its
   * parent/root has reached a terminal state — both rechecked inside the
   * transaction, so a child renewal, a fresh claim, or a concurrent terminal
   * makes this a no-op. Dispatched attempts without a receipt become
   * uncertain inside the same transaction (no replay); valid receipts are
   * untouched. No user-visible message is created.
   */
  recoverExpiredChild(input: {
    runId: string;
    cutoffMs: number;
    nowMs: number;
  }): { ok: true } | { ok: false; reason: "replaced" | "renewed" | "not_applicable" } {
    const tx = this.db.transaction(() => {
      const run = this.getRun(input.runId);
      if (!run) return { ok: false as const, reason: "not_applicable" as const };
      if (run.state !== "running" && run.state !== "queued") {
        return { ok: false as const, reason: "not_applicable" as const };
      }
      if (run.parent_run_id == null) return { ok: false as const, reason: "not_applicable" as const };
      // Re-evaluate both discovery conditions here. A child copies the
      // root lease at dispatch, but the heartbeat renews only the root.
      const root = run.root_run_id ? this.getRun(run.root_run_id) : null;
      const inheritedLeaseLive = root?.state === "running" && root.lease_owner != null &&
        root.lease_owner === run.lease_owner && root.fencing_generation === run.fencing_generation &&
        root.lease_expires_at != null && root.lease_expires_at >= input.cutoffMs;
      const childLeaseLive = run.lease_expires_at != null && run.lease_expires_at >= input.cutoffMs;
      if (inheritedLeaseLive || childLeaseLive) return { ok: false as const, reason: "renewed" as const };
      const rootTerminal = root && ["completed", "partial", "failed", "cancelled"].includes(root.state);
      if (run.lease_expires_at == null && !rootTerminal) {
        return { ok: false as const, reason: "not_applicable" as const };
      }
      const upd = this.db
        .prepare(
          `UPDATE runs SET state = 'failed', state_version = state_version + 1,
           error = 'Lease expired or parent terminated', finished_at = ?,
           lease_owner = NULL, lease_expires_at = NULL
           WHERE id = ? AND state IN ('running','queued')
             AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at < ?)`,
        )
        .run(new Date(input.nowMs).toISOString(), input.runId, input.nowMs);
      if (upd.changes !== 1) return { ok: false as const, reason: "replaced" as const };
      this.db
        .prepare(
          `UPDATE attempts SET state = 'uncertain', outcome_unknown = 1
           WHERE run_id = ? AND state = 'dispatched' AND outcome_unknown = 0 AND received_at IS NULL`,
        )
        .run(input.runId);
      // §7: turn grants die with a lease-expired child run as well.
      this.db
        .prepare(
          `UPDATE grants SET revoked_at = ? WHERE subject_kind = 'mcp_server' AND scope = 'turn' AND scope_id = ? AND revoked_at IS NULL`,
        )
        .run(new Date(input.nowMs).toISOString(), input.runId);
      // Child contract: no user-visible message, terminal event only.
      this.appendEventAuto(input.runId, "terminal", { state: "failed", reason: "Lease expired or parent terminated" });
      return { ok: true as const };
    });
    return tx();
  }

  finalizeRunFenced(input: {
    runId: string;
    state: "completed" | "partial" | "failed" | "cancelled";
    error?: string | null;
    leaseOwner?: string;
    fencingGeneration?: number;
    nowMs?: number;
    assistantMessageId?: string;
    finalContent?: string;
    messageStatus?: string;
    settingsPatch?: Record<string, unknown>;
    usage?: { inputTokens?: number | null; outputTokens?: number | null; reasoningTokens?: number | null } | null;
    terminalPayload?: Record<string, unknown>;
    onAuthorized?: () => void;
  }): { ok: true; seq: number | null } | { ok: false; reason: "not_found" | "already_terminal" | "lease_lost" | "lease_expired" | "aborted" } {
    const tx = this.db.transaction(() => {
      const run = this.getRun(input.runId);
      if (!run) return { ok: false as const, reason: "not_found" as const };
      if (["completed", "partial", "failed", "cancelled"].includes(run.state)) {
        return { ok: false as const, reason: "already_terminal" as const };
      }
      const isFenced = input.leaseOwner !== undefined && input.fencingGeneration !== undefined;
      if (isFenced) {
        if (run.lease_owner !== input.leaseOwner || run.fencing_generation !== input.fencingGeneration) {
          return { ok: false as const, reason: "lease_lost" as const };
        }
        if (input.nowMs !== undefined && run.lease_expires_at !== null && run.lease_expires_at < input.nowMs) {
          return { ok: false as const, reason: "lease_expired" as const };
        }
      }
      const now = new Date(input.nowMs ?? Date.now()).toISOString();
      // §7 Allow-once expiry: turn-scoped grants die with their root run —
      // success, partial, failure or cancellation. One UPDATE inside the
      // same finalize transaction; a crash before finalize leaves the grant
      // revocable through Settings (never silently permanent).
      this.db
        .prepare(
          `UPDATE grants SET revoked_at = ? WHERE subject_kind = 'mcp_server' AND scope = 'turn' AND scope_id = ? AND revoked_at IS NULL`,
        )
        .run(now, input.runId);
      if (input.onAuthorized) input.onAuthorized();
      if (input.assistantMessageId && input.finalContent !== undefined && input.messageStatus) {
        this.conversations.updateMessageContent(input.assistantMessageId, input.finalContent, input.messageStatus);
      }
      if (input.assistantMessageId && input.settingsPatch) {
        this.conversations.appendMessageSettings(input.assistantMessageId, input.settingsPatch);
      }
      if (input.assistantMessageId && input.usage) {
        this.conversations.updateMessageUsage(input.assistantMessageId, input.usage);
      }
      const upd = isFenced
        ? this.db.prepare(
            `UPDATE runs SET state = ?, state_version = state_version + 1, error = ?, finished_at = ?,
             lease_owner = NULL, lease_expires_at = NULL
             WHERE id = ? AND lease_owner = ? AND fencing_generation = ?
               AND state NOT IN ('completed','partial','failed','cancelled')`,
          ).run(input.state, input.error ?? null, now, input.runId, input.leaseOwner, input.fencingGeneration)
        : this.db.prepare(
            `UPDATE runs SET state = ?, state_version = state_version + 1, error = ?, finished_at = ?,
             lease_owner = NULL, lease_expires_at = NULL
             WHERE id = ? AND state NOT IN ('completed','partial','failed','cancelled')`,
          ).run(input.state, input.error ?? null, now, input.runId);
      if (upd.changes !== 1) throw new FencedRollbackError("lease_lost");
      const seq = this.appendEventAuto(input.runId, "terminal", {
        state: input.state,
        ...(input.error ? { reason: input.error } : {}),
        ...(input.assistantMessageId ? { finalMessageId: input.assistantMessageId } : {}),
        ...input.terminalPayload,
      });
      return { ok: true as const, seq };
    });
    try {
      return tx();
    } catch (err) {
      if (err instanceof FencedRollbackError) return { ok: false as const, reason: err.reason };
      throw err;
    }
  }

  cancelRunAtomic(runId: string, expectedStateVersion: number, reason = "cancelled by user"): { ok: true } | { ok: false; reason: "not_found" | "version_mismatch" | "already_terminal" } {
    const tx = this.db.transaction(() => {
      const run = this.getRun(runId);
      if (!run) return { ok: false as const, reason: "not_found" as const };
      if (run.state_version !== expectedStateVersion) return { ok: false as const, reason: "version_mismatch" as const };
      if (["completed", "partial", "failed", "cancelled"].includes(run.state)) {
        return { ok: false as const, reason: "already_terminal" as const };
      }
      const now = new Date().toISOString();
      this.db.prepare(
        `UPDATE runs SET state = 'cancelled', state_version = state_version + 1, error = ?, finished_at = ?,
         lease_owner = NULL, lease_expires_at = NULL
         WHERE id = ? AND state_version = ?`,
      ).run(reason, now, runId, expectedStateVersion);
      // P0 §1.3: turn grants die with the run on EVERY terminal transition —
      // cancellation included. Same transaction as the state change; a
      // cancelled run can never authorize another invocation.
      this.db
        .prepare(
          `UPDATE grants SET revoked_at = ? WHERE subject_kind = 'mcp_server' AND scope = 'turn' AND (scope_id = ? OR scope_id IN (SELECT id FROM runs WHERE parent_run_id = ? OR root_run_id = ?)) AND revoked_at IS NULL`,
        )
        .run(now, runId, runId, runId);
      this.db.prepare(
        `UPDATE runs SET state = 'cancelled', state_version = state_version + 1, error = ?, finished_at = ?,
         lease_owner = NULL, lease_expires_at = NULL
         WHERE (parent_run_id = ? OR root_run_id = ?) AND id != ?
           AND state NOT IN ('completed','partial','failed','cancelled')`,
      ).run(reason, now, runId, runId, runId);
      const assistantId = run.assistant_message_id;
      if (assistantId) {
        this.db.prepare("UPDATE messages SET status = 'cancelled' WHERE id = ? AND status = 'streaming'").run(assistantId);
      } else if (run.parent_message_id) {
        // Unlinked-run fallback (image ops, legacy rows): the placeholder is
        // bound at acceptance as the assistant reply to THIS run's user
        // message — never branch-wide "newest streaming assistant", which
        // could cancel an unrelated message from another concurrent run on
        // the same branch. Status matches the linked path: a cancelled run
        // does not become a partial answer.
        const assistant = this.db
          .prepare(
            "SELECT id FROM messages WHERE branch_id = ? AND role = 'assistant' AND status = 'streaming' AND parent_message_id = ? ORDER BY created_at DESC LIMIT 1",
          )
          .get(run.branch_id, run.parent_message_id) as { id: string } | undefined;
        if (assistant) this.db.prepare("UPDATE messages SET status = 'cancelled' WHERE id = ?").run(assistant.id);
      }
      this.appendEventAuto(runId, "terminal", { state: "cancelled", reason });
      return { ok: true as const };
    });
    return tx();
  }

  updateRunConsumed(id: string, consumed: unknown): void {
    this.db.prepare("UPDATE runs SET consumed_json = ? WHERE id = ?").run(JSON.stringify(consumed), id);
  }

  appendEventAuto(runId: string, type: string, payload: unknown): number | null {
    // Emit only when the OUTERMOST transaction commits: better-sqlite3
    // nests via savepoints, so this.txDepth === 1 means the commit is
    // durable. Emitting inside a nested transaction would wake readers for
    // an event that an outer rollback could still erase.
    const tx = this.db.transaction(() => {
      if (type === "terminal") {
        const existing = this.db.prepare("SELECT seq FROM events WHERE run_id = ? AND type = 'terminal' LIMIT 1").get(runId) as { seq: number } | undefined;
        if (existing) return null;
      }
      const row = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM events WHERE run_id = ?").get(runId) as { m: number };
      const seq = row.m + 1;
      this.db.prepare("INSERT INTO events (run_id, seq, type, at, payload_json) VALUES (?, ?, ?, ?, ?)").run(
        runId, seq, type, new Date().toISOString(), JSON.stringify(payload),
      );
      return seq;
    });
    // Truth for "am I nested?" is the DATABASE, not our own counter: outer
    // callers open their own db.transaction() before invoking us.
    const isOutermost = !this.db.inTransaction && this.txDepth === 0;
    this.txDepth += 1;
    let seq: number | null;
    try {
      seq = tx();
    } finally {
      this.txDepth -= 1;
    }
    if (seq !== null && isOutermost) {
      // Outermost (we opened the transaction ourselves): commit is durable —
      // wake subscribers now (Perf-4). When nested (an outer caller's
      // transaction wraps us), do NOT emit: a wake for an event the outer
      // rollback could erase is a phantom notification, and a deferred wake
      // is impossible because the store cannot observe the outer commit.
      // Nested events ride the SSE route's recurring 5 s fallback instead.
      this.eventBus.emit(runId);
    }
    return seq;
  }

  appendEvent(runId: string, seq: number, type: string, payload: unknown): void {
    if (type === "terminal") {
      const existing = this.db.prepare("SELECT seq FROM events WHERE run_id = ? AND type = 'terminal' LIMIT 1").get(runId) as { seq: number } | undefined;
      if (existing) return;
    }
    this.db.prepare("INSERT INTO events (run_id, seq, type, at, payload_json) VALUES (?, ?, ?, ?, ?)").run(
      runId, seq, type, new Date().toISOString(), JSON.stringify(payload),
    );
  }

  nextEventSeq(runId: string): number {
    const row = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM events WHERE run_id = ?").get(runId) as { m: number };
    return row.m + 1;
  }

  listEvents(runId: string, afterSeq: number, limit = 500): Array<{ seq: number; type: string; at: string; payload_json: string }> {
    return this.db
      .prepare("SELECT seq, type, at, payload_json FROM events WHERE run_id = ? AND seq > ? ORDER BY seq LIMIT ?")
      .all(runId, afterSeq, limit) as Array<{ seq: number; type: string; at: string; payload_json: string }>;
  }
}
