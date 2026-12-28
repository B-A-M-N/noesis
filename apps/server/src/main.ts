import Fastify, { type FastifyInstance } from "fastify";
import { decodeAcceptedInput } from "./runs/accepted-input.js";
import DatabaseDefault from "better-sqlite3";
type DatabaseType = DatabaseDefault.Database;
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import staticPlugin from "@fastify/static";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runMigrations, openDatabase } from "./db/schema.js";
import { pruneSessions } from "./auth/sessions.js";
import { loadConfig, resolveMasterKey, resolveWebRoot, loadMcpLaunchProfiles, hashMcpLaunchProfile, type ServerConfig } from "./config.js";
import { BlobStore } from "./storage/blobs.js";
import { SecretVault } from "./storage/vault.js";
import { SourceService, McpClientManager } from "@noesis/sources";
import { Repository } from "./db/repository.js";
import { hydrateSources } from "./db/source-store.js";
import { registerApiRoutes } from "./routes.js";
import { createBackup } from "./db/backup-service.js";
import { RunWorker } from "./worker.js";
import { ToolResultCache } from "./runs/tool-cache.js";
import type { ServerContext } from "./context.js";
import { MAX_UPLOAD_BYTES } from "./upload-limits.js";

export interface ServerHandles {
  app: FastifyInstance;
  db: DatabaseType;
  config: ServerConfig;
  worker: RunWorker;
  sources: SourceService;
  mcp: McpClientManager;
  vault: SecretVault;
  blobs: BlobStore;
  /** Full graceful teardown (worker drain, MCP disconnect, WAL checkpoint). Idempotent. */
  shutdown: () => Promise<void>;
}

