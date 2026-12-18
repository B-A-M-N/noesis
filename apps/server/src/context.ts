import type Database from "better-sqlite3";
import type { SourceService, McpClientManager } from "@noesis/sources";
import type { SecretVault } from "./storage/vault.js";
import type { BlobStore } from "./storage/blobs.js";
import type { RunWorker } from "./worker.js";

export interface ServerContext {
  db: Database.Database;
  sources: SourceService;
  mcp: McpClientManager;
  vault: SecretVault;
  blobs: BlobStore;
  enqueueRun: (runId: string) => void;
  cancelRun: (runId: string) => boolean;
  backup: (path: string) => Promise<{ ok: boolean; message: string }>;
  restore: (path: string) => Promise<{ ok: boolean; message: string }>;
  /** Leased worker: sole authority for request assembly and dispatch. */
  worker: RunWorker;
  /** Per-chat pending preview scope (sources/attachments about to be sent). */
  pendingPreviewScope: Map<string, { sourceScopeIds: string[]; attachmentIds: string[] }>;
}
