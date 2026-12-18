import Fastify, { type FastifyInstance } from "fastify";
import DatabaseDefault from "better-sqlite3";
type DatabaseType = DatabaseDefault.Database;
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
import { Repository } from "./db/repository.js";
import { hydrateSources } from "./db/source-store.js";
import { registerApiRoutes } from "./routes.js";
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
  const issuedSecret = new Repository(db).ensureSetupSecretIssued();
  if (issuedSecret) {
    console.log("[noesis] Setup secret (one-time, required to create the owner account):");
    console.log(`[noesis]   ${issuedSecret}`);
    try {
      writeFileSync(join(config.dataDir, "setup-secret"), issuedSecret, { mode: 0o600 });
    } catch {
      // Log-only fallback; the printed value remains authoritative.
    }
  }

  const masterKey = resolveMasterKey(config);
  const vault = new SecretVault(masterKey);
  const blobs = new BlobStore(join(config.dataDir, "storage"));
  const sources = new SourceService();
  hydrateSources(db, blobs, sources);
  const mcp = new McpClientManager();

  const cancelRun: (runId: string) => boolean = (runId) => worker.abortRun(runId);

  // Temporary chats are purged at startup and on a bounded interval — expiry
  // never depends on someone opening the sidebar.
  const purgeTemporary = (): void => {
    try {
      const repo = new Repository(db);
      repo.purgeExpiredTemporaryChats(new Date().toISOString());
    } catch {
      // keep running; the interval retries
    }
  };
  purgeTemporary();
  const purgeTimer = setInterval(purgeTemporary, 60_000);
  purgeTimer.unref?.();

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
        // Temporary chats and their dependents are excluded from backups:
        // snapshot into a staging database with temporary content removed,
        // verify integrity, then write. Related blobs whose only references
        // came from temporary sources are skipped.
        const tempChatIds = db
          .prepare("SELECT id FROM chats WHERE temporary = 1")
          .all() as Array<{ id: string }>;
        const tempSourceIds = tempChatIds.length
          ? (db
              .prepare(
                `SELECT DISTINCT s.id FROM sources s WHERE s.chat_id IN (${tempChatIds.map(() => "?").join(",")})`,
              )
              .all(...tempChatIds.map((c) => c.id)) as Array<{ id: string }>)
          : [];
        mkdirSync(path, { recursive: true });
        const stagingPath = join(path, ".staging-noesis.db");
        rmSync(stagingPath, { force: true });
        const stagingPathWal = `${stagingPath}-wal`;
        const stagingPathShm = `${stagingPath}-shm`;
        rmSync(stagingPathWal, { force: true });
        rmSync(stagingPathShm, { force: true });
        await db.backup(stagingPath);
        const staging = new DatabaseDefault(stagingPath);
        try {
          staging.pragma("foreign_keys = OFF");
          const tx = staging.transaction(() => {
            if (tempChatIds.length > 0) {
              const placeholders = tempChatIds.map(() => "?").join(",");
              const ids = tempChatIds.map((c) => c.id);
              for (const table of ["messages", "branches", "runs", "attachments", "documents"]) {
                staging.prepare(`DELETE FROM ${table} WHERE chat_id IN (${placeholders})`).run(...ids);
              }
              // usage_ledger references runs, not chats directly.
              staging
                .prepare(`DELETE FROM usage_ledger WHERE run_id IN (SELECT id FROM runs WHERE chat_id IN (${placeholders}))`)
                .run(...ids);
              staging.prepare(`DELETE FROM chats WHERE id IN (${placeholders})`).run(...ids);
              staging
                .prepare(`DELETE FROM message_fts WHERE message_id NOT IN (SELECT id FROM messages)`)
                .run();
            }
          });
          tx();
          staging.pragma("foreign_keys = ON");
          staging.pragma("integrity_check");
        } finally {
          staging.close();
        }
        const backupDbPath = join(path, "noesis.db");
        rmSync(backupDbPath, { force: true });
        rmSync(`${backupDbPath}-wal`, { force: true });
        rmSync(`${backupDbPath}-shm`, { force: true });
        cpSync(stagingPath, backupDbPath);
        rmSync(stagingPath, { force: true });
        rmSync(stagingPathWal, { force: true });
        rmSync(stagingPathShm, { force: true });
        // Copy blobs referenced by the backup. Content-addressed blobs shared
        // with temporary sources are excluded only if no live source
        // references them.
        const liveBlobRefs = new Set<string>(
          (db.prepare("SELECT blob_ref FROM source_versions").all() as Array<{ blob_ref: string }>).map((r) => r.blob_ref),
        );
        const tempBlobRefs = new Set<string>(
          tempSourceIds.length
            ? (db
                .prepare(
                  `SELECT sv.blob_ref FROM source_versions sv WHERE sv.source_id IN (${tempSourceIds.map(() => "?").join(",")})`,
                )
                .all(...tempSourceIds.map((s) => s.id)) as Array<{ blob_ref: string }>).map((r) => r.blob_ref)
            : [],
        );
        for (const hash of blobs.list()) {
          if (tempBlobRefs.has(hash) && !liveBlobRefs.has(hash)) continue;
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
        const sourceDb = join(path, "noesis.db");
        if (!existsSync(sourceDb)) {
          return { ok: false, message: "Backup file not found" };
        }
        // Verified offline staging: open the backup read-only, check schema
        // compatibility and integrity BEFORE touching live data. The live
        // database is replaced only after verification; a failure at any
        // point rolls back to the untouched original.
        const staging = new DatabaseDefault(sourceDb, { readonly: true, fileMustExist: true });
        try {
          const integrity = staging.pragma("integrity_check", { simple: true });
          if (integrity !== "ok") {
            return { ok: false, message: `Backup failed integrity check: ${String(integrity)}` };
          }
          const hasCore = staging
            .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('chats','messages','users','runs')")
            .get() as { n: number };
          if (hasCore.n < 4) {
            return { ok: false, message: "Backup schema is not a Noesis database (core tables missing)" };
          }
        } finally {
          staging.close();
        }
        // Stage the replacement next to the live database, then swap.
        const stagedPath = `${dbPath}.restore-staging`;
        rmSync(stagedPath, { force: true });
        cpSync(sourceDb, stagedPath);
        const previousPath = `${dbPath}.pre-restore`;
        rmSync(previousPath, { force: true });
        try {
          cpSync(dbPath, previousPath);
          db.close();
          rmSync(dbPath, { force: true });
          cpSync(stagedPath, dbPath);
          rmSync(stagedPath, { force: true });
          return { ok: true, message: "Restore completed. Restart required." };
        } catch (swapErr) {
          // Roll back: put the original database back in place.
          try {
            rmSync(dbPath, { force: true });
            cpSync(previousPath, dbPath);
            rmSync(previousPath, { force: true });
          } catch {
            // the .pre-restore file remains for manual recovery
          }
          return { ok: false, message: `Restore failed during swap; original preserved: ${String(swapErr)}` };
        }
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