export async function buildServer(overrides: Partial<ServerConfig> = {}): Promise<ServerHandles> {
  const config = loadConfig(overrides);
  const dbPath = join(config.dataDir, "noesis.db");
  const { db } = openDatabase(dbPath);

  const migrationResult = runMigrations(db);
  if (migrationResult.applied.length > 0) {
    console.log(`[noesis] applied migrations: ${migrationResult.applied.join(", ")}`);
  }

  // First launch: deliver the one-time setup secret ONLY through the
  // owner-only setup file `<NOESIS_DATA_DIR>/setup-secret` (mode 0600) —
  // never through service logs. Bootstrap requires it; there is no
  // unauthenticated owner-creation path.
  //
  // Pending-install recovery: if a previous start issued a hash but the file
  // was lost before bootstrap (deleted, tmpfs cleanup, failed copy), this
  // start reissues a fresh secret under local startup control — the previous
  // hash is invalidated first so the lost value can never complete setup,
  // and an intact pending file is preserved (never reissued, so a value an
  // operator already read stays valid). After bootstrap the file is consumed
  // and reissue can never happen again.
  if (!new Repository(db).owner.isBootstrapped()) {
    const repoForSetup = new Repository(db);
    // Legacy-snapshot reconciliation BEFORE any setup-secret issuance
    // (check 7): a restored older backup with exactly one valid owner is
    // already set up — mark it complete so no new setup file is created and
    // /setup can never offer a second owner on a populated instance.
    try {
      if (repoForSetup.owner.reconcileLegacyOwner()) {
        console.log("[noesis] Existing owner account detected without setup state; setup marked complete.");
      }
    } catch (reconcileErr) {
      console.error(`[noesis] ${String(reconcileErr)}`);
      throw reconcileErr;
    }
    if (!repoForSetup.owner.isBootstrapped()) {
    const secretPath = join(config.dataDir, "setup-secret");
    const hasPendingHash = repoForSetup.owner.getSetupSecretHash() != null;
    const fileExists = existsSync(secretPath);
    let issuedSecret: string | null = null;
    if (!fileExists) {
      // Recover (or issue fresh): invalidate any prior pending hash, then
      // generate a new secret and hash atomically-ish — a write failure
      // below discards the hash, keeping the failure actionable and the
      // next restart a clean retry.
      repoForSetup.owner.clearUnissuedSetupSecret();
      issuedSecret = repoForSetup.owner.ensureSetupSecretIssued();
    } else if (!hasPendingHash) {
      // File present but no pending hash (e.g. restored data directory with
      // a leftover file): reissue so the stale file content is not trusted.
      repoForSetup.owner.clearUnissuedSetupSecret();
      issuedSecret = repoForSetup.owner.ensureSetupSecretIssued();
    }
    if (issuedSecret != null) {
      try {
        writeFileSync(secretPath, issuedSecret, { mode: 0o600 });
      } catch (cause) {
        repoForSetup.owner.clearUnissuedSetupSecret();
        throw new Error(
          `Cannot write the one-time setup secret to ${secretPath}: ${(cause as Error).message}. ` +
            "Fix the data directory permissions (or point NOESIS_DATA_DIR at a writable location) and restart; a fresh secret will be issued.",
        );
      }
      console.log(`[noesis] One-time setup secret written to ${secretPath} (mode 0600).`);
      console.log("[noesis] Next: use its value to create the owner account at /setup — it is required once, then consumed.");
    }
    }
  }

  const masterKey = resolveMasterKey(config);
  const vault = new SecretVault(masterKey);
  const blobs = new BlobStore(join(config.dataDir, "storage"));
  const sources = new SourceService();
  hydrateSources(db, blobs, sources);
  const mcp = new McpClientManager();
  // Read-only tool result cache (cost workstream §3): shared across runs,
  // user-scoped, read-only-hinted tools only; authorization is always
  // rechecked live before a cached value is served.
  const toolResultCache = new ToolResultCache();
  const baseRegisterConfig = mcp.registerConfig.bind(mcp);
  mcp.registerConfig = (config) => {
    // Config or approval changes invalidate that server's cached results.
    toolResultCache.invalidateServer(config.id);
    baseRegisterConfig(config);
  };
  const baseUnregisterConfig = mcp.unregisterConfig.bind(mcp);
  mcp.unregisterConfig = (id) => {
    toolResultCache.invalidateServer(id);
    baseUnregisterConfig(id);
  };
  // Compulsory per-invocation authorization (§D): one positive CURRENT grant
  // for this exact call, checked immediately before the SDK effect — after
  // queue wait and connection setup. Manually invoked operators pass their
  // explicit scope via `invocation`; the model path passes the run context.
  mcp.authorizeCall = ({ serverId, runId, toolName, origin, userId }) => {
    // P0 §1.3 (per-call enforcement): authorization is GRANT-IDENTITY based,
    // not scope-based. The executing run's accepted bindings name the exact
    // grant IDs frozen at acceptance; a CURRENT active grant that is merely
    // in-scope (e.g. a replacement granted after acceptance) cannot
    // authorize a call for an old job. A terminal run authorizes nothing —
    // a cancelled or completed run can never mint another effect.
    // P0 §1.3: MANUAL operator calls use the EXPLICIT separate authorization
    // path — an authenticated owner with a positive CURRENT grant for this
    // server. They never inherit run bindings and can never impersonate the
    // model path (origin is pinned by the route).
    if (origin === "manual") {
      if (!userId) return false;
      return db
        .prepare(
          `SELECT 1 FROM grants
           WHERE subject_kind = 'mcp_server' AND subject_id = ? AND revoked_at IS NULL LIMIT 1`,
        )
        .get(serverId) != null;
    }
    if (!runId) return false;
    type RunRowLite = { id: string; chat_id: string; parent_run_id: string | null; root_run_id: string | null; state: string; frozen_input_json: string };
    const run = db.prepare("SELECT id, chat_id, parent_run_id, root_run_id, state, frozen_input_json FROM runs WHERE id = ?").get(runId) as RunRowLite | undefined;
    if (!run) return false;
    // Only a live, non-terminal run may execute effects.
    if (["completed", "partial", "failed", "cancelled"].includes(run.state)) return false;
    // Ancestry: children inherit the ROOT's accepted bindings; an
    // incomplete lineage fails closed.
    const rootId = run.root_run_id ?? (run.parent_run_id ? null : run.id);
    if (run.parent_run_id && rootId == null) return false;
    // §A: decode through the SINGLE decoder — a legacy/unbound/malformed
    // row fails closed here too (never invents permission to execute).
    const decoded = decodeAcceptedInput(run.frozen_input_json);
    const bindings: Array<{ grantId: string; serverId: string; toolName: string }> =
      decoded.executable && decoded.job.operation === "turn"
        ? (decoded.job.acceptedToolBindings ?? [])
        : [];
    // Fail closed: no accepted bindings → nothing authorizes (legacy rows
    // never widen). The binding must match THIS run's root, the exact
    // server, and the exact tool, and its grant ID must STILL be active.
    if (bindings.length === 0) return false;
    const accepted = bindings.find((b) => b.serverId === serverId && (toolName == null || b.toolName === toolName));
    if (!accepted) return false;
    const grantActive = db
      .prepare(
        `SELECT 1 FROM grants
         WHERE id = ? AND subject_kind = 'mcp_server' AND subject_id = ? AND revoked_at IS NULL
         LIMIT 1`,
      )
      .get(accepted.grantId, serverId);
    if (!grantActive) return false;
    // The grant must still cover the executing scope: the root run's
    // chat/project (standing scopes) or the root run ID itself (turn grant).
    const rootRow = rootId != null && rootId !== run.id
      ? (db.prepare("SELECT id, chat_id, state FROM runs WHERE id = ?").get(rootId) as { id: string; chat_id: string; state: string } | undefined)
      : { id: run.id, chat_id: run.chat_id, state: run.state };
    if (!rootRow) return false;
    // A terminal ROOT authorizes nothing either (children die with it).
    if (rootRow.id !== run.id && ["completed", "partial", "failed", "cancelled"].includes(rootRow.state)) return false;
    const covering = db
      .prepare(
        `SELECT 1 FROM grants
         WHERE id = ? AND subject_kind = 'mcp_server' AND subject_id = ? AND revoked_at IS NULL
           AND (scope = 'global'
                OR (scope = 'chat' AND scope_id = ?)
                OR (scope = 'project' AND scope_id = ?)
                OR (scope = 'turn' AND scope_id = ?))
         LIMIT 1`,
      )
      .get(accepted.grantId, serverId, rootRow.chat_id, rootRow.chat_id
        ? (db.prepare("SELECT project_id FROM chats WHERE id = ?").get(rootRow.chat_id) as { project_id: string | null } | undefined)?.project_id ?? ""
        : "", rootRow.id);
    return covering != null;
  };
  // Hydrate persisted MCP server configs and discovery snapshots across restarts.
  try {
    const mcpRows = db
      .prepare(
        "SELECT id, name, transport, endpoint, command, args_json, cwd, secret_ref, approved_tools_json, disabled, discovery_json, oauth_json, oauth_secret_ref, launch_profile_id, launch_profile_hash, tool_timeout_ms FROM mcpservers",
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
      oauth_json: string | null;
      oauth_secret_ref: string | null;
      launch_profile_id: string | null;
      launch_profile_hash: string | null;
      tool_timeout_ms: number | null;
    }>;
    for (const row of mcpRows) {
      // One credential resolution path: the OAuth access token (stored
      // encrypted at authorization) takes precedence; a static bearer token
      // is the explicit fallback. Either way the HTTP transport carries the
      // issued credential — OAuth-authorized servers no longer connect
      // unauthenticated after restart (§F).
      let bearerToken: string | undefined;
      if (row.oauth_secret_ref) {
        try {
          const oauth = JSON.parse(vault.decrypt(row.oauth_secret_ref)) as {
            accessToken?: string;
            refreshToken?: string | null;
            expiresAt?: number | null;
          };
          if (typeof oauth.accessToken === "string" && oauth.accessToken.length > 0) bearerToken = oauth.accessToken;
          // Pre-connect expiry: tokens are stored with expires_at but were
          // never refreshed, so OAuth servers permanently broke once the
          // first access token aged out. Refresh synchronously at startup
          // (bounded) when the access token is expired/expiring and a
          // refresh token exists.
          if (
            typeof oauth.refreshToken === "string" &&
            oauth.refreshToken.length > 0 &&
            typeof oauth.expiresAt === "number" &&
            Date.now() > oauth.expiresAt - 60_000
          ) {
            try {
              const oauthMeta = row.oauth_json ? (JSON.parse(row.oauth_json) as { tokenEndpoint?: string; clientId?: string }) : null;
              if (oauthMeta?.tokenEndpoint && oauthMeta.clientId) {
                const refreshed = await fetch(oauthMeta.tokenEndpoint, {
                  method: "POST",
                  headers: { "content-type": "application/x-www-form-urlencoded" },
                  signal: AbortSignal.timeout(15_000),
                  body: new URLSearchParams({
                    grant_type: "refresh_token",
                    refresh_token: oauth.refreshToken,
                    client_id: oauthMeta.clientId,
                  }).toString(),
                });
                if (refreshed.ok) {
                  const next = (await refreshed.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
                  if (typeof next.access_token === "string") {
                    bearerToken = next.access_token;
                    const merged = {
                      accessToken: next.access_token,
                      refreshToken: next.refresh_token ?? oauth.refreshToken,
                      expiresAt: next.expires_in ? Date.now() + next.expires_in * 1000 : null,
                    };
                    const updated = vault.encrypt(JSON.stringify(merged));
                    db.prepare("UPDATE mcpservers SET oauth_secret_ref = ?, updated_at = ? WHERE id = ?").run(
                      updated,
                      new Date().toISOString(),
                      row.id,
                    );
                  }
                }
              }
            } catch {
              // refresh failed (offline endpoint, timeout) — fall through to
              // the possibly-stale access token; connect() will surface the
              // 401 instead of silently pretending the credential is valid.
            }
          }
        } catch {
          // leave undefined if vault key mismatch
        }
      }
      if (!bearerToken && row.secret_ref) {
        try {
          bearerToken = vault.decrypt(row.secret_ref);
        } catch {
          // leave undefined if vault key mismatch
        }
      }
      // Operator launch-profile re-resolution (§F): the stored command
      // snapshot is PROVENANCE, never authority. At startup a stdio server
      // must re-resolve its current operator profile; a missing, changed or
      // legacy-unbound profile disables the server pending explicit
      // re-approval (restore must not resurrect executable definitions).
      let profileMismatch = false;
      let launch: { command?: string; args?: string[]; cwd?: string; env?: Record<string, string> } | undefined;
      if (row.transport === "stdio") {
        if (row.launch_profile_id) {
          const profile = loadMcpLaunchProfiles(config.dataDir).find((p) => p.id === row.launch_profile_id);
          if (!profile) {
            profileMismatch = true; // profile removed by the operator
          } else {
            const currentHash = hashMcpLaunchProfile(profile);
            if (row.launch_profile_hash && currentHash !== row.launch_profile_hash) {
              profileMismatch = true; // definition changed since approval
            }
            launch = {
              command: profile.command,
              args: profile.args,
              cwd: profile.cwd ?? undefined,
              // Profile environment additions reach the transport (§review
              // round 3 item 4): the approved fingerprint includes them.
              env: profile.env ?? undefined,
            };
          }
        } else {
          profileMismatch = true; // legacy row: command snapshot without an approved profile
        }
      }
      mcp.registerConfig({
        id: row.id,
        name: row.name,
        transport: row.transport,
        endpoint: row.endpoint ?? undefined,
        // Never pass the stored snapshot as launch authority: only the
        // re-resolved profile (which equals it when unchanged).
        ...launch,
        bearerToken,
        approvedToolNames: row.approved_tools_json ? (JSON.parse(row.approved_tools_json) as string[]) : [],
        disabled: row.disabled === 1 || profileMismatch,
        toolTimeoutMs: row.tool_timeout_ms ?? undefined,
      });
      if (profileMismatch) {
        db.prepare("UPDATE mcpservers SET disabled = 1 WHERE id = ?").run(row.id);
      }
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
      pruneSessions(db);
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
    trustProxy: config.trustProxy,
    allowRemoteServicePrincipals: config.allowRemoteServicePrincipals,
    launchProfiles: loadMcpLaunchProfiles(config.dataDir),
    sources,
    mcp,
    vault,
    blobs,
    enqueueRun: (runId) => {
      // Event-driven worker wake (audit Edit 2.2) — assigned after the
      // worker exists (see `wakeEnqueue` below); before wiring, the signal
      // is buffered into the pending set so no early enqueue is lost.
      pendingWakeRuns.add(runId);
      drainPendingWakes();
    },
    cancelRun,
    backup: async (path) => {
      return createBackup(db, config.dataDir, path);
    },
    restore: async () => {
      // Live replacement while this process serves the database is retired:
      // a restored file behind an open handle splits history and lets the old
      // process keep serving stale data. Restore is an offline operator
      // action via the CLI into an empty target.
      return {
        ok: false,
        message:
          "Live restore is unavailable while the server is running. Stop the server, then run: pnpm restore --path <backup> --data-dir <empty target dir>",
      };
    },
  };

  // ONE shared result cache (round-3 P0 §3): execution (worker) and the
  // registration invalidation hook above use the same instance, so an
  // endpoint replacement can never leave stale bytes in a second cache.
  const worker = new RunWorker({ ...ctx, toolResultCache });
  // Event-driven wake wiring (audit Edit 2.2): every enqueue claims its run
  // on the next setImmediate instead of waiting up to one poll interval.
  const pendingWakeRuns = new Set<string>();
  const drainPendingWakes = (): void => {
    worker.wake();
    pendingWakeRuns.clear();
  };

  const app = Fastify({
    logger: { level: config.logLevel },
    trustProxy: config.trustProxy,
  });
  // Route registry for tests/tooling: Fastify 5 has no enumerable router
  // table, so the openapi coverage test reads this (set by onRoute, which
  // fires for every route registered AFTER the hook is attached).
  (app as FastifyInstance & { noesisRegisteredRoutes?: Array<{ method: string; url: string }> }).noesisRegisteredRoutes = [];
  app.addHook("onRoute", (route) => {
    const registry = (app as FastifyInstance & { noesisRegisteredRoutes?: Array<{ method: string; url: string }> }).noesisRegisteredRoutes;
    registry?.push({ method: String(route.method), url: route.url });
  });


  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: MAX_UPLOAD_BYTES, files: 10 } });
  // Baseline security headers on every response. Route handlers that set a
  // stricter content-security-policy (attachment/image byte routes) win:
  // onSend only fills the header when the route did not. The CSP allows
  // exactly what the built SPA loads: own scripts/styles, inline styles
  // (React style props), self-hosted images and data/blob previews.
  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("x-frame-options", "DENY");
    reply.header("referrer-policy", "no-referrer");
    if (!reply.getHeader("content-security-policy")) {
      reply.header(
        "content-security-policy",
        // font-src data: — KaTeX ships its fonts as data: URIs in the built
        // CSS; without it Chromium logs a console error per font load,
        // which the e2e console-error guards treat as a page failure.
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
      );
    }
    return payload;
  });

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
    // Idempotent: every buildServer() instance (tests included) got the
    // handlers before; double signals re-entered and double-closed the DB.
    if (shuttingDown) return;
    shuttingDown = true;
    await worker.stopAndDrain();
    await mcp.disconnectAll();
    await app.close();
    try { db.pragma("wal_checkpoint(TRUNCATE)"); } catch { /* already closed */ }
    db.close();
  };
  let shuttingDown = false;
  app.addHook("onClose", async () => {
    // MCP stdio children must die with the app even when shutdown runs
    // through app.close() alone (test servers): they leaked as orphans
    // whenever only the Fastify lifecycle ran.
    await mcp.disconnectAll().catch(() => {});
  });

  worker.start();

  return { app, db, config, worker, sources, mcp, vault, blobs, shutdown };
}

if (import.meta.url === pathToFileURL(realpathSync(process.argv[1] ?? "")).href) {
  buildServer()
    .then(({ app, config, shutdown }) => {
      // Signal handling belongs to the CLI entrypoint, not buildServer():
      // per-instance handlers leaked on every test server and the raw
      // string comparison broke on symlinks/spaces in paths.
      let exiting = false;
      const exit = (signal: NodeJS.Signals) => {
        if (exiting) return;
        exiting = true;
        console.log(`[noesis] ${signal} received, shutting down`);
        const force = setTimeout(() => process.exit(1), 10_000);
        force.unref?.();
        void shutdown().then(() => process.exit(0));
      };
      process.on("SIGINT", () => exit("SIGINT"));
      process.on("SIGTERM", () => exit("SIGTERM"));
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
