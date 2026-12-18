import type Database from "better-sqlite3";
import { newId } from "@noesis/sources";
import type { Budget, WorkScope } from "@noesis/contracts";
import { hashSetupSecret } from "../auth/password.js";

export interface ChatRow {
  id: string;
  project_id: string | null;
  title: string;
  archived: number;
  pinned: number;
  temporary?: number;
  temporary_expires_at?: string | null;
  active_branch_id?: string | null;
  created_at: string;
  updated_at: string;
}

export interface BranchRow {
  id: string;
  chat_id: string;
  parent_id: string | null;
  head_message_id: string | null;
  created_at: string;
}

export interface MessageRow {
  id: string;
  chat_id: string;
  branch_id: string;
  parent_message_id: string | null;
  role: string;
  content: string;
  status: string;
  settings_json: string | null;
  usage_json: string | null;
  context_excluded?: number;
  created_at: string;
}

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
  // §7 delegation references. Null for primary runs.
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

export class Repository {
  constructor(private readonly db: Database.Database) {}

  // --- Bootstrap / users ---

  isBootstrapped(): boolean {
    const row = this.db.prepare("SELECT bootstrapped FROM setup_state WHERE id = 1").get() as { bootstrapped: number } | undefined;
    return row != null && row.bootstrapped === 1;
  }

  getSetupSecretHash(): string | null {
    const row = this.db.prepare("SELECT setup_secret_hash FROM setup_state WHERE id = 1").get() as { setup_secret_hash: string | null } | undefined;
    return row?.setup_secret_hash ?? null;
  }

