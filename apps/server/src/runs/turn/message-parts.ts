/** Message part persistence helpers (G-3). Extracted verbatim from
 * execute-turn.ts; re-exported there. */
import type Database from "better-sqlite3";

export function persistMessageParts(db: Database.Database, messageId: string, parts: Array<Record<string, unknown>>): void {
  db.prepare("UPDATE messages SET parts_json = ? WHERE id = ?").run(JSON.stringify(parts), messageId);
}

export function appendMessageParts(db: Database.Database, messageId: string, extra: Array<Record<string, unknown>>): void {
  if (extra.length === 0) return;
  const row = db.prepare("SELECT parts_json FROM messages WHERE id = ?").get(messageId) as { parts_json: string | null } | undefined;
  const existing = row?.parts_json ? (JSON.parse(row.parts_json) as Array<Record<string, unknown>>) : [];
  persistMessageParts(db, messageId, [...existing, ...extra]);
}
