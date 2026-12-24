import type Database from "better-sqlite3";
import { newId, nowIso } from "@noesis/sources/util";

/**
 * Conversation compaction: persistent summaries that stand in for history
 * prefixes. Single concern — find the summary matching a branch's history
 * prefix and persist summaries. HTTP lives in routes; injection in
 * assemble-turn.
 */

export interface ChatSummaryRow {
  id: string;
  chat_id: string;
  branch_id: string | null;
  covers_from_message_id: string | null;
  covers_to_message_id: string | null;
  summary_text: string;
  created_at: string;
}

export interface SummaryHit {
  summary: string;
  /** Last message ID of the contiguous history prefix the summary covers. */
  throughMessageId: string;
}

/**
 * The newest summary for this chat/branch whose covered range ends at a
 * message on this branch's history. The covered prefix is everything from
 * the first history message through covers_to_message_id. Null when none
 * applies (old behavior: plain history).
 */
export function findApplicableSummary(
  db: Database.Database,
  chatId: string,
  branchId: string,
  orderedHistoryIds: string[],
  eligibleEnds?: ReadonlySet<string>,
): SummaryHit | null {
  if (orderedHistoryIds.length === 0) return null;
  const rows = db
    .prepare(
      `SELECT * FROM chat_summaries
       WHERE chat_id = ? AND (branch_id = ? OR branch_id IS NULL)
       ORDER BY created_at DESC, id DESC`,
    )
    .all(chatId, branchId) as ChatSummaryRow[];
  for (const row of rows) {
    if (!row.covers_to_message_id) continue;
    const throughIdx = orderedHistoryIds.indexOf(row.covers_to_message_id);
    if (throughIdx < 0 || (eligibleEnds && !eligibleEnds.has(row.covers_to_message_id))) continue;
    // Coverage recheck (round-4 review P3): the covered prefix must be the
    // EXACT contiguous head of this history — starting at the first
    // eligible message and ending at covers_to_message_id. An exclusion,
    // revision or ancestry change anywhere inside the covered prefix
    // invalidates the summary: its text no longer matches the covered
    // history. A summary that reaches INTO the retained raw head
    // (throughMessageId at the newest history position) never substitutes
    // for messages that are still on the wire — such a summary is ignored
    // here; the caller also refuses to inject when nothing was omitted.
    const coveredIds = orderedHistoryIds.slice(0, throughIdx + 1);
    if (coveredIds.length === orderedHistoryIds.length) continue;
    const placeholders = coveredIds.map(() => "?").join(",");
    const valid = db
      .prepare(
        `SELECT COUNT(*) AS n FROM messages
         WHERE id IN (${placeholders})
           AND context_excluded = 0
           AND branch_id = ?`,
      )
      .get(...coveredIds, branchId) as { n: number };
    if (valid.n !== coveredIds.length) continue;
    // Ancestry: every covered message must be an ancestor-chain of the
    // through message (same branch, ordered position already implies it in
    // this model, but a fork re-parent breaks positional identity — verify
    // the stored from/to pair still brackets this exact prefix).
    if (row.covers_from_message_id && coveredIds[0] !== row.covers_from_message_id && orderedHistoryIds[0] !== row.covers_from_message_id) {
      // Stored from-anchor exists and does not match this prefix head:
      // only apply when the stored anchor itself is no longer in history
      // (older generations fall back to positional prefix).
      if (orderedHistoryIds.includes(row.covers_from_message_id)) continue;
    }
    return { summary: row.summary_text, throughMessageId: row.covers_to_message_id };
  }
  return null;
}

/** The pinned system part text for an applied summary. */
export function summarySystemPart(summary: string, throughMessageId: string): string {
  return `Earlier conversation summary (through message ${throughMessageId}): ${summary}`;
}

/** Persist an explicit compaction summary. Caller validates ownership/shape. */
export function applyCompactionSummary(
  db: Database.Database,
  input: {
    chatId: string;
    branchId: string;
    summaryText: string;
    coversThroughMessageId: string;
  },
): ChatSummaryRow {
  const row: ChatSummaryRow = {
    id: newId("csum"),
    chat_id: input.chatId,
    branch_id: input.branchId,
    covers_from_message_id: null,
    covers_to_message_id: input.coversThroughMessageId,
    summary_text: input.summaryText,
    created_at: nowIso(),
  };
  db.prepare(
    `INSERT INTO chat_summaries (id, chat_id, branch_id, covers_from_message_id, covers_to_message_id, summary_text, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.chat_id,
    row.branch_id,
    row.covers_from_message_id,
    row.covers_to_message_id,
    row.summary_text,
    row.created_at,
  );
  return row;
}