  markBootstrapped(setupSecretHash: string | null): void {
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO setup_state (id, setup_secret_hash, bootstrapped, created_at) VALUES (1, ?, 1, ?)
       ON CONFLICT(id) DO UPDATE SET setup_secret_hash = excluded.setup_secret_hash, bootstrapped = 1`,
    ).run(setupSecretHash, now);
  }

  /**
   * Ensure a locally issued setup secret exists on a fresh install. The
   * secret is generated server-side, only its hash is stored, and the plain
   * value is printed once to the server log. Bootstrap requires it.
   */
  ensureSetupSecretIssued(): string | null {
    if (this.isBootstrapped()) return null;
    const existing = this.getSetupSecretHash();
    if (existing != null) return null;
    const secret = `noesis-setup-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 18)}${Math.random().toString(36).slice(2, 18)}`;
    const hash = hashSetupSecret(secret);
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO setup_state (id, setup_secret_hash, bootstrapped, created_at) VALUES (1, ?, 0, ?)
       ON CONFLICT(id) DO UPDATE SET setup_secret_hash = excluded.setup_secret_hash`,
    ).run(hash, now);
    return secret;
  }

  createUser(passwordHash: string, passwordSalt: string): string {
    const id = newId("user");
    const now = new Date().toISOString();
    this.db.prepare(
      "INSERT INTO users (id, password_hash, password_salt, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run(id, passwordHash, passwordSalt, now, now);
    this.db.prepare(
      "INSERT INTO settings (user_id, updated_at) VALUES (?, ?)",
    ).run(id, now);
    return id;
  }

  getPrimaryUser(): { id: string; password_hash: string; password_salt: string } | null {
    const row = this.db.prepare("SELECT id, password_hash, password_salt FROM users ORDER BY created_at ASC LIMIT 1").get() as
      | { id: string; password_hash: string; password_salt: string }
      | undefined;
    return row ?? null;
  }

  // --- Chats ---

  /** Server-enforced temporary chat lifetime. Default and maximum are server policy. */
  static readonly TEMPORARY_DEFAULT_TTL_MS = 60 * 60 * 1000; // 1 hour
  static readonly TEMPORARY_MAX_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

  createChat(title: string, projectId: string | null, opts: { temporary?: boolean; temporaryExpiresAt?: string | null } = {}): ChatRow {
    const id = newId("chat");
    const now = new Date().toISOString();
    // The server owns the expiry: a client-provided value is clamped to the
    // maximum; when temporary is set without one the default applies. A
    // temporary chat always has a bounded lifetime.
    let expiresAt = opts.temporaryExpiresAt ?? null;
    if (opts.temporary) {
      const requested = expiresAt ? Date.parse(expiresAt) : Date.now() + Repository.TEMPORARY_DEFAULT_TTL_MS;
      const clamped = Math.min(requested, Date.now() + Repository.TEMPORARY_MAX_TTL_MS);
      expiresAt = new Date(clamped).toISOString();
    } else {
      expiresAt = null;
    }
    this.db.prepare(
      "INSERT INTO chats (id, project_id, title, archived, pinned, temporary, temporary_expires_at, created_at, updated_at) VALUES (?, ?, ?, 0, 0, ?, ?, ?, ?)",
    ).run(id, projectId, title, opts.temporary ? 1 : 0, expiresAt, now, now);
    const branchId = newId("branch");
    this.db.prepare(
      "INSERT INTO branches (id, chat_id, parent_id, head_message_id, created_at) VALUES (?, ?, NULL, NULL, ?)",
    ).run(branchId, id, now);
    this.db.prepare("UPDATE chats SET active_branch_id = ? WHERE id = ?").run(branchId, id);
    return this.db.prepare("SELECT * FROM chats WHERE id = ?").get(id) as ChatRow;
  }

  getChat(id: string): ChatRow | null {
    return this.db.prepare("SELECT * FROM chats WHERE id = ?").get(id) as ChatRow | null;
  }

  listChats(includeArchived = false): ChatRow[] {
    const sql = includeArchived
      ? "SELECT * FROM chats WHERE temporary = 0 ORDER BY updated_at DESC"
      : "SELECT * FROM chats WHERE archived = 0 AND temporary = 0 ORDER BY updated_at DESC";
    return this.db.prepare(sql).all() as ChatRow[];
  }

  listTemporaryChats(): ChatRow[] {
    return this.db.prepare("SELECT * FROM chats WHERE temporary = 1 ORDER BY created_at DESC").all() as ChatRow[];
  }

  /** Delete temporary chats past their expiry (or expired-unknown rows) and all dependents. */
  purgeExpiredTemporaryChats(nowIso: string): number {
    // SQLite cascades via foreign keys for rows with FK references to chats.
    // Full-text rows and other non-FK dependents are cleaned explicitly.
    const expired = this.db
      .prepare(
        "SELECT id FROM chats WHERE temporary = 1 AND (temporary_expires_at IS NULL OR temporary_expires_at <= ?)",
      )
      .all(nowIso) as Array<{ id: string }>;
    // Legacy rows with null expiry are quarantined from search immediately
    // (they are already out of listChats) and deleted here: a temporary chat
    // never has an unbounded lifetime.
    for (const { id } of expired) {
      this.deleteChat(id);
    }
    return expired.length;
  }

  updateChat(id: string, patch: { title?: string; archived?: boolean; pinned?: boolean; projectId?: string | null; activeBranchId?: string | null }): void {
    const now = new Date().toISOString();
    const fields: string[] = ["updated_at = ?"];
    const values: unknown[] = [now];
    if (patch.title != null) {
      fields.push("title = ?");
      values.push(patch.title);
    }
    if (patch.archived != null) {
      fields.push("archived = ?");
      values.push(patch.archived ? 1 : 0);
    }
    if (patch.pinned != null) {
      fields.push("pinned = ?");
      values.push(patch.pinned ? 1 : 0);
    }
    if (patch.projectId !== undefined) {
      fields.push("project_id = ?");
      values.push(patch.projectId);
    }
    if (patch.activeBranchId !== undefined) {
      fields.push("active_branch_id = ?");
      values.push(patch.activeBranchId);
    }
    values.push(id);
    this.db.prepare(`UPDATE chats SET ${fields.join(", ")} WHERE id = ?`).run(...values);
  }

  deleteChat(id: string): void {
    // Remove FTS rows explicitly: message_fts is not FK-linked to messages,
    // so cascading deletes would leave searchable ghosts behind.
    this.db.prepare("DELETE FROM message_fts WHERE message_id IN (SELECT id FROM messages WHERE chat_id = ?)").run(id);
    this.db.prepare("DELETE FROM chats WHERE id = ?").run(id);
  }

  /** In a single transaction: atomically verify the expected branch head, append a message, advance the head. */
  appendMessageAtHead(input: {
    chatId: string;
    branchId: string;
    expectedHeadMessageId: string | null;
    role: string;
    content: string;
    status: string;
    settings?: unknown;
  }): { ok: true; message: MessageRow } | { ok: false; actualHead: string | null } {
    const tx = this.db.transaction(() => {
      const branch = this.getBranch(input.branchId);
      if (!branch || branch.chat_id !== input.chatId) throw new Error("branch_not_found");
      const actual = branch.head_message_id;
      if ((input.expectedHeadMessageId ?? null) !== actual) return { ok: false as const, actualHead: actual };
      const message = this.appendMessage({
        chatId: input.chatId, branchId: input.branchId, parentMessageId: actual,
        role: input.role, content: input.content, status: input.status, settings: input.settings,
      });
      this.setBranchHead(input.branchId, message.id);
      return { ok: true as const, message };
    });
    return tx();
  }

  // --- Branches ---

  getBranch(id: string): BranchRow | null {
    return this.db.prepare("SELECT * FROM branches WHERE id = ?").get(id) as BranchRow | null;
  }

  listBranches(chatId: string): BranchRow[] {
    return this.db.prepare("SELECT * FROM branches WHERE chat_id = ? ORDER BY created_at").all(chatId) as BranchRow[];
  }

  /**
   * Ordered ancestor path for a branch: messages from head to root, returned
   * root-first. Walks parent_message_id links with cycle protection. Branches
   * inherit only ancestor records — siblings never appear.
   */
  ancestorPath(branchId: string, upToMessageId?: string | null): MessageRow[] {
    const branch = this.getBranch(branchId);
    if (!branch) return [];
    const stopAt = upToMessageId ?? branch.head_message_id;
    const visited = new Set<string>();
    const chain: string[] = [];
    let cursor: string | null = stopAt;
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      chain.push(cursor);
      const row = this.db.prepare("SELECT parent_message_id FROM messages WHERE id = ?").get(cursor) as { parent_message_id: string | null } | undefined;
      if (!row) break; // missing parent: stop at the broken edge
      cursor = row.parent_message_id;
    }
    if (chain.length === 0) return [];
    const placeholders = chain.map(() => "?").join(",");
    const rows = this.db
      .prepare(`SELECT * FROM messages WHERE id IN (${placeholders})`)
      .all(...chain) as MessageRow[];
    // Root-first ordering.
    const byId = new Map(rows.map((r) => [r.id, r]));
    const ordered: MessageRow[] = [];
    for (let i = chain.length - 1; i >= 0; i--) {
      const m = byId.get(chain[i]!);
      if (m) ordered.push(m);
    }
    return ordered;
  }

  createBranch(chatId: string, parentId: string | null, headMessageId: string | null): BranchRow {
    const id = newId("branch");
    const now = new Date().toISOString();
    this.db.prepare(
      "INSERT INTO branches (id, chat_id, parent_id, head_message_id, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(id, chatId, parentId, headMessageId, now);
    return this.db.prepare("SELECT * FROM branches WHERE id = ?").get(id) as BranchRow;
  }

  setBranchHead(branchId: string, messageId: string): void {
    this.db.prepare("UPDATE branches SET head_message_id = ? WHERE id = ?").run(messageId, branchId);
  }

  // --- Messages ---

  appendMessage(input: {
    chatId: string;
    branchId: string;
    parentMessageId: string | null;
    role: string;
    content: string;
    status: string;
    settings?: unknown;
    usage?: unknown;
    contextExcluded?: boolean;
  }): MessageRow {
    const id = newId("msg");
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO messages (id, chat_id, branch_id, parent_message_id, role, content, status, settings_json, usage_json, context_excluded, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.chatId,
      input.branchId,
      input.parentMessageId,
      input.role,
      input.content,
      input.status,
      input.settings != null ? JSON.stringify(input.settings) : null,
      input.usage != null ? JSON.stringify(input.usage) : null,
      input.contextExcluded ? 1 : 0,
      now,
    );
    this.db.prepare("INSERT INTO message_fts (message_id, content) VALUES (?, ?)").run(id, input.content);
    this.db.prepare("UPDATE chats SET updated_at = ? WHERE id = ?").run(now, input.chatId);
    return this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as MessageRow;
  }

  getMessage(id: string): MessageRow | null {
    return this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as MessageRow | null;
  }

  listMessages(branchId: string): MessageRow[] {
    return this.db.prepare("SELECT * FROM messages WHERE branch_id = ? ORDER BY created_at").all(branchId) as MessageRow[];
  }

  updateMessageContent(id: string, content: string, status: string): void {
    this.db.prepare("UPDATE messages SET content = ?, status = ? WHERE id = ?").run(content, status, id);
    this.db.prepare("UPDATE message_fts SET content = ? WHERE message_id = ?").run(content, id);
  }

  /** Merge fields into a message's settings JSON (read-modify-write). */
  appendMessageSettings(id: string, extra: Record<string, unknown>): void {
    const row = this.db.prepare("SELECT settings_json FROM messages WHERE id = ?").get(id) as { settings_json: string | null } | undefined;
    const existing = row?.settings_json ? (JSON.parse(row.settings_json) as Record<string, unknown>) : {};
    this.db.prepare("UPDATE messages SET settings_json = ? WHERE id = ?").run(JSON.stringify({ ...existing, ...extra }), id);
  }

  updateMessageUsage(id: string, usage: unknown): void {
    this.db.prepare("UPDATE messages SET usage_json = ? WHERE id = ?").run(JSON.stringify(usage), id);
  }

  // --- Idempotency ---

  findByIdempotency(userId: string, key: string): { request_digest: string; response_json: string } | null {
    return this.db
      .prepare("SELECT request_digest, response_json FROM idempotency WHERE user_id = ? AND key = ?")
      .get(userId, key) as { request_digest: string; response_json: string } | null;
  }

  saveIdempotency(userId: string, key: string, digest: string, response: unknown): void {
    this.db
      .prepare(
        "INSERT INTO idempotency (id, user_id, key, request_digest, response_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(newId("idem"), userId, key, digest, JSON.stringify(response), new Date().toISOString());
  }

  /**
   * One transaction for a whole turn submission: idempotency replay, branch
   * head check, user message append, title derivation, run insert, canonical
   * streaming assistant placeholder and idempotency record. Either everything
   * lands or nothing does — a failed selection can never leave a changed
   * title, head or message behind.
   */
  submitTurn(input: {
    userId: string;
    idempotencyKey: string;
    requestDigest: string;
    chatId: string;
    branchId: string;
    expectedHeadMessageId: string | null;
    editFrom?: { sourceBranchId: string; parentMessageId: string | null } | null;
    text: string;
    settings: unknown;
    run: {
      workScope: string;
      connectionId: string | null;
      modelId: string | null;
      budget: unknown;
      frozenInput: unknown;
    };
    assistantSettings: unknown;
    resolution?: unknown;
    deriveTitle: boolean;
  }): { ok: true; userMessage: MessageRow; assistantMessage: MessageRow; run: RunRow; branchId: string } | { ok: false; reason: "conflict" | "idempotency_conflict"; actualHead: string | null } | { ok: false; reason: "replayed"; response: unknown } {
    const tx = this.db.transaction(() => {
      const existing = this.findByIdempotency(input.userId, input.idempotencyKey);
      if (existing) {
        if (existing.request_digest === input.requestDigest) {
          return { ok: true as const, replayed: true, response: JSON.parse(existing.response_json) };
        }
        return { ok: false as const, reason: "idempotency_conflict" as const, actualHead: null };
      }
      let targetBranchId = input.branchId;
      let userMessage: MessageRow;
      if (input.editFrom) {
        // Edit-and-resend: atomically fork a sibling branch from the edited
        // message's stored parent (including null for a root user message).
        const sibling = this.createBranch(input.chatId, input.editFrom.sourceBranchId, input.editFrom.parentMessageId);
        targetBranchId = sibling.id;
        userMessage = this.appendMessage({
          chatId: input.chatId,
          branchId: targetBranchId,
          parentMessageId: input.editFrom.parentMessageId,
          role: "user",
          content: input.text,
          status: "complete",
          settings: input.settings,
        });
        this.updateChat(input.chatId, { activeBranchId: targetBranchId });
      } else {
        const appended = this.appendMessageAtHead({
          chatId: input.chatId,
          branchId: input.branchId,
          expectedHeadMessageId: input.expectedHeadMessageId,
          role: "user",
          content: input.text,
          status: "complete",
          settings: input.settings,
        });
        if (!appended.ok) {
          return { ok: false as const, reason: "conflict" as const, actualHead: appended.actualHead };
        }
        userMessage = appended.message;
      }
      if (input.deriveTitle) {
        const chat = this.getChat(input.chatId);
        if (chat && chat.title === "New chat" && input.text.trim().length > 0) {
          const derived = input.text.trim().replace(/\s+/g, " ").slice(0, 60);
          this.updateChat(input.chatId, { title: derived.length < input.text.trim().length ? `${derived}…` : derived });
        }
      }
      const run = this.createRun({
        chatId: input.chatId,
        branchId: targetBranchId,
        parentMessageId: userMessage.id,
        workScope: input.run.workScope as WorkScope,
        connectionId: input.run.connectionId,
        modelId: input.run.modelId,
        budget: input.run.budget as Budget,
        frozenInput: input.run.frozenInput,
      });
      const assistantMessage = this.appendMessage({
        chatId: input.chatId,
        branchId: targetBranchId,
        parentMessageId: userMessage.id,
        role: "assistant",
        content: "",
        status: "streaming",
        settings: input.assistantSettings,
      });
      // Canonical run → assistant link, written before any dispatch.
      this.db.prepare("UPDATE runs SET assistant_message_id = ? WHERE id = ?").run(assistantMessage.id, run.id);
      this.setBranchHead(targetBranchId, assistantMessage.id);
      const response = {
        userMessageId: userMessage.id,
        messageId: assistantMessage.id,
        runId: run.id,
        branchId: targetBranchId,
        headMessageId: assistantMessage.id,
        stateVersion: run.state_version,
        ...(input.resolution !== undefined ? { resolution: input.resolution } : {}),
      };
      this.saveIdempotency(input.userId, input.idempotencyKey, input.requestDigest, response);
      return { ok: true as const, replayed: false, response, userMessage, assistantMessage, run, branchId: targetBranchId };
    });
    const result = tx();
    if ("replayed" in result && result.replayed) {
      return { ok: false, reason: "replayed", response: (result as { response: unknown }).response };
    }
    return result as { ok: true; userMessage: MessageRow; assistantMessage: MessageRow; run: RunRow; branchId: string } | { ok: false; reason: "conflict"; actualHead: string | null };
  }

  // --- Runs ---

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
      id,
      input.chatId,
      input.branchId,
      input.parentMessageId,
      input.workScope,
      input.connectionId,
      input.modelId,
      JSON.stringify(input.budget),
      JSON.stringify(input.frozenInput),
      JSON.stringify({ modelCalls: 0, toolReads: 0, activeWallClockMs: 0, inputTokens: 0, outputTokens: 0 }),
      now,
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
    return this.db
      .prepare("SELECT * FROM runs WHERE state = 'queued' ORDER BY created_at LIMIT ?")
      .all(limit) as RunRow[];
  }

  updateRunState(id: string, state: string, expectedVersion: number, error?: string | null): boolean {
    const now = new Date().toISOString();
    const terminal = state === "completed" || state === "partial" || state === "failed" || state === "cancelled";
    // A run already in a terminal state never transitions again: late worker
    // completions must not reopen or relabel a cancelled/failed run.
    const result = this.db
      .prepare(
        `UPDATE runs SET state = ?, state_version = state_version + 1, error = ?, finished_at = CASE WHEN ? THEN ? ELSE finished_at END,
         lease_owner = CASE WHEN ? THEN NULL ELSE lease_owner END,
         lease_expires_at = CASE WHEN ? THEN NULL ELSE lease_expires_at END
         WHERE id = ? AND state_version = ? AND state NOT IN ('completed','partial','failed','cancelled')`,
      )
      .run(state, error ?? null, terminal ? 1 : 0, now, terminal ? 1 : 0, terminal ? 1 : 0, id, expectedVersion);
    return result.changes > 0;
  }

  claimRun(id: string, owner: string, leaseMs: number, nowMs = Date.now()): boolean {
    const result = this.db
      .prepare(
        `UPDATE runs SET lease_owner = ?, lease_expires_at = ?, fencing_generation = fencing_generation + 1,
         state = CASE WHEN state = 'queued' THEN 'running' ELSE state END,
         state_version = state_version + CASE WHEN state = 'queued' THEN 1 ELSE 0 END,
         started_at = CASE WHEN started_at IS NULL THEN ? ELSE started_at END
         WHERE id = ?
           AND state NOT IN ('completed','partial','failed','cancelled')
           AND (lease_owner IS NULL OR lease_expires_at < ? OR lease_owner = ?)`,
      )
      .run(owner, nowMs + leaseMs, new Date(nowMs).toISOString(), id, nowMs, owner);
    return result.changes > 0;
  }

  renewLease(id: string, owner: string, leaseMs: number, expectedFencing?: number, nowMs = Date.now()): boolean {
    if (expectedFencing !== undefined) {
      const result = this.db
        .prepare(
          `UPDATE runs SET lease_expires_at = ?
           WHERE id = ? AND lease_owner = ? AND fencing_generation = ?
             AND state NOT IN ('completed','partial','failed','cancelled')`,
        )
        .run(nowMs + leaseMs, id, owner, expectedFencing);
      return result.changes > 0;
    }
    const result = this.db
      .prepare(
        `UPDATE runs SET lease_expires_at = ?
         WHERE id = ? AND lease_owner = ?
           AND state NOT IN ('completed','partial','failed','cancelled')`,
      )
      .run(nowMs + leaseMs, id, owner);
    return result.changes > 0;
  }

  /**
   * Atomically finalize a run with optional lease+fencing verification.
   * Updates message content/settings, transitions the run to terminal state,
   * clears lease ownership, and appends the single terminal event in ONE
   * synchronous SQLite transaction. A lost owner or already-terminal run
   * cannot overwrite state or emit a second terminal event.
   */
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
    /**
     * Optional atomic publication hook executed inside the same SQLite write
     * transaction AFTER ownership/fencing/active guards pass and BEFORE the
     * guarded terminal UPDATE. Throwing rolls back all writes in the transaction.
     */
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
      if (input.onAuthorized) {
        input.onAuthorized();
      }
      if (input.assistantMessageId && input.finalContent !== undefined && input.messageStatus) {
        this.updateMessageContent(input.assistantMessageId, input.finalContent, input.messageStatus);
      }
      if (input.assistantMessageId && input.settingsPatch) {
        this.appendMessageSettings(input.assistantMessageId, input.settingsPatch);
      }
      if (input.assistantMessageId && input.usage) {
        this.updateMessageUsage(input.assistantMessageId, input.usage);
      }
      const upd = isFenced
        ? this.db
            .prepare(
              `UPDATE runs SET state = ?, state_version = state_version + 1, error = ?, finished_at = ?,
               lease_owner = NULL, lease_expires_at = NULL
               WHERE id = ? AND lease_owner = ? AND fencing_generation = ?
                 AND state NOT IN ('completed','partial','failed','cancelled')`,
            )
            .run(input.state, input.error ?? null, now, input.runId, input.leaseOwner, input.fencingGeneration)
        : this.db
            .prepare(
              `UPDATE runs SET state = ?, state_version = state_version + 1, error = ?, finished_at = ?,
               lease_owner = NULL, lease_expires_at = NULL
               WHERE id = ? AND state NOT IN ('completed','partial','failed','cancelled')`,
            )
            .run(input.state, input.error ?? null, now, input.runId);

      if (upd.changes !== 1) {
        throw new FencedRollbackError("lease_lost");
      }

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
      if (err instanceof FencedRollbackError) {
        return { ok: false as const, reason: err.reason };
      }
      throw err;
    }
  }

  /**
   * Atomically cancel a run (and any non-terminal children), mark its streaming
   * assistant message partial, and emit the single terminal event.
   */
  cancelRunAtomic(runId: string, expectedStateVersion: number, reason = "cancelled by user"): { ok: true } | { ok: false; reason: "not_found" | "version_mismatch" | "already_terminal" } {
    const tx = this.db.transaction(() => {
      const run = this.getRun(runId);
      if (!run) return { ok: false as const, reason: "not_found" as const };
      if (run.state_version !== expectedStateVersion) return { ok: false as const, reason: "version_mismatch" as const };
      if (["completed", "partial", "failed", "cancelled"].includes(run.state)) {
        return { ok: false as const, reason: "already_terminal" as const };
      }
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE runs SET state = 'cancelled', state_version = state_version + 1, error = ?, finished_at = ?,
           lease_owner = NULL, lease_expires_at = NULL
           WHERE id = ? AND state_version = ?`,
        )
        .run(reason, now, runId, expectedStateVersion);

      // Settle any active child runs under this root.
      this.db
        .prepare(
          `UPDATE runs SET state = 'cancelled', state_version = state_version + 1, error = ?, finished_at = ?,
           lease_owner = NULL, lease_expires_at = NULL
           WHERE (parent_run_id = ? OR root_run_id = ?) AND id != ?
             AND state NOT IN ('completed','partial','failed','cancelled')`,
        )
        .run(reason, now, runId, runId, runId);

      // Preserve partial output on the streaming assistant message.
      const assistantId = (run as { assistant_message_id?: string | null }).assistant_message_id;
      if (assistantId) {
        this.db.prepare("UPDATE messages SET status = 'partial' WHERE id = ? AND status = 'streaming'").run(assistantId);
      } else {
        const assistant = this.db
          .prepare("SELECT id FROM messages WHERE branch_id = ? AND role = 'assistant' AND status = 'streaming' ORDER BY created_at DESC LIMIT 1")
          .get(run.branch_id) as { id: string } | undefined;
        if (assistant) {
          this.db.prepare("UPDATE messages SET status = 'partial' WHERE id = ?").run(assistant.id);
        }
      }
      this.appendEventAuto(runId, "terminal", { state: "cancelled", reason });
      return { ok: true as const };
    });
    return tx();
  }

  updateRunConsumed(id: string, consumed: unknown): void {
    this.db.prepare("UPDATE runs SET consumed_json = ? WHERE id = ?").run(JSON.stringify(consumed), id);
  }

  // --- Events ---

  /**
   * Authoritative DB-allocated event append. Allocates the next monotonic seq
   * inside one synchronous transaction and enforces at-most-one terminal event
   * per run. Returns the allocated seq, or null if a duplicate terminal event
   * was suppressed.
   */
  appendEventAuto(runId: string, type: string, payload: unknown): number | null {
    const tx = this.db.transaction(() => {
      if (type === "terminal") {
        const existing = this.db
          .prepare("SELECT seq FROM events WHERE run_id = ? AND type = 'terminal' LIMIT 1")
          .get(runId) as { seq: number } | undefined;
        if (existing) return null;
      }
      const row = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM events WHERE run_id = ?").get(runId) as { m: number };
      const seq = row.m + 1;
      this.db
        .prepare("INSERT INTO events (run_id, seq, type, at, payload_json) VALUES (?, ?, ?, ?, ?)")
        .run(runId, seq, type, new Date().toISOString(), JSON.stringify(payload));
      return seq;
    });
    return tx();
  }

  appendEvent(runId: string, seq: number, type: string, payload: unknown): void {
    if (type === "terminal") {
      const existing = this.db
        .prepare("SELECT seq FROM events WHERE run_id = ? AND type = 'terminal' LIMIT 1")
        .get(runId) as { seq: number } | undefined;
      if (existing) return;
    }
    this.db
      .prepare("INSERT INTO events (run_id, seq, type, at, payload_json) VALUES (?, ?, ?, ?, ?)")
      .run(runId, seq, type, new Date().toISOString(), JSON.stringify(payload));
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

  // --- Connections ---

  createConnection(input: {
    name: string;
    kind: string;
    baseUrl: string;
    secretRef: string | null;
    modelIds: string[];
    defaultModelId: string | null;
    ownerUserId?: string | null;
  }): string {
    const id = newId("conn");
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO connections (id, name, kind, base_url, secret_ref, model_ids_json, default_model_id, enabled, owner_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    ).run(id, input.name, input.kind, input.baseUrl, input.secretRef, JSON.stringify(input.modelIds), input.defaultModelId, input.ownerUserId ?? null, now, now);
    // Seed the model catalog: the picker and turn resolution read the models
    // table, so declared model IDs are usable immediately.
    for (const modelId of input.modelIds) {
      this.db
        .prepare(
          `INSERT INTO models (id, connection_id, model_id) VALUES (?, ?, ?)
           ON CONFLICT(connection_id, model_id) DO NOTHING`,
        )
        .run(newId("mdl"), id, modelId);
    }
    return id;
  }

  getConnection(id: string): Record<string, unknown> | null {
    return this.db.prepare("SELECT * FROM connections WHERE id = ?").get(id) as Record<string, unknown> | null;
  }

  listConnections(userId?: string): Array<Record<string, unknown>> {
    if (userId != null) {
      return this.db.prepare("SELECT * FROM connections WHERE owner_user_id = ? OR owner_user_id IS NULL ORDER BY created_at").all(userId) as Array<Record<string, unknown>>;
    }
    return this.db.prepare("SELECT * FROM connections ORDER BY created_at").all() as Array<Record<string, unknown>>;
  }

  updateConnection(id: string, patch: { name?: string; baseUrl?: string; secretRef?: string | null; modelIds?: string[]; defaultModelId?: string | null; enabled?: boolean }): void {
    const fields: string[] = ["updated_at = ?"];
    const values: unknown[] = [new Date().toISOString()];
    if (patch.name != null) { fields.push("name = ?"); values.push(patch.name); }
    if (patch.baseUrl != null) { fields.push("base_url = ?"); values.push(patch.baseUrl); }
    if (patch.secretRef !== undefined) { fields.push("secret_ref = ?"); values.push(patch.secretRef); }
    if (patch.modelIds != null) { fields.push("model_ids_json = ?"); values.push(JSON.stringify(patch.modelIds)); }
    if (patch.defaultModelId !== undefined) { fields.push("default_model_id = ?"); values.push(patch.defaultModelId); }
    if (patch.enabled != null) { fields.push("enabled = ?"); values.push(patch.enabled ? 1 : 0); }
    values.push(id);
    this.db.prepare(`UPDATE connections SET ${fields.join(", ")} WHERE id = ?`).run(...values);
  }

  deleteConnection(id: string): void {
    this.db.prepare("DELETE FROM connections WHERE id = ?").run(id);
  }

  /**
   * Upsert the connection's model catalog, capabilities (including reasoning_json),
   * and default model in ONE atomic transaction (§2.1).
   * Preserves existing `models.id` for every surviving `(connection_id, model_id)`
   * so saved header, project, and subagent references never break on refresh.
   */
  setConnectionModels(
    id: string,
    modelIds: string[],
    defaultModelId: string | null | undefined,
    options: {
      mode?: "replace" | "merge";
      capabilities?: Array<{
        modelId: string;
        displayName?: string | null;
        contextTokens?: number | null;
        maxOutputTokens?: number | null;
        reasoning?: Record<string, unknown> | null;
        vision?: boolean | null;
        tools?: boolean | null;
        structuredOutput?: boolean | null;
        pricing?: Record<string, unknown> | null;
        imageCapabilities?: Record<string, unknown> | null;
      }>;
    } = {},
  ): { defaultModelId: string | null; models: Array<Record<string, unknown>> } {
    const now = new Date().toISOString();
    const mode = options.mode ?? "replace";
    const caps = options.capabilities ?? [];

    // Validate no duplicate modelIds in submission.
    const uniqueSet = new Set(modelIds);
    if (uniqueSet.size !== modelIds.length) {
      throw new Error("Duplicate model IDs in catalog submission");
    }

    const tx = this.db.transaction(() => {
      const conn = this.db
        .prepare("SELECT default_model_id, model_ids_json FROM connections WHERE id = ?")
        .get(id) as { default_model_id: string | null; model_ids_json: string } | undefined;
      if (!conn) throw new Error("Connection not found");

      const existingRows = this.db
        .prepare("SELECT id, model_id FROM models WHERE connection_id = ?")
        .all(id) as Array<{ id: string; model_id: string }>;
      const existingByModelId = new Map(existingRows.map((r) => [r.model_id, r.id]));

      const finalModelIds =
        mode === "merge"
          ? [...new Set([...existingRows.map((r) => r.model_id), ...modelIds])]
          : [...modelIds];
      const finalSet = new Set(finalModelIds);

      // Validate capability rows target models within the resulting catalog.
      for (const cap of caps) {
        if (!finalSet.has(cap.modelId)) {
          throw new Error(`Capability entry references model "${cap.modelId}" outside the submitted catalog`);
        }
      }

      // Resolve default: omitted preserves existing valid default; explicit null clears it.
      let resolvedDefault: string | null;
      if (defaultModelId === undefined) {
        resolvedDefault = conn.default_model_id && finalSet.has(conn.default_model_id) ? conn.default_model_id : null;
      } else if (defaultModelId === null) {
        resolvedDefault = null;
      } else {
        if (!finalSet.has(defaultModelId)) {
          throw new Error("Default model must be in the catalog");
        }
        resolvedDefault = defaultModelId;
      }

      // In replace mode, remove ONLY deliberately dropped models (surviving rows keep their opaque IDs).
      if (mode === "replace") {
        for (const row of existingRows) {
          if (!finalSet.has(row.model_id)) {
            this.db.prepare("DELETE FROM models WHERE id = ?").run(row.id);
          }
        }
      }

      // Insert genuinely new models with fresh opaque IDs; surviving models untouched.
      for (const modelId of finalModelIds) {
        if (!existingByModelId.has(modelId)) {
          this.db
            .prepare("INSERT INTO models (id, connection_id, model_id) VALUES (?, ?, ?)")
            .run(newId("mdl"), id, modelId);
        }
      }

      // Apply capability updates inside the same transaction (preserving fields omitted from patch).
      for (const cap of caps) {
        const sets: string[] = ["verified_at = ?"];
        const vals: unknown[] = [now];
        if (cap.displayName !== undefined) { sets.push("display_name = ?"); vals.push(cap.displayName); }
        if (cap.contextTokens !== undefined) { sets.push("context_tokens = ?"); vals.push(cap.contextTokens); }
        if (cap.maxOutputTokens !== undefined) { sets.push("max_output_tokens = ?"); vals.push(cap.maxOutputTokens); }
        if (cap.reasoning !== undefined) { sets.push("reasoning_json = ?"); vals.push(cap.reasoning ? JSON.stringify(cap.reasoning) : null); }
        if (cap.vision !== undefined) { sets.push("vision = ?"); vals.push(cap.vision == null ? null : cap.vision ? 1 : 0); }
        if (cap.tools !== undefined) { sets.push("tools = ?"); vals.push(cap.tools == null ? null : cap.tools ? 1 : 0); }
        if (cap.structuredOutput !== undefined) { sets.push("structured_output = ?"); vals.push(cap.structuredOutput == null ? null : cap.structuredOutput ? 1 : 0); }
        if (cap.pricing !== undefined) { sets.push("pricing_json = ?"); vals.push(cap.pricing ? JSON.stringify(cap.pricing) : null); }
        if (cap.imageCapabilities !== undefined) { sets.push("image_capabilities_json = ?"); vals.push(cap.imageCapabilities ? JSON.stringify(cap.imageCapabilities) : null); }
        vals.push(id, cap.modelId);
        this.db.prepare(`UPDATE models SET ${sets.join(", ")} WHERE connection_id = ? AND model_id = ?`).run(...vals);
      }

      this.db
        .prepare("UPDATE connections SET model_ids_json = ?, default_model_id = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(finalModelIds), resolvedDefault, now, id);

      const persisted = this.db
        .prepare("SELECT * FROM models WHERE connection_id = ? ORDER BY model_id")
        .all(id) as Array<Record<string, unknown>>;
      return { defaultModelId: resolvedDefault, models: persisted };
    });

    return tx();
  }

  // --- Usage ledger ---

  recordUsage(input: {
    userId: string;
    runId: string | null;
    connectionId: string | null;
    modelId: string | null;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    costAmount: number | null;
    costCurrency: string | null;
    priceVersion: string | null;
  }): void {
    this.db.prepare(
      `INSERT INTO usage_ledger (id, user_id, run_id, connection_id, model_id, input_tokens, output_tokens, reasoning_tokens,
        cost_amount, cost_currency, price_version, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      newId("use"),
      input.userId,
      input.runId,
      input.connectionId,
      input.modelId,
      input.inputTokens,
      input.outputTokens,
      input.reasoningTokens,
      input.costAmount,
      input.costCurrency,
      input.priceVersion,
      new Date().toISOString(),
    );
  }

  sumUsage(userId: string, sinceIso: string): { inputTokens: number; outputTokens: number; costAmount: number | null } {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(input_tokens), 0) AS input_tokens, COALESCE(SUM(output_tokens), 0) AS output_tokens,
                SUM(cost_amount) AS cost_amount
         FROM usage_ledger WHERE user_id = ? AND recorded_at >= ?`,
      )
      .get(userId, sinceIso) as { input_tokens: number; output_tokens: number; cost_amount: number | null };
    return { inputTokens: row.input_tokens, outputTokens: row.output_tokens, costAmount: row.cost_amount };
  }
}
