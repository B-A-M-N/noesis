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

export class RunStore {
  constructor(
    private readonly db: Database.Database,
    private readonly conversations: Pick<ConversationStore, "updateMessageContent" | "appendMessageSettings" | "updateMessageUsage">,
  ) {}

  createRun(input: {
    chatId: string;
    branchId: string;
    parentMessageId: string | null;
    workScope: WorkScope;
    connectionId: string | null;
    modelId: string | null;
    budget: Budget;
    frozenInput: unknown;
  }): RunRow {
    const id = newId("run");
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO runs (id, chat_id, branch_id, parent_message_id, state, state_version, work_scope, connection_id, model_id,
        budget_json, frozen_input_json, consumed_json, lease_owner, lease_expires_at, fencing_generation, error, created_at, started_at, finished_at)
       VALUES (?, ?, ?, ?, 'queued', 1, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL, ?, NULL, NULL)`,
    ).run(
      id, input.chatId, input.branchId, input.parentMessageId, input.workScope, input.connectionId, input.modelId,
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
    usage?: { inputTokens: number; outputTokens: number; reasoningTokens?: number | null } | null;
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
      this.db.prepare(
        `UPDATE runs SET state = 'cancelled', state_version = state_version + 1, error = ?, finished_at = ?,
         lease_owner = NULL, lease_expires_at = NULL
         WHERE (parent_run_id = ? OR root_run_id = ?) AND id != ?
           AND state NOT IN ('completed','partial','failed','cancelled')`,
      ).run(reason, now, runId, runId, runId);
      const assistantId = run.assistant_message_id;
      if (assistantId) {
        this.db.prepare("UPDATE messages SET status = 'partial' WHERE id = ? AND status = 'streaming'").run(assistantId);
      } else {
        const assistant = this.db
          .prepare("SELECT id FROM messages WHERE branch_id = ? AND role = 'assistant' AND status = 'streaming' ORDER BY created_at DESC LIMIT 1")
          .get(run.branch_id) as { id: string } | undefined;
        if (assistant) this.db.prepare("UPDATE messages SET status = 'partial' WHERE id = ?").run(assistant.id);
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
    return tx();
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
