import Fastify, { type FastifyInstance } from "fastify";
import DatabaseDefault from "better-sqlite3";
type DatabaseType = DatabaseDefault.Database;
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import staticPlugin from "@fastify/static";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runMigrations, openDatabase } from "./db/schema.js";
import { loadConfig, resolveMasterKey, resolveWebRoot, type ServerConfig } from "./config.js";
import { BlobStore } from "./storage/blobs.js";
import { SecretVault } from "./storage/vault.js";
import { SourceService, McpClientManager } from "@noesis/sources";
import { Repository } from "./db/repository.js";
import { hydrateSources } from "./db/source-store.js";
import { registerApiRoutes } from "./routes.js";
import { createBackup, restoreBackup } from "./db/backup-service.js";
import { RunWorker } from "./worker.js";
import type { ServerContext } from "./context.js";

export interface ServerHandles {
  app: FastifyInstance;
  db: DatabaseType;
  config: ServerConfig;
  worker: RunWorker;
  sources: SourceService;
  mcp: McpClientManager;
  vault: SecretVault;
  blobs: BlobStore;
}

export async function buildServer(overrides: Partial<ServerConfig> = {}): Promise<ServerHandles> {
  const config = loadConfig(overrides);
  const dbPath = join(config.dataDir, "noesis.db");
  const { db } = openDatabase(dbPath);

  const migrationResult = runMigrations(db);
  if (migrationResult.applied.length > 0) {
    console.log(`[noesis] applied migrations: ${migrationResult.applied.join(", ")}`);
  }

  // Fresh install: issue a one-time local setup secret. Its hash is stored;
  // the plain value is printed once AND written next to the data directory
  // (mode 0600) so headless operators and test harnesses can retrieve it
  // without parsing logs. Bootstrap requires it — there is no
  // unauthenticated owner-creation path.
  const issuedSecret = new Repository(db).owner.ensureSetupSecretIssued();
  if (issuedSecret) {
    // The plain secret is delivered ONLY through the owner-only setup file
    // (mode 0600) — never through routine service logs. If the file cannot be
    // written the install must not boot half-initialized: the operator gets a
    // clear, actionable error and a clean retry (the unissued secret is
    // discarded, so no unbootstrapped state with a dangling hash remains).
    const secretPath = join(config.dataDir, "setup-secret");
    try {
      writeFileSync(secretPath, issuedSecret, { mode: 0o600 });
    } catch (cause) {
      new Repository(db).owner.clearUnissuedSetupSecret();
      throw new Error(
        `Cannot write the one-time setup secret to ${secretPath}: ${(cause as Error).message}. ` +
          "Fix the data directory permissions (or point NOESIS_DATA_DIR at a writable location) and restart; a fresh secret will be issued.",
      );
    }
    console.log(`[noesis] One-time setup secret written to ${secretPath} (mode 0600).`);
    console.log("[noesis] Next: use its value to create the owner account at /setup — it is required once, then consumed.");
  }

  const masterKey = resolveMasterKey(config);
  const vault = new SecretVault(masterKey);
  const blobs = new BlobStore(join(config.dataDir, "storage"));
  const sources = new SourceService();
  hydrateSources(db, blobs, sources);
  const mcp = new McpClientManager();
  // Hydrate persisted MCP server configs and discovery snapshots across restarts.
  try {
    const mcpRows = db
      .prepare(
        "SELECT id, name, transport, endpoint, command, args_json, cwd, secret_ref, approved_tools_json, disabled, discovery_json FROM mcpservers",
      )
      .all() as Array<{
      id: string;
      name: string;
      transport: "stdio" | "streamable_http";
      endpoint: string | null;
      command: string | null;
      args_json: string | null;
      cwd: string | null;
      secret_ref: string | null;
      approved_tools_json: string | null;
      disabled: number;
      discovery_json: string | null;
    }>;
    for (const row of mcpRows) {
      let bearerToken: string | undefined;
      if (row.secret_ref) {
        try {
          bearerToken = vault.decrypt(row.secret_ref);
        } catch {
          // leave undefined if vault key mismatch
        }
      }
      mcp.registerConfig({
        id: row.id,
        name: row.name,
        transport: row.transport,
        endpoint: row.endpoint ?? undefined,
        command: row.command ?? undefined,
        args: row.args_json ? (JSON.parse(row.args_json) as string[]) : [],
        cwd: row.cwd ?? undefined,
        bearerToken,
        approvedToolNames: row.approved_tools_json ? (JSON.parse(row.approved_tools_json) as string[]) : [],
        disabled: row.disabled === 1,
      });
      if (row.discovery_json) {
        try {
          mcp.hydrateDiscovery(JSON.parse(row.discovery_json) as Parameters<typeof mcp.hydrateDiscovery>[0]);
        } catch {
          // ignore corrupt cached discovery
        }
      }
    }
  } catch {
    // mcpservers table may not exist on minimal test fixtures
  }

  const cancelRun: (runId: string) => boolean = (runId) => worker.abortRun(runId);

  // Temporary chats are purged at startup and on a bounded interval — expiry
  // never depends on someone opening the sidebar.
  const purgeTemporary = (): void => {
    try {
      const repo = new Repository(db);
      repo.conversations.purgeExpiredTemporaryChats(new Date().toISOString());
    } catch {
      // keep running; the interval retries
    }
  };
  purgeTemporary();
  const purgeTimer = setInterval(purgeTemporary, 60_000);
  purgeTimer.unref?.();

  const ctx: ServerContext = {
    db,
    dataDir: config.dataDir,
    sources,
    mcp,
    vault,
    blobs,
    enqueueRun: () => {
      // The worker polls for queued runs; enqueue is a no-op signal.
    },
    cancelRun,
    backup: async (path) => {
      return createBackup(db, config.dataDir, path);
    },
    restore: async (path) => {
      return restoreBackup(db, dbPath, join(config.dataDir, "storage"), path);
    },
  };

  const worker = new RunWorker(ctx);

  const app = Fastify({
    logger: { level: config.logLevel },
    trustProxy: config.trustProxy,
  });


  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: 25 * 1024 * 1024, files: 10 } });
  await app.register(registerApiRoutes, ctx);

  const webRoot = resolveWebRoot(config);
  if (webRoot) {
    await app.register(staticPlugin, {
      root: webRoot,
      prefix: "/",
      wildcard: false,
      index: ["index.html"],
    });
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith("/api/")) {
        return reply.code(404).send({ error: { code: "not_found", message: "API endpoint not found" } });
      }
      const indexPath = join(webRoot, "index.html");
      if (existsSync(indexPath)) {
        return reply.type("text/html").send(readFileSync(indexPath));
      }
      return reply.code(404).send({ error: { code: "not_found", message: "Web client not built" } });
    });
  }

  app.addHook("onClose", async () => {
    clearInterval(purgeTimer);
    await worker.stopAndDrain();
  });

  const shutdown = async () => {
    await worker.stopAndDrain();
    await mcp.disconnectAll();
    await app.close();
    db.close();
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  worker.start();

  return { app, db, config, worker, sources, mcp, vault, blobs };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  buildServer()
    .then(({ app, config }) => {
      app.listen({ host: config.host, port: config.port })
        .then((address) => {
          console.log(`[noesis] listening on ${address}`);
          console.log(`[noesis] data directory: ${config.dataDir}`);
        })
        .catch((err) => {
          console.error("[noesis] failed to start:", err);
          process.exit(1);
        });
    })
    .catch((err) => {
      console.error("[noesis] startup failed:", err);
      process.exit(1);
    });
}
