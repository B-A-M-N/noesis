import type Database from "better-sqlite3";
import type { SourceService, McpClientManager } from "@noesis/sources";
import type { SecretVault } from "./storage/vault.js";
import type { BlobStore } from "./storage/blobs.js";
import type { McpLaunchProfile } from "./config.js";

export interface ServerContext {
  db: Database.Database;
  dataDir: string;
  /** Reverse-proxy trust flag: when set, x-forwarded-host participates in Origin checks. */
  trustProxy: boolean;
  allowRemoteServicePrincipals: boolean;
  /** Operator-installed MCP stdio launch profiles (launch authority, §F). */
  launchProfiles: McpLaunchProfile[];
  sources: SourceService;
  mcp: McpClientManager;
  vault: SecretVault;
  blobs: BlobStore;
  enqueueRun: (runId: string) => void;
  cancelRun: (runId: string) => boolean;
  backup: (path: string) => Promise<{ ok: boolean; message: string }>;
  restore: (path: string) => Promise<{ ok: boolean; message: string }>;
}
