import type Database from "better-sqlite3";
import { newId } from "@noesis/sources/util";
import type { Budget, WorkScope } from "@noesis/contracts";
import type { OwnerStore } from "./owner.js";
import type { RunRow, RunStore } from "./runs.js";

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

export class ConversationStore {
  static readonly TEMPORARY_DEFAULT_TTL_MS = 60 * 60 * 1000;
  static readonly TEMPORARY_MAX_TTL_MS = 24 * 60 * 60 * 1000;

  constructor(private readonly db: Database.Database) {}

  createChat(title: string, projectId: string | null, opts: { temporary?: boolean; temporaryExpiresAt?: string | null } = {}): ChatRow {
    const id = newId("chat");
    const now = new Date().toISOString();
    let expiresAt = opts.temporaryExpiresAt ?? null;
    if (opts.temporary) {
      const requested = expiresAt ? Date.parse(expiresAt) : Date.now() + ConversationStore.TEMPORARY_DEFAULT_TTL_MS;
      const clamped = Math.min(requested, Date.now() + ConversationStore.TEMPORARY_MAX_TTL_MS);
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

  purgeExpiredTemporaryChats(nowIso: string): number {
    const expired = this.db
      .prepare("SELECT id FROM chats WHERE temporary = 1 AND (temporary_expires_at IS NULL OR temporary_expires_at <= ?)")
      .all(nowIso) as Array<{ id: string }>;
    for (const { id } of expired) {
      this.deleteChat(id);
    }
    return expired.length;
  }

  /** Delete a single message pair (user turn + its direct assistant reply)
   * from a branch: removes the rows, their FTS entries, claims, and
   * detaches runs. Runs are historical accounting — they keep existing but
   * lose their message anchor (assistant_message_id). Deletion rewrites
   * branch parentage: children of the deleted pair re-parent to the pair's
   * parent, so the branch never dangles. */
  deleteMessagePair(db: Database.Database, branchId: string, userMessageId: string): { deleted: number; conflict?: boolean } {
    const userMsg = this.getMessage(userMessageId);
    if (!userMsg || userMsg.branch_id !== branchId) return { deleted: 0 };
    if (userMsg.role !== "user") return { deleted: 0, conflict: true };
    // Deleting under an active run would race the executor (it holds
    // message ids in memory and writes back after). Refuse; the caller
    // surfaces 409.
    const activeRun = this.db
      .prepare("SELECT id FROM runs WHERE branch_id = ? AND state IN ('queued','running','paused') LIMIT 1")
      .get(branchId) as { id: string } | undefined;
    if (activeRun) return { deleted: 0, conflict: true };
    const assistant = this.db
      .prepare("SELECT id FROM messages WHERE parent_message_id = ? AND branch_id = ? AND role = 'assistant' LIMIT 1")
      .get(userMessageId, branchId) as { id: string } | undefined;
    const ids = [userMessageId, ...(assistant ? [assistant.id] : [])];
    const placeholders = ids.map(() => "?").join(",");
    const parentId = userMsg.parent_message_id;
    const tx = db.transaction(() => {
      // Children of the PAIR re-parent to the pair's parent.
      db.prepare(`UPDATE messages SET parent_message_id = ? WHERE parent_message_id IN (${placeholders})`).run(parentId, ...ids);
      db.prepare(`DELETE FROM message_fts WHERE message_id IN (${placeholders})`).run(...ids);
      db.prepare(`DELETE FROM message_claims WHERE message_id IN (${placeholders})`).run(...ids);
      db.prepare(`UPDATE runs SET assistant_message_id = NULL WHERE assistant_message_id IN (${placeholders})`).run(...ids);
      // Runs anchored to the deleted pair lose their parent anchor; they
      // stay readable in run history but no longer reference dead rows.
      db.prepare(`UPDATE runs SET parent_message_id = NULL WHERE parent_message_id IN (${placeholders})`).run(...ids);
      db.prepare(`DELETE FROM messages WHERE id IN (${placeholders})`).run(...ids);
      // Branch head fixup: ALWAYS write when the head was deleted —
      // including NULL when the branch is now empty. Skipping the update
      // on an empty branch left head_message_id pointing at a deleted
      // row, breaking ancestry on the next turn.
      const head = this.db
        .prepare(
          `SELECT id FROM messages WHERE branch_id = ? AND id NOT IN (${placeholders})
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(branchId, ...ids) as { id: string } | undefined;
      if (ids.includes(String(this.getBranch(branchId)?.head_message_id))) {
        this.db.prepare("UPDATE branches SET head_message_id = ? WHERE id = ?").run(head?.id ?? null, branchId);
      }
    });
    tx();
    return { deleted: ids.length };
  }

  updateChat(id: string, patch: { title?: string; archived?: boolean; pinned?: boolean; projectId?: string | null; activeBranchId?: string | null }): void {
    const now = new Date().toISOString();
    const fields: string[] = ["updated_at = ?"];
    const values: unknown[] = [now];
    if (patch.title != null) { fields.push("title = ?"); values.push(patch.title); }
    if (patch.archived != null) { fields.push("archived = ?"); values.push(patch.archived ? 1 : 0); }
    if (patch.pinned != null) { fields.push("pinned = ?"); values.push(patch.pinned ? 1 : 0); }
    if (patch.projectId !== undefined) { fields.push("project_id = ?"); values.push(patch.projectId); }
    if (patch.activeBranchId !== undefined) { fields.push("active_branch_id = ?"); values.push(patch.activeBranchId); }
    values.push(id);
    this.db.prepare(`UPDATE chats SET ${fields.join(", ")} WHERE id = ?`).run(...values);
  }

  /**
   * The ONE deletion path for explicit delete, project cascade and TTL
   * expiry. Transactionally clears dependent rows the schema cannot cascade
   * (pins scoped to the chat or any of its branches, chat-scope memories,
   * FTS), then deletes the chat — the FK graph
   * cascades branches, messages, runs/attempts/steps/events, attachments,
   * documents, sources, questions, claims, decisions and now drafts.
   * Callers cancel active runs through the worker BEFORE calling this.
   */
  deleteChat(id: string): void {
    const tx = this.db.transaction(() => {
      this.db.prepare("DELETE FROM message_fts WHERE message_id IN (SELECT id FROM messages WHERE chat_id = ?)").run(id);
      this.db.prepare("DELETE FROM pins WHERE scope = 'chat' AND scope_id = ?").run(id);
      // Branch-scoped pins die with their chat too — the probe showed a
      // deleted chat's branch pins surviving into the next backup.
      this.db
        .prepare("DELETE FROM pins WHERE scope = 'branch' AND scope_id IN (SELECT id FROM branches WHERE chat_id = ?)")
        .run(id);
      this.db
        .prepare("DELETE FROM memories WHERE scope = 'chat' AND scope_id = ?")
        .run(id);
      // Aggregate usage accounting is deliberately RETAINED: the probe showed
      // a deleted chat zeroing inputTokens/outputTokens for the period. The
      // ledger carries no message text; only its run linkage disappears when
      // the FK cascade removes the runs. Costs stay attributable to the user.
      this.db.prepare("UPDATE usage_ledger SET run_id = NULL WHERE run_id IN (SELECT id FROM runs WHERE chat_id = ?)").run(id);
      // Generated documents keep their versions but lose the run FK:
      // document_versions.origin_run_id is ON DELETE RESTRICT and SQLite
      // may cascade runs before documents, which would fail the whole
      // chat delete. Provenance loss is acceptable; deletion refusal is
      // not (the document itself dies with the chat cascade anyway).
      this.db
        .prepare("UPDATE document_versions SET origin_run_id = NULL WHERE document_id IN (SELECT id FROM documents WHERE chat_id = ?)")
        .run(id);
      this.db.prepare("DELETE FROM chats WHERE id = ?").run(id);
    });
    tx();
  }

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

  getBranch(id: string): BranchRow | null {
    return this.db.prepare("SELECT * FROM branches WHERE id = ?").get(id) as BranchRow | null;
  }

  listBranches(chatId: string): BranchRow[] {
    return this.db.prepare("SELECT * FROM branches WHERE chat_id = ? ORDER BY created_at").all(chatId) as BranchRow[];
  }

  /**
   * Bounded latest page (§G): the interactive chat read returns the most
   * recent `limit` ancestors of the branch head — a stable cursor pinned to
   * the requested head — instead of the full transcript. Membership comes
   * from the same parent-walk with a cycle bound; full fidelity remains
   * available through export and model assembly (ancestorPath).
   */
  ancestorPage(branchId: string, limit = 80, upToMessageId?: string | null): { messages: MessageRow[]; headId: string | null; truncated: boolean } {
    const branch = this.getBranch(branchId);
    if (!branch) return { messages: [], headId: null, truncated: false };
    const stopAt = upToMessageId ?? branch.head_message_id;
    if (!stopAt) return { messages: [], headId: null, truncated: false };
    // ONE recursive CTE replaces the former per-message parent-walk loop
    // (up to 80 sequential queries on EVERY chat open). We fetch limit + 1
    // rows so `truncated` is computed from the same single query. SQLite
    // recursive CTEs terminate a row source at LIMIT, so the cycle risk of
    // the while-loop form is bounded identically.
    // Single CTE fetch: `limit + 1` depth levels in one query. The extra
    // level proves truncation: if a parent exists at depth `limit`, older
    // rows exist beyond the page (matching the former loop's
    // `cursor != null && cursor !== chain[0]` semantics exactly).
    const rows = this.db
      .prepare(
        `WITH RECURSIVE chain(id, depth) AS (
           SELECT ?, 0
           UNION ALL
           SELECT m.parent_message_id, c.depth + 1
           FROM chain c JOIN messages m ON m.id = c.id
           WHERE m.parent_message_id IS NOT NULL AND c.depth <= ?
         )
         SELECT msg.*, c.depth AS __depth FROM chain c JOIN messages msg ON msg.id = c.id
         WHERE c.depth <= ?
         ORDER BY c.depth DESC`,
      )
      .all(stopAt, limit, limit) as Array<MessageRow & { __depth: number }>;
    if (rows.length === 0) return { messages: [], headId: stopAt, truncated: false };
    // A row at depth == limit exists ⇒ an ancestor beyond the page exists.
    const truncated = rows.some((r) => r.__depth >= limit);
    const messages = rows
      .filter((r) => r.__depth < limit)
      .map(({ __depth: _d, ...m }) => m);
    return { messages, headId: stopAt, truncated };
  }

  /**
   * §R10: forward page for newer-history navigation. Returns the bounded
   * page of messages STARTING at `afterMessageId` (exclusive), walking
   * CHILD links toward the branch head. Ancestry is validated: only
   * messages whose parent chain terminates at the branch head qualify.
   * `truncated` reports that newer rows remain beyond the returned page.
   */
  descendantPage(branchId: string, limit = 80, afterMessageId: string): { messages: MessageRow[]; headId: string | null; truncated: boolean } {
    const branch = this.getBranch(branchId);
    if (!branch) return { messages: [], headId: null, truncated: false };
    const head = branch.head_message_id;
    if (!head) return { messages: [], headId: null, truncated: false };
    // Validate the anchor's ancestry terminates at the head (cycle bound).
    const ancestors = new Set<string>();
    let cursor: string | null = afterMessageId;
    let ok = false;
    while (cursor && !ancestors.has(cursor) && ancestors.size < 100000) {
      ancestors.add(cursor);
      if (cursor === head) { ok = true; break; }
      const row = this.db.prepare("SELECT parent_message_id FROM messages WHERE id = ?").get(cursor) as { parent_message_id: string | null } | undefined;
      if (!row) break;
      cursor = row.parent_message_id;
    }
    if (!ok) return { messages: [], headId: head, truncated: false };
    // Walk children from the anchor toward the head, collecting up to limit.
    const chain: string[] = [];
    const firstChild = this.db
      .prepare("SELECT id FROM messages WHERE parent_message_id = ? AND branch_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
      .get(afterMessageId, branchId) as { id: string } | undefined;
    cursor = firstChild?.id ?? null;
    while (cursor && chain.length < limit) {
      chain.push(cursor);
      if (cursor === head) break;
      const next = this.db
        .prepare("SELECT id FROM messages WHERE parent_message_id = ? AND branch_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
        .get(cursor, branchId) as { id: string } | undefined;
      cursor = next?.id ?? null;
    }
    if (chain.length === 0) return { messages: [], headId: head, truncated: false };
    const truncated = chain[chain.length - 1] !== head;
    const placeholders = chain.map(() => "?").join(",");
    const rows = this.db.prepare(`SELECT * FROM messages WHERE id IN (${placeholders})`).all(...chain) as MessageRow[];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const ordered: MessageRow[] = [];
    for (const id of chain) {
      const m = byId.get(id);
      if (m) ordered.push(m);
    }
    return { messages: ordered, headId: head, truncated };
  }

  ancestorPath(branchId: string, upToMessageId?: string | null): MessageRow[] {
    const branch = this.getBranch(branchId);
    if (!branch) return [];
    const stopAt = upToMessageId ?? branch.head_message_id;
    // Single-query ancestry (audit Edit 2.3.2): the old per-message walk
    // issued one SELECT per ancestor (N+1). The recursive CTE returns the
    // chain with its depth in one round trip; the visited-guard becomes a
    // LIMIT (any corrupt cycle clamps instead of looping forever).
    const rows = this.db
      .prepare(
        `WITH RECURSIVE chain(id, parent_message_id, depth) AS (
           SELECT id, parent_message_id, 0 FROM messages WHERE id = ?
           UNION ALL
           SELECT m.id, m.parent_message_id, c.depth + 1
           FROM messages m JOIN chain c ON m.id = c.parent_message_id
           WHERE c.depth < 10_000
         )
         SELECT m.* FROM chain c JOIN messages m ON m.id = c.id
         ORDER BY c.depth DESC`,
      )
      .all(stopAt) as MessageRow[];
    return rows;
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
      id, input.chatId, input.branchId, input.parentMessageId, input.role, input.content, input.status,
      input.settings != null ? JSON.stringify(input.settings) : null,
      input.usage != null ? JSON.stringify(input.usage) : null,
      input.contextExcluded ? 1 : 0, now,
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

  appendMessageSettings(id: string, extra: Record<string, unknown>): void {
    const row = this.db.prepare("SELECT settings_json FROM messages WHERE id = ?").get(id) as { settings_json: string | null } | undefined;
    const existing = row?.settings_json ? (JSON.parse(row.settings_json) as Record<string, unknown>) : {};
    this.db.prepare("UPDATE messages SET settings_json = ? WHERE id = ?").run(JSON.stringify({ ...existing, ...extra }), id);
  }

  updateMessageUsage(id: string, usage: unknown): void {
    this.db.prepare("UPDATE messages SET usage_json = ? WHERE id = ?").run(JSON.stringify(usage), id);
  }

  submitTurn(
    deps: { owner: OwnerStore; runs: RunStore },
    input: {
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
      /** §7 Allow-once: MCP server grants created inside THIS transaction,
       * bound to the created run ID; expired at run finalize. */
      turnGrants?: Array<{ serverId: string; note?: string }>;
      /** P0 §1.2 (atomic acceptance): narrow synchronous policy callback.
       * Invoked inside the transaction AFTER the run row exists and the
       * turn grants are inserted; its result finalizes the frozen payload
       * in the SAME transaction (single UPDATE, one changed row asserted).
       * No post-commit rewrite ever happens. */
      mcpPolicy?: (runId: string) => { acceptedTools: string[]; acceptedToolBindings: unknown } | null;
      assistantSettings: unknown;
      resolution?: unknown;
      deriveTitle: boolean;
    },
  ): { ok: true; userMessage: MessageRow; assistantMessage: MessageRow; run: RunRow; branchId: string } | { ok: false; reason: "conflict" | "idempotency_conflict" | "predecessor_unsettled"; actualHead: string | null; activeRunId?: string } | { ok: false; reason: "replayed"; response: unknown } {
    const tx = this.db.transaction(() => {
      const existing = deps.owner.findByIdempotency(input.userId, input.idempotencyKey);
      if (existing) {
        if (existing.request_digest === input.requestDigest) {
          return { ok: true as const, replayed: true, response: JSON.parse(existing.response_json) };
        }
        return { ok: false as const, reason: "idempotency_conflict" as const, actualHead: null };
      }
      let targetBranchId = input.branchId;
      let userMessage: MessageRow;
      if (input.editFrom) {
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
        // Causal serialization (audit continuity): a branch head can be a
        // STREAMING placeholder — head equality alone does not mean the
        // predecessor settled. A new turn appended after an unsettled head
        // would silently compose without the predecessor's answer. Block
        // with the active run so the client can show a Queue-next choice.
        const headRow = input.expectedHeadMessageId
          ? this.db.prepare("SELECT id, parent_message_id FROM messages WHERE id = ?").get(input.expectedHeadMessageId) as
              | { id: string; parent_message_id: string | null }
              | undefined
          : undefined;
        if (headRow) {
          const activeRun = this.db
            .prepare(
              "SELECT id, state FROM runs WHERE assistant_message_id = ? AND state IN ('queued','running','paused','pausing')",
            )
            .get(headRow.id) as { id: string; state: string } | undefined;
          if (activeRun) {
            return { ok: false as const, reason: "predecessor_unsettled" as const, actualHead: headRow.id, activeRunId: activeRun.id };
          }
        }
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
      const run = deps.runs.createRun({
        chatId: input.chatId,
        branchId: targetBranchId,
        parentMessageId: userMessage.id,
        workScope: input.run.workScope as WorkScope,
        connectionId: input.run.connectionId,
        modelId: input.run.modelId,
        budget: input.run.budget as Budget,
        frozenInput: input.run.frozenInput,
      });
      // §7 Allow-once: grants bind to the run inside the acceptance
      // transaction — the worker can never observe a queued run whose
      // turn grant is not yet written (no window to bypass).
      for (const g of input.turnGrants ?? []) {
        this.db
          .prepare(
            "INSERT INTO grants (id, subject_kind, subject_id, scope, scope_id, granted_at, revoked_at, note) VALUES (?, 'mcp_server', ?, 'turn', ?, ?, NULL, ?)",
          )
          .run(newId("grant"), g.serverId, run.id, new Date().toISOString(), g.note ?? null);
      }
      // P0 §1.2: finalize the authoritative frozen payload INSIDE this
      // transaction (the run row exists; grants are bound). One UPDATE,
      // one changed row asserted — a fault here aborts the whole
      // acceptance, leaving no partial run/grant/message/head behind.
      // The payload object is the CALLER'S original (held in input.run) —
      // no re-parse of the stored JSON (§A single-decoder boundary).
      if (input.mcpPolicy) {
        const policy = input.mcpPolicy(run.id);
        if (policy) {
          const payload = input.run.frozenInput as Record<string, unknown>;
          payload["acceptedTools"] = policy.acceptedTools;
          payload["acceptedToolBindings"] = policy.acceptedToolBindings;
          const upd = this.db
            .prepare("UPDATE runs SET frozen_input_json = ? WHERE id = ? AND state = 'queued'")
            .run(JSON.stringify(payload), run.id);
          if (upd.changes !== 1) throw new Error("acceptance: frozen payload finalize did not update exactly one queued run");
        }
      }
      const assistantMessage = this.appendMessage({
        chatId: input.chatId,
        branchId: targetBranchId,
        parentMessageId: userMessage.id,
        role: "assistant",
        content: "",
        status: "streaming",
        settings: input.assistantSettings,
      });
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
      deps.owner.saveIdempotency(input.userId, input.idempotencyKey, input.requestDigest, response);
      return { ok: true as const, replayed: false, response, userMessage, assistantMessage, run, branchId: targetBranchId };
    });
    const result = tx();
    if ("replayed" in result && result.replayed) {
      return { ok: false, reason: "replayed", response: (result as { response: unknown }).response };
    }
    return result as { ok: true; userMessage: MessageRow; assistantMessage: MessageRow; run: RunRow; branchId: string } | { ok: false; reason: "conflict" | "predecessor_unsettled"; actualHead: string | null; activeRunId?: string };
  }
}
