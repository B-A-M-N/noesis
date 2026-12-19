import type Database from "better-sqlite3";
import { OwnerStore } from "./owner.js";
import { ConversationStore } from "./conversations.js";
import { RunStore, FencedRollbackError } from "./runs.js";
import { CatalogStore } from "./catalog.js";
import { UsageStore } from "./usage.js";

export { OwnerStore, ConversationStore, RunStore, CatalogStore, UsageStore, FencedRollbackError };
export type { ChatRow, BranchRow, MessageRow } from "./conversations.js";
export type { RunRow } from "./runs.js";

/**
 * Composes the five data-owned SQLite stores over one shared Database handle
 * so cross-domain atomic transactions remain synchronous and single-connection.
 *
 * §4: no forwarding aliases. Callers name the owning store explicitly
 * (`repo.conversations.getChat(...)`, `repo.runs.appendEventAuto(...)`, …).
 * The acceptance transaction stays inside `db/conversations.ts` (`submitTurn`),
 * composed with the owner and run stores passed in.
 */
export class Repository {
  static readonly TEMPORARY_DEFAULT_TTL_MS = ConversationStore.TEMPORARY_DEFAULT_TTL_MS;
  static readonly TEMPORARY_MAX_TTL_MS = ConversationStore.TEMPORARY_MAX_TTL_MS;

  readonly owner: OwnerStore;
  readonly conversations: ConversationStore;
  readonly runs: RunStore;
  readonly catalog: CatalogStore;
  readonly usage: UsageStore;

  constructor(db: Database.Database) {
    this.owner = new OwnerStore(db);
    this.conversations = new ConversationStore(db);
    this.runs = new RunStore(db, this.conversations);
    this.catalog = new CatalogStore(db);
    this.usage = new UsageStore(db);
  }
}
