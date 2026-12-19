import type Database from "better-sqlite3";
import { OwnerStore } from "./owner.js";
import { ConversationStore, type BranchRow, type ChatRow, type MessageRow } from "./conversations.js";
import { RunStore, FencedRollbackError, type RunRow } from "./runs.js";
import { CatalogStore } from "./catalog.js";
import { UsageStore } from "./usage.js";

export { OwnerStore, ConversationStore, RunStore, CatalogStore, UsageStore, FencedRollbackError };
export type { ChatRow, BranchRow, MessageRow, RunRow };

/**
 * Composes the five data-owned SQLite stores over one shared Database handle
 * so cross-domain atomic transactions remain synchronous and single-connection.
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

  isBootstrapped: OwnerStore["isBootstrapped"] = (...a) => this.owner.isBootstrapped(...a);
  getSetupSecretHash: OwnerStore["getSetupSecretHash"] = (...a) => this.owner.getSetupSecretHash(...a);
  markBootstrapped: OwnerStore["markBootstrapped"] = (...a) => this.owner.markBootstrapped(...a);
  ensureSetupSecretIssued: OwnerStore["ensureSetupSecretIssued"] = (...a) => this.owner.ensureSetupSecretIssued(...a);
  createUser: OwnerStore["createUser"] = (...a) => this.owner.createUser(...a);
  getPrimaryUser: OwnerStore["getPrimaryUser"] = (...a) => this.owner.getPrimaryUser(...a);
  findByIdempotency: OwnerStore["findByIdempotency"] = (...a) => this.owner.findByIdempotency(...a);
  saveIdempotency: OwnerStore["saveIdempotency"] = (...a) => this.owner.saveIdempotency(...a);

  createChat: ConversationStore["createChat"] = (...a) => this.conversations.createChat(...a);
  getChat: ConversationStore["getChat"] = (...a) => this.conversations.getChat(...a);
  listChats: ConversationStore["listChats"] = (...a) => this.conversations.listChats(...a);
  listTemporaryChats: ConversationStore["listTemporaryChats"] = (...a) => this.conversations.listTemporaryChats(...a);
  purgeExpiredTemporaryChats: ConversationStore["purgeExpiredTemporaryChats"] = (...a) => this.conversations.purgeExpiredTemporaryChats(...a);
  updateChat: ConversationStore["updateChat"] = (...a) => this.conversations.updateChat(...a);
  deleteChat: ConversationStore["deleteChat"] = (...a) => this.conversations.deleteChat(...a);
  appendMessageAtHead: ConversationStore["appendMessageAtHead"] = (...a) => this.conversations.appendMessageAtHead(...a);
  getBranch: ConversationStore["getBranch"] = (...a) => this.conversations.getBranch(...a);
  listBranches: ConversationStore["listBranches"] = (...a) => this.conversations.listBranches(...a);
  ancestorPath: ConversationStore["ancestorPath"] = (...a) => this.conversations.ancestorPath(...a);
  createBranch: ConversationStore["createBranch"] = (...a) => this.conversations.createBranch(...a);
  setBranchHead: ConversationStore["setBranchHead"] = (...a) => this.conversations.setBranchHead(...a);
  appendMessage: ConversationStore["appendMessage"] = (...a) => this.conversations.appendMessage(...a);
  getMessage: ConversationStore["getMessage"] = (...a) => this.conversations.getMessage(...a);
  listMessages: ConversationStore["listMessages"] = (...a) => this.conversations.listMessages(...a);
  updateMessageContent: ConversationStore["updateMessageContent"] = (...a) => this.conversations.updateMessageContent(...a);
  appendMessageSettings: ConversationStore["appendMessageSettings"] = (...a) => this.conversations.appendMessageSettings(...a);
  updateMessageUsage: ConversationStore["updateMessageUsage"] = (...a) => this.conversations.updateMessageUsage(...a);

  submitTurn(input: Parameters<ConversationStore["submitTurn"]>[1]) {
    return this.conversations.submitTurn({ owner: this.owner, runs: this.runs }, input);
  }

  createRun: RunStore["createRun"] = (...a) => this.runs.createRun(...a);
  getRun: RunStore["getRun"] = (...a) => this.runs.getRun(...a);
  listRunsByChat: RunStore["listRunsByChat"] = (...a) => this.runs.listRunsByChat(...a);
  listQueuedRuns: RunStore["listQueuedRuns"] = (...a) => this.runs.listQueuedRuns(...a);
  updateRunState: RunStore["updateRunState"] = (...a) => this.runs.updateRunState(...a);
  claimRun: RunStore["claimRun"] = (...a) => this.runs.claimRun(...a);
  renewLease: RunStore["renewLease"] = (...a) => this.runs.renewLease(...a);
  finalizeRunFenced: RunStore["finalizeRunFenced"] = (...a) => this.runs.finalizeRunFenced(...a);
  cancelRunAtomic: RunStore["cancelRunAtomic"] = (...a) => this.runs.cancelRunAtomic(...a);
  updateRunConsumed: RunStore["updateRunConsumed"] = (...a) => this.runs.updateRunConsumed(...a);
  appendEventAuto: RunStore["appendEventAuto"] = (...a) => this.runs.appendEventAuto(...a);
  appendEvent: RunStore["appendEvent"] = (...a) => this.runs.appendEvent(...a);
  nextEventSeq: RunStore["nextEventSeq"] = (...a) => this.runs.nextEventSeq(...a);
  listEvents: RunStore["listEvents"] = (...a) => this.runs.listEvents(...a);

  createConnection: CatalogStore["createConnection"] = (...a) => this.catalog.createConnection(...a);
  getConnection: CatalogStore["getConnection"] = (...a) => this.catalog.getConnection(...a);
  listConnections: CatalogStore["listConnections"] = (...a) => this.catalog.listConnections(...a);
  updateConnection: CatalogStore["updateConnection"] = (...a) => this.catalog.updateConnection(...a);
  deleteConnection: CatalogStore["deleteConnection"] = (...a) => this.catalog.deleteConnection(...a);
  setConnectionModels: CatalogStore["setConnectionModels"] = (...a) => this.catalog.setConnectionModels(...a);

  recordUsage: UsageStore["recordUsage"] = (...a) => this.usage.recordUsage(...a);
  sumUsage: UsageStore["sumUsage"] = (...a) => this.usage.sumUsage(...a);
}
