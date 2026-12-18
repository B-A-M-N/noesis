import Fastify, { type FastifyInstance } from "fastify";
import type { Database } from "better-sqlite3";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import staticPlugin from "@fastify/static";
import { existsSync, mkdirSync, readFileSync, writeFileSync, cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runMigrations, openDatabase } from "./db/schema.js";
import { loadConfig, resolveMasterKey, resolveWebRoot, type ServerConfig } from "./config.js";
import { BlobStore } from "./storage/blobs.js";
import { SecretVault } from "./storage/vault.js";
import { SourceService, McpClientManager } from "@noesis/sources";
import { hydrateSources } from "./db/source-store.js";
import { registerApiRoutes } from "./routes.js";
import { RunWorker } from "./worker.js";
import type { ServerContext } from "./context.js";

export interface ServerHandles {
  app: FastifyInstance;
  db: Database;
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

  const masterKey = resolveMasterKey(config);
  const vault = new SecretVault(masterKey);
  const blobs = new BlobStore(join(config.dataDir, "storage"));
  const sources = new SourceService();
  hydrateSources(db, blobs, sources);
  const mcp = new McpClientManager();

  const cancelRun: (runId: string) => boolean = (runId) => worker.abortRun(runId);

  const ctx: ServerContext = {
    db,
    sources,
    mcp,
    vault,
    blobs,
    enqueueRun: () => {
      // The worker polls for queued runs; enqueue is a no-op signal.
    },
    cancelRun,
    backup: async (path) => {
      try {
        mkdirSync(join(path, "blobs"), { recursive: true });
        await db.backup(join(path, "noesis.db"));
        for (const hash of blobs.list()) {
          const data = blobs.get(hash);
          if (data) writeFileSync(join(path, "blobs", hash), data);
        }
        return { ok: true, message: `Backup completed to ${path}` };
      } catch (err) {
        return { ok: false, message: String(err) };
      }
    },
    restore: async (path) => {
      try {
        if (!existsSync(join(path, "noesis.db"))) {
          return { ok: false, message: "Backup file not found" };
        }
        rmSync(dbPath, { force: true });
        cpSync(join(path, "noesis.db"), dbPath);
        return { ok: true, message: "Restore completed. Restart required." };
      } catch (err) {
        return { ok: false, message: String(err) };
      }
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

  const shutdown = async () => {
    worker.stop();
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
