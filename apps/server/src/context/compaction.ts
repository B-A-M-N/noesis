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
    if (orderedHistoryIds.includes(row.covers_to_message_id)) {
      return { summary: row.summary_text, throughMessageId: row.covers_to_message_id };
    }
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
