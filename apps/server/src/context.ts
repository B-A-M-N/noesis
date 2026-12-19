import type Database from "better-sqlite3";
import type { SourceService, McpClientManager } from "@noesis/sources";
import type { SecretVault } from "./storage/vault.js";
import type { BlobStore } from "./storage/blobs.js";

export interface ServerContext {
  db: Database.Database;
  dataDir: string;
  sources: SourceService;
  mcp: McpClientManager;
  vault: SecretVault;
  blobs: BlobStore;
  enqueueRun: (runId: string) => void;
  cancelRun: (runId: string) => boolean;
  backup: (path: string) => Promise<{ ok: boolean; message: string }>;
  restore: (path: string) => Promise<{ ok: boolean; message: string }>;
}
