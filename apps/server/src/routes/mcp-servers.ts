import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import { McpAddServerRequest, McpToolCallRequest } from "@noesis/contracts";
import { newId } from "@noesis/sources/util";
import type { ServerContext } from "../context.js";
import { loadMcpLaunchProfiles, hashMcpLaunchProfile } from "../config.js";
import { discoverInstalledMcpServers, resolveDiscoveredEnv } from "../mcp/discover-installed.js";
import type { FastifyRequest } from "fastify";

/** Authenticated user ID for this request (same convention as routes.ts). */
function currentUser(request: FastifyRequest): string {
  return (request as FastifyRequest & { user: { id: string } }).user.id;
}
import { validate, notFound, unprocessable, conflict } from "./http.js";

/** Body of POST /mcp/import-installed: the operator-confirmed subset of
 * discovered installed servers to register. Explicit per-request — scanning
 * alone never registers anything. */
const ImportInstalledMcpRequest = z.object({
  names: z.array(z.string().min(1).max(120)).min(1).max(64),
  /** Per-server tool-call ceiling applied to every imported server. */
  toolTimeoutMs: z.number().int().min(1_000).max(15 * 60_000).nullable().optional(),
});

// OAuth endpoints flow into window.open() and anchor hrefs in the web UI —
// bare z.string().url() accepts javascript: and file:. Restrict to http(s);
// plain http is allowed only for loopback hosts (local MCP gateways).
const HttpUrl = z
  .string()
  .url()
  .refine((raw) => {
    try {
      const u = new URL(raw);
      if (u.protocol === "https:") return true;
      if (u.protocol === "http:") {
        const h = u.hostname;
        return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]" || h.endsWith(".localhost");
      }
      return false;
    } catch {
      return false;
    }
  }, "must be an http(s) URL (http only for loopback hosts)");

const McpOAuthStartRequest = z.object({
  authorizationEndpoint: HttpUrl,
  tokenEndpoint: HttpUrl,
  clientId: z.string().min(1).max(200),
  redirectUri: HttpUrl,
  scope: z.string().max(500).optional(),
});

const McpOAuthCallbackRequest = z.object({
  state: z.string().min(1),
  code: z.string().min(1),
  redirectUri: z.string().url(),
});

function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

const McpUpdateServerSchema = z.object({
  // Audit P1: Kontrol exposes 185 tools; the old 200-name ceiling made bulk
  // approval impossible. Catalog sizes are bounded by the provider itself.
  approvedToolNames: z.array(z.string().min(1).max(400)).max(4000).optional(),
  /** Per-server tool-call ceiling in ms; clamped to [1s, 15min]. */
  toolTimeoutMs: z.number().int().min(1_000).max(15 * 60_000).nullable().optional(),
  // Audit P1: re-approve a changed stdio launch profile — re-resolves the
  // operator file, re-hashes the fingerprint, and re-enables the server.
  profileId: z.string().min(1).max(100).optional(),
  disabled: z.boolean().optional(),
  /** Bearer token rotation (audit P2): replace the stored credential.
   * Empty string clears it. */
  bearerToken: z.string().max(4096).optional(),
  // §5 mention alias edit; uniqueness enforced by the route + DB index.
  mentionAlias: z
    .string()
    .min(1)
    .max(48)
    .regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase letters, digits and dashes")
    .nullable()
    .optional(),
});

/** §5 mention catalog for the composer picker: display name + alias + tool
 * counts + connection status. Sanitized: never endpoints, never credentials. */
const RESERVED_ALIASES = new Set(["noesis", "system", "operator", "internal", "mcp"]);

function deriveAlias(name: string, id: string): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "mcp";
  return RESERVED_ALIASES.has(base) ? `${base}-${id.replace(/[^a-z0-9]/gi, "").slice(-6)}` : base;
}
/** Reserve suffix space within the 48-char alias budget and retry until the
 * candidate is free — a derived alias can never collide with a stored one. */
function candidateAlias(base: string, id: string, attempt: number): string {
  const suffix = attempt === 0 ? id.replace(/[^a-z0-9]/gi, "").slice(-6) : `${id.replace(/[^a-z0-9]/gi, "").slice(-6)}${attempt}`;
  const stem = base.slice(0, Math.max(1, 48 - suffix.length - 1)).replace(/-+$/, "");
  return `${stem}-${suffix}`;
}

function allocateUniqueAliasFrom(db: { prepare: (sql: string) => { get: (param: string) => unknown } }, name: string, id: string): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "mcp";
  for (let attempt = 0; ; attempt++) {
    const candidate = RESERVED_ALIASES.has(base) || attempt > 0 ? candidateAlias(base, id, attempt) : base;
    if (!db.prepare("SELECT id FROM mcpservers WHERE mention_alias = ?").get(candidate)) return candidate;
  }
}

/**
 * MCP server registry, discovery, tool calls, and OAuth/PKCE client plumbing
 * (§4). Extracted from `sources-mcp.ts`; sources/attachments/evidence routes
 * stay in their own registrar.
 */
export function registerMcpRoutes(
  app: FastifyInstance,
  ctx: Pick<ServerContext, "db" | "dataDir" | "mcp" | "vault" | "launchProfiles">,
): void {
  const { mcp } = ctx;

  // P0 §1.4 (response projection): the ONLY fields a browser response may
  // carry. No config spreading and no key-name redaction heuristics — a
  // launch profile's args/env can never leak through a cleverly named key.
  function publicServerView(cfgId: string, cfgName: string, transport: string, disabled: boolean, approved: string[]): Record<string, unknown> {
    const disc = mcp.getDiscovery(cfgId);
    const row = ctx.db.prepare("SELECT mention_alias, tool_timeout_ms, launch_profile_id, launch_profile_hash FROM mcpservers WHERE id = ?").get(cfgId) as
      | { mention_alias: string | null; tool_timeout_ms: number | null; launch_profile_id: string | null; launch_profile_hash: string | null }
      | undefined;
    // Audit P1: surface WHY a stdio server is disabled — the stored launch
    // fingerprint no longer matching the operator profile (the pre-P0-3
    // hydration bug) silently disabled servers with no visible reason. The
    // mismatch check re-hashes the profile from the operator's file, so the
    // UI can offer a one-click re-approve.
    let profileMismatch = false;
    if (row?.launch_profile_id && row.launch_profile_hash) {
      const profiles = loadMcpLaunchProfiles(ctx.dataDir);
      const profile = profiles.find((p) => p.id === row.launch_profile_id);
      profileMismatch = Boolean(profile && hashMcpLaunchProfile(profile) !== row.launch_profile_hash);
    }
    return {
      id: cfgId,
      name: cfgName,
      transport,
      mentionAlias: row?.mention_alias ?? null,
      toolTimeoutMs: row?.tool_timeout_ms ?? null,
      launchProfileId: row?.launch_profile_id ?? null,
      disabled,
      profileMismatch,
      // Safe tool descriptors: name + description + the advisory read-only
      // annotation (P1-02: categorization aid only, never authority). Never
      // input schemas that could embed operator strings, never launch
      // metadata.
      discoveredTools: (disc?.tools ?? []).map((t) => ({
        name: t.name,
        description: t.description,
        readOnlyHint: (t.annotations as { readOnlyHint?: boolean } | undefined)?.readOnlyHint === true,
      })),
      approvedToolNames: [...approved],
      approvedCount: approved.length,
      connected: Boolean(disc) && !disabled,
    };
  }

  app.get("/api/v1/mcp/servers", async () => ({
    servers: mcp.listConfigs().map((cfg) =>
      publicServerView(cfg.id, cfg.name, cfg.transport, Boolean(cfg.disabled), cfg.approvedToolNames ?? []),
    ),
  }));

  // Operator-installed stdio launch profiles: list IDs so the browser can
  // reference (never name) a launch configuration.
  app.get("/api/v1/mcp/launch-profiles", async () => ({
    profiles: ctx.launchProfiles.map((p) => ({ id: p.id, command: p.command })),
  }));

  // Installed-server discovery (P1 MCP workstream): scan known local MCP
  // config sources and propose imports. Values of referenced environment
  // variables are NEVER returned — only key names, so the UI can prompt for
  // credentials without leaking what the source file holds. No launches or
  // registrations happen here; the operator confirms per entry through the
  // existing Add flow (launch authority stays with operator profiles).
  app.get("/api/v1/mcp/discover-installed", async () => ({
    discovered: discoverInstalledMcpServers().map((d) => ({
      source: d.source,
      configPath: d.configPath,
      name: d.name,
      transport: d.transport,
      command: d.command,
      argsCount: d.args?.length ?? 0,
      url: d.url,
      envKeys: d.envKeys,
    })),
  }));

  // Import an operator-confirmed subset of installed servers. stdio entries
  // get a merged launch profile in <dataDir>/mcp-launch-profiles.json
  // (operator-owned file, deduped by profile id, fingerprint covers
  // command+args+env); every server registers with ZERO approved tools, then
  // tool discovery runs. Explicit POST — scanning alone never registers.
  app.post("/api/v1/mcp/import-installed", async (request, reply) => {
    const body = validate(ImportInstalledMcpRequest, request.body, reply);
    if (!body) return;
    const discovered = discoverInstalledMcpServers();
    const results: Array<{ name: string; ok: boolean; serverId?: string; tools?: number; error?: string }> = [];
    const profilesPath = join(ctx.dataDir, "mcp-launch-profiles.json");
    const readProfiles = (): Array<Record<string, unknown>> => {
      if (!existsSync(profilesPath)) return [];
      try {
        const raw = JSON.parse(readFileSync(profilesPath, "utf8")) as unknown;
        return Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
      } catch {
        return [];
      }
    };
    const profiles = readProfiles();
    let profilesDirty = false;

    for (const name of body.names) {
      const entry = discovered.find((d) => d.name === name);
      if (!entry) {
        results.push({ name, ok: false, error: "Not found among installed MCP servers; rerun discovery" });
        continue;
      }
      const transport = entry.transport === "http" ? "streamable_http" : "stdio";
      if (ctx.db.prepare("SELECT id FROM mcpservers WHERE name = ?").get(entry.name)) {
        results.push({ name, ok: false, error: "Already registered; delete it first to re-import" });
        continue;
      }
      const id = newId("mcp");
      const alias = allocateUniqueAliasFrom(ctx.db, entry.name, id);
      if (RESERVED_ALIASES.has(alias)) {
        results.push({ name, ok: false, error: `Mention alias "@${alias}" is reserved; register manually with a custom alias` });
        continue;
      }
      try {
        let launchProfileId: string | null = null;
        let launchProfileHash: string | null = null;
        let launch: { command: string; args: string[]; env?: Record<string, string> } | null = null;
        if (transport === "stdio") {
          launchProfileId = `imported-${entry.source}-${entry.name}`.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 64);
          const profile = { id: launchProfileId, command: entry.command!, args: entry.args ?? [], cwd: null as string | null, env: resolveDiscoveredEnv(entry) };
          launch = { command: profile.command, args: profile.args, env: Object.keys(profile.env).length > 0 ? profile.env : undefined };
          // Canonical hash helper (P0-3): the previous inline hash omitted
          // cwd, so startup hydration (which hashes cwd: null) always
          // mismatched and auto-disabled every imported stdio server.
          launchProfileHash = hashMcpLaunchProfile(profile);
          const idx = profiles.findIndex((p) => p["id"] === launchProfileId);
          if (idx >= 0) profiles[idx] = profile;
          else profiles.push(profile);
          profilesDirty = true;
        }
        const endpoint = transport === "streamable_http" ? entry.url! : `stdio:${launchProfileId}`;
        mcp.registerConfig({
          id,
          name: entry.name,
          transport,
          endpoint,
          ...(launch ? { command: launch.command, args: launch.args, env: launch.env } : {}),
          approvedToolNames: [],
          toolTimeoutMs: body.toolTimeoutMs ?? undefined,
        });
        const now = new Date().toISOString();
        ctx.db
          .prepare(
            "INSERT INTO mcpservers (id, name, transport, endpoint, command, args_json, cwd, secret_ref, approved_tools_json, disabled, discovery_json, tool_timeout_ms, created_at, updated_at, launch_profile_id, launch_profile_hash, mention_alias) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, 0, NULL, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            id,
            entry.name,
            transport,
            endpoint,
            launch?.command ?? null,
            JSON.stringify(launch?.args ?? []),
            JSON.stringify([]),
            body.toolTimeoutMs ?? null,
            now,
            now,
            launchProfileId,
            launchProfileHash,
            alias,
          );
        // Tool discovery mirrors POST /mcp/servers/:id/discover: same
        // persistence contract, failures leave the server registered with
        // zero discovered tools rather than rolling back the import.
        let tools = 0;
        try {
          const discovery = await mcp.discover(id, true);
          const updatedApproved = mcp.getConfig(id)?.approvedToolNames ?? [];
          ctx.db
            .prepare("UPDATE mcpservers SET discovery_json = ?, approved_tools_json = ?, updated_at = ? WHERE id = ?")
            .run(JSON.stringify(discovery), JSON.stringify(updatedApproved), new Date().toISOString(), id);
          tools = discovery.tools?.length ?? 0;
        } catch {
          // discovery failure is non-fatal for the import itself
        }
        results.push({ name, ok: true, serverId: id, tools });
      } catch (err) {
        results.push({ name, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }

    if (profilesDirty) {
      writeFileSync(profilesPath, JSON.stringify(profiles, null, 2) + "\n", { mode: 0o600 });
      ctx.launchProfiles = loadMcpLaunchProfiles(ctx.dataDir);
    }
    return { results };
  });

  app.post("/api/v1/mcp/servers", async (request, reply) => {
    const body = validate(McpAddServerRequest, request.body, reply);
    if (!body) return;
    const id = newId("mcp");
    // Launch authority (§F): stdio command/args/cwd/env resolve ONLY from an
    // operator-installed profile. Browser-provided launch details are not a
    // schema field anymore, so anything arriving here is a contract violation.
    let launch: { command: string; args: string[]; cwd: string | null; env?: Record<string, string> } | null = null;
    let launchProfileId: string | null = null;
    let launchProfileHash: string | null = null;
    let launchProfileEnv: Record<string, string> | null = null;
    if (body.transport === "stdio") {
      if (!body.profileId) return unprocessable(reply, "stdio servers require an operator-installed launch profile ID");
      // Profiles re-read from the operator file at registration so edits
      // apply without a server restart; ctx.launchProfiles seeds the
      // browser-facing catalog.
      const profiles = loadMcpLaunchProfiles(ctx.dataDir);
      const profile = profiles.find((p) => p.id === body.profileId);
      if (!profile) {
        return unprocessable(reply, `Launch profile "${body.profileId}" is not installed on this server; ask the operator to add it to <NOESIS_DATA_DIR>/mcp-launch-profiles.json`);
      }
      launch = { command: profile.command, args: profile.args, cwd: profile.cwd, env: profile.env ?? undefined };
      launchProfileEnv = profile.env ?? null;
      launchProfileId = body.profileId;
      launchProfileHash = hashMcpLaunchProfile(profile);
    }
    // §5 / P1 mention alias: explicit choice wins; otherwise a UNIQUE
    // derived alias is allocated up front (retrying with suffixes) and the
    // ACTUAL value persists — the derived fallback can never duplicate
    // another server's explicit or derived alias.
    const alias = body.mentionAlias ?? allocateUniqueAliasFrom(ctx.db, body.name, id);
    if (RESERVED_ALIASES.has(alias)) {
      return unprocessable(reply, `Mention alias "@${alias}" is reserved; choose another`);
    }
    const aliasClash = ctx.db.prepare("SELECT id FROM mcpservers WHERE mention_alias = ?").get(alias);
    if (aliasClash) {
      return conflict(reply, `Mention alias "@${alias}" is already used by another MCP server`);
    }
    let secretRef: string | null = null;
    if (body.bearerToken) secretRef = ctx.vault.encrypt(body.bearerToken);
    mcp.registerConfig({
      id,
      name: body.name,
      transport: body.transport,
      endpoint: body.endpoint,
      toolTimeoutMs: body.toolTimeoutMs ?? undefined,
      ...(launch
        ? {
            command: launch.command,
            args: launch.args,
            cwd: launch.cwd ?? undefined,
            // Operator-profile environment additions reach the transport (§review
            // round 3 item 4): the stored fingerprint includes them; so must the
            // constructed manager configuration.
            env: launchProfileEnv ?? undefined,
          }
        : {}),
      bearerToken: body.bearerToken,
      approvedToolNames: body.approvedToolNames,
    });
    const now = new Date().toISOString();
    ctx.db
      .prepare(
        "INSERT INTO mcpservers (id, name, transport, endpoint, command, args_json, cwd, secret_ref, approved_tools_json, disabled, discovery_json, tool_timeout_ms, created_at, updated_at, launch_profile_id, launch_profile_hash, mention_alias) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, ?)",
      )
      .run(id, body.name, body.transport, body.endpoint ?? null, launch?.command ?? null, JSON.stringify(launch?.args ?? []), launch?.cwd ?? null, secretRef, JSON.stringify(body.approvedToolNames), body.toolTimeoutMs ?? null, now, now, launchProfileId, launchProfileHash, alias);
    return reply.code(201).send({
      server: publicServerView(id, body.name, body.transport, false, body.approvedToolNames ?? []),
    });
  });

  // P1-2: server deletion. The import flow tells operators to "delete it
  // first to re-import" — with no route to do so, that instruction dead-ended.
  // Transaction revokes ALL grants bound to the server (standing and
  // turn-scoped) so no orphaned authorization survives the deletion; the
  // registry unregister and client disconnect happen outside the write tx.
  app.delete("/api/v1/mcp/servers/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const cfg = mcp.getConfig(id);
    const dbRow = ctx.db.prepare("SELECT id, launch_profile_id FROM mcpservers WHERE id = ?").get(id) as
      | { id: string; launch_profile_id: string | null }
      | undefined;
    if (!cfg || !dbRow) return notFound(reply, "MCP server not found");
    const revokeTx = ctx.db.transaction(() => {
      ctx.db.prepare("UPDATE grants SET revoked_at = ? WHERE subject_kind = 'mcp_server' AND subject_id = ? AND revoked_at IS NULL").run(new Date().toISOString(), id);
      ctx.db.prepare("DELETE FROM mcpservers WHERE id = ?").run(id);
    });
    revokeTx();
    await mcp.disconnect(id).catch(() => {});
    mcp.unregisterConfig(id);
    // Remove an orphaned imported profile when nothing references it.
    if (dbRow.launch_profile_id?.startsWith("imported-")) {
      const profilesPath = join(ctx.dataDir, "mcp-launch-profiles.json");
      if (existsSync(profilesPath)) {
        try {
          const profiles = JSON.parse(readFileSync(profilesPath, "utf8")) as Array<Record<string, unknown>>;
          const referenced = ctx.db
            .prepare("SELECT COUNT(*) AS n FROM mcpservers WHERE launch_profile_id = ?")
            .get(dbRow.launch_profile_id) as { n: number };
          if (referenced.n === 0) {
            const filtered = profiles.filter((p) => p["id"] !== dbRow.launch_profile_id);
            writeFileSync(profilesPath, JSON.stringify(filtered, null, 2) + "\n", { mode: 0o600 });
            ctx.launchProfiles = loadMcpLaunchProfiles(ctx.dataDir);
          }
        } catch {
          // profile cleanup is best-effort; the row is already gone
        }
      }
    }
    return { ok: true };
  });

  app.patch("/api/v1/mcp/servers/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(McpUpdateServerSchema, request.body, reply);
    if (!body) return;
    const cfg = mcp.getConfig(id);
    const dbRow = ctx.db
      .prepare("SELECT id, discovery_json, approved_tools_json, disabled, tool_timeout_ms FROM mcpservers WHERE id = ?")
      .get(id) as
      | { id: string; discovery_json: string | null; approved_tools_json: string | null; disabled: number; tool_timeout_ms: number | null }
      | undefined;
    if (!cfg || !dbRow) return notFound(reply, "MCP server not found");

    let nextApproved = cfg.approvedToolNames;
    if (body.approvedToolNames !== undefined) {
      const disc = mcp.getDiscovery(id) ?? (dbRow.discovery_json ? (JSON.parse(dbRow.discovery_json) as { tools?: Array<{ name: string }> }) : null);
      const declared = new Set((disc?.tools ?? []).map((t) => t.name));
      const unique = Array.from(new Set(body.approvedToolNames));
      for (const name of unique) {
        if (!declared.has(name)) {
          return unprocessable(reply, `Tool "${name}" is not in the discovered tool list for server "${cfg.name}"; run Discover first`);
        }
      }
      nextApproved = unique;
    }
    // §5 / P1 alias edit: a store alias is NEVER set to NULL — clearing
    // falls back to a uniquely ALLOCATED derived alias inside one
    // transaction, so a derived fallback cannot collide with another
    // server's explicit alias (review §3 P1: the clear-then-duplicate bug).
    let nextAliasValue: string | null = null;
    let aliasUpdate = false;
    if (body.mentionAlias !== undefined) {
      aliasUpdate = true;
      if (body.mentionAlias === null) {
        nextAliasValue = allocateUniqueAliasFrom(ctx.db, cfg.name, id);
      } else {
        if (RESERVED_ALIASES.has(body.mentionAlias)) {
          return unprocessable(reply, `Mention alias "@${body.mentionAlias}" is reserved; choose another`);
        }
        const clash = ctx.db.prepare("SELECT id FROM mcpservers WHERE mention_alias = ? AND id != ?").get(body.mentionAlias, id);
        if (clash) return conflict(reply, `Mention alias "@${body.mentionAlias}" is already used by another MCP server`);
        nextAliasValue = body.mentionAlias;
      }
    }
    // Audit P1: launch-profile re-approval. Recompute the stored fingerprint
    // from the operator's CURRENT profile file; re-enable unless the caller
    // explicitly kept the server disabled.
    let reprofiled: { command: string; args: string[]; cwd: string | null; env: Record<string, string> | null; hash: string } | null = null;
    if (body.profileId !== undefined) {
      const profiles = loadMcpLaunchProfiles(ctx.dataDir);
      const profile = profiles.find((p) => p.id === body.profileId);
      if (!profile) {
        return unprocessable(reply, `Launch profile "${body.profileId}" is not installed on this server`);
      }
      if (cfg.transport !== "stdio") {
        return unprocessable(reply, "Launch profiles apply to stdio servers only");
      }
      reprofiled = { command: profile.command, args: profile.args, cwd: profile.cwd ?? null, env: profile.env ?? null, hash: hashMcpLaunchProfile(profile) };
    }
    const nextDisabled = body.disabled !== undefined ? body.disabled : Boolean(cfg.disabled);
    const now = new Date().toISOString();
    // Bearer rotation: encrypt the new token through the same vault path as
    // registration; clearing writes NULL.
    let nextSecretRef: string | null | undefined;
    if (body.bearerToken !== undefined) {
      nextSecretRef = body.bearerToken === "" ? null : ctx.vault.encrypt(body.bearerToken);
    }
    try {
      const tx = ctx.db.transaction(() => {
        // Dynamic SET list. CRITICAL: better-sqlite3 binds a JS `undefined`
        // as NULL — a blanket `SET secret_ref = ?` with an untouched
        // secretRef (undefined) would silently ERASE the stored bearer
        // credential on every tool-approval or disable toggle. Only include
        // secret_ref when the caller actually sent bearerToken ("" = clear
        // to NULL; a value = replace with the encrypted ref).
        const sets: string[] = ["approved_tools_json = ?", "disabled = ?", "updated_at = ?"];
        const params: unknown[] = [JSON.stringify(nextApproved), nextDisabled ? 1 : 0, now];
        if (aliasUpdate) {
          sets.push("mention_alias = ?");
          params.push(nextAliasValue);
        }
        if (body.bearerToken !== undefined) {
          sets.push("secret_ref = ?");
          params.push(nextSecretRef);
        }
        if (body.toolTimeoutMs !== undefined) {
          sets.push("tool_timeout_ms = ?");
          params.push(body.toolTimeoutMs); // null → default; int clamped by schema
        }
        if (reprofiled) {
          sets.push("launch_profile_hash = ?", "command = ?", "args_json = ?", "cwd = ?");
          params.push(reprofiled.hash, reprofiled.command, JSON.stringify(reprofiled.args), reprofiled.cwd);
        }
        params.push(id);
        ctx.db.prepare(`UPDATE mcpservers SET ${sets.join(", ")} WHERE id = ?`).run(...params);
        if (aliasUpdate) {
          const stored = ctx.db.prepare("SELECT mention_alias FROM mcpservers WHERE id = ?").get(id) as { mention_alias: string | null };
          return stored.mention_alias;
        }
        return nextAliasValue;
      });
      tx();
    } catch (err) {
      // The unique index is the backstop: surface a losing race as 409 and
      // leave the in-memory registry untouched.
      if (String(err).includes("UNIQUE constraint failed") && String(err).includes("mention_alias")) {
        return conflict(reply, `Mention alias "@${body.mentionAlias}" is already used by another MCP server`);
      }
      throw err;
    }
    mcp.registerConfig({
      ...cfg,
      ...(reprofiled ? { command: reprofiled.command, args: reprofiled.args, cwd: reprofiled.cwd ?? undefined, env: reprofiled.env ?? undefined } : {}),
      approvedToolNames: nextApproved,
      disabled: nextDisabled,
      toolTimeoutMs: body.toolTimeoutMs !== undefined ? body.toolTimeoutMs ?? undefined : dbRow.tool_timeout_ms ?? undefined,
      // Rotation reaches the live transport: the in-memory registry carries
      // the NEW credential (or none after a clear), never the stale one.
      bearerToken: body.bearerToken !== undefined ? (body.bearerToken === "" ? undefined : body.bearerToken) : cfg.bearerToken,
    });
    // P1-2 (release review): `registerConfig` already rewrites the cached
    // per-tool `approved` flags, so a hot cache needs nothing here. But
    // `disconnect()` (called on disable) DELETES the cache entry while the
    // discovery itself stays persisted in `mcpservers.discovery_json`.
    // Re-enabling without re-discovering therefore left `getDiscovery()`
    // undefined and every call was rejected as "unknown; run discovery
    // first" until a restart. Restore it from the persisted JSON.
    if (!nextDisabled && !mcp.getDiscovery(id) && dbRow.discovery_json) {
      try {
        mcp.hydrateDiscovery(JSON.parse(dbRow.discovery_json) as Parameters<typeof mcp.hydrateDiscovery>[0]);
      } catch {
        // Malformed persisted discovery is not fatal: the next explicit
        // /discover rebuilds it. Never resurrect an unparseable cache.
      }
    }
    if (nextDisabled) {
      await mcp.disconnect(id).catch(() => {});
    }
    return {
      server: publicServerView(id, cfg.name, cfg.transport, nextDisabled, nextApproved),
    };
  });

  // §4 mention catalog: sanitized, cached-safe data for the composer picker.
  // Never contacts servers, performs discovery or returns credentials.
  app.get("/api/v1/mcp/mentions", async () => {
    const rows = ctx.db
      .prepare("SELECT id, name, mention_alias, approved_tools_json, disabled FROM mcpservers ORDER BY name")
      .all() as Array<{ id: string; name: string; mention_alias: string | null; approved_tools_json: string; disabled: number }>;
    // Catalog freshness token (E2E-audit MCP-01..06): the max mutation
    // timestamp across servers. The composer compares it against the value
    // it hydrated at mount and refetches on picker open when stale — a
    // server registered mid-session becomes mentionable without a reload.
    const version = ctx.db
      .prepare("SELECT COALESCE(MAX(updated_at), '') AS v FROM mcpservers")
      .get() as { v: string } | undefined;
    return {
      catalogVersion: version?.v ?? "",
      mentions: rows.map((r) => {
        const disc = mcp.getDiscovery(r.id);
        const approved = JSON.parse(r.approved_tools_json || "[]") as string[];
        const tools = disc?.tools ?? [];
        const approvedTools = tools.filter((t) => approved.includes(t.name));
        return {
          serverId: r.id,
          name: r.name,
          // The stored alias is ALWAYS present post-migration-21 (P1 §3.2);
          // a NULL here is a pre-21 row — fall back to the deterministic
          // derivation for display only, never a duplicate-producing clear.
          alias: r.mention_alias ?? deriveAlias(r.name, r.id),
          toolCount: tools.length,
          approvedCount: approvedTools.length,
          approvedToolNames: approvedTools.map((t) => t.name),
          connected: Boolean(disc) && r.disabled === 0,
          disabled: r.disabled === 1,
          /** needsGrant is resolved per chat by the composer via /grants. */
          needsGrantHint: approvedTools.length === 0,
        };
      }),
    };
  });

  app.post("/api/v1/mcp/servers/:id/discover", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const discovery = await mcp.discover(id, true);
      const updatedApproved = mcp.getConfig(id)?.approvedToolNames ?? [];
      ctx.db
        .prepare("UPDATE mcpservers SET discovery_json = ?, approved_tools_json = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(discovery), JSON.stringify(updatedApproved), new Date().toISOString(), id);
      return { discovery };
    } catch (err) {
      return unprocessable(reply, `Discovery failed: ${String(err)}`);
    }
  });

  app.post("/api/v1/mcp/tools/call", async (request, reply) => {
    const body = validate(McpToolCallRequest, request.body, reply);
    if (!body) return;
    // One authorization decision for manual and model-selected calls (§F):
    // callTool checks enabled server, discovery identity and operator
    // approval. The route adds the explicit operator-context requirement so
    // a manual invocation must name the server it acts on (already implied
    // by body.serverId) and cannot bypass the same gate the model path uses.
    const result = await mcp.callTool(body.serverId, body.toolName, body.arguments as Record<string, unknown>, {
      origin: "manual",
      userId: currentUser(request),
    });
    return { result };
  });

  /** Start PKCE OAuth flow for an MCP server: binds per-connection state, verifier and redirect URI server-side. */
  app.post("/api/v1/mcp/servers/:id/oauth/start", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(McpOAuthStartRequest, request.body, reply);
    if (!body) return;
    const row = ctx.db.prepare("SELECT id FROM mcpservers WHERE id = ?").get(id);
    if (!row) return notFound(reply, "MCP server not found");

    const state = randomBytes(24).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const challenge = pkceChallenge(verifier);
    const expiresAt = Date.now() + 10 * 60_000;

    const oauthMeta = {
      status: "pending",
      state,
      verifierRef: ctx.vault.encrypt(verifier),
      tokenEndpoint: body.tokenEndpoint,
      clientId: body.clientId,
      redirectUri: body.redirectUri,
      expiresAt,
    };
    ctx.db.prepare("UPDATE mcpservers SET oauth_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(oauthMeta), new Date().toISOString(), id);

    const authUrl = new URL(body.authorizationEndpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", body.clientId);
    authUrl.searchParams.set("redirect_uri", body.redirectUri);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    if (body.scope) authUrl.searchParams.set("scope", body.scope);

    return { authorizationUrl: authUrl.toString(), state, expiresAt };
  });

  /** Complete PKCE OAuth callback: verifies state, redirect URI, expiry, exchanges code, stores tokens ONLY in vault. */
  app.post("/api/v1/mcp/servers/:id/oauth/callback", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(McpOAuthCallbackRequest, request.body, reply);
    if (!body) return;
    const row = ctx.db.prepare("SELECT oauth_json FROM mcpservers WHERE id = ?").get(id) as { oauth_json: string | null } | undefined;
    if (!row?.oauth_json) return notFound(reply, "No pending OAuth flow for this MCP server");

    const meta = JSON.parse(row.oauth_json) as {
      status: string;
      state: string;
      verifierRef: string;
      tokenEndpoint: string;
      clientId: string;
      redirectUri: string;
      expiresAt: number;
    };
    if (meta.status !== "pending") return conflict(reply, "OAuth flow is not pending");
    if (Date.now() > meta.expiresAt) return unprocessable(reply, "OAuth state expired");
    // timing-safe state comparison. Mismatch rejects without consuming the
    // pending flow: state is 24 random bytes, brute force is infeasible,
    // and expiry (checked above) is the real consumption path — wiping on
    // the first mismatch turned a fat-fingered callback into a dead flow.
    const stateOk =
      meta.state.length === body.state.length &&
      timingSafeEqual(Buffer.from(meta.state), Buffer.from(body.state));
    if (meta.redirectUri !== body.redirectUri) return unprocessable(reply, "OAuth redirect URI mismatch");
    if (!stateOk) return unprocessable(reply, "OAuth state mismatch");

    const verifier = ctx.vault.decrypt(meta.verifierRef);
    // Bounded exchange: an unbounded fetch held the request (and a warm
    // client slot) indefinitely against a hung token endpoint.
    const tokenRes = await fetch(meta.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(15_000),
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: body.code,
        redirect_uri: meta.redirectUri,
        client_id: meta.clientId,
        code_verifier: verifier,
      }).toString(),
    });
    if (!tokenRes.ok) {
      return unprocessable(reply, `Token exchange failed with HTTP ${tokenRes.status}`);
    }
    const tokenJson = (await tokenRes.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
    if (!tokenJson.access_token) return unprocessable(reply, "Token response missing access_token");

    // Store tokens strictly encrypted in the vault — never in events, browser storage, or exports.
    const encryptedTokens = ctx.vault.encrypt(
      JSON.stringify({
        accessToken: tokenJson.access_token,
        refreshToken: tokenJson.refresh_token ?? null,
        expiresAt: tokenJson.expires_in ? Date.now() + tokenJson.expires_in * 1000 : null,
      }),
    );
    const completedMeta = {
      status: "authorized",
      tokenEndpoint: meta.tokenEndpoint,
      clientId: meta.clientId,
      authorizedAt: new Date().toISOString(),
      expiresAt: tokenJson.expires_in ? Date.now() + tokenJson.expires_in * 1000 : null,
    };
    ctx.db
      .prepare("UPDATE mcpservers SET oauth_json = ?, oauth_secret_ref = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(completedMeta), encryptedTokens, new Date().toISOString(), id);

    // The negotiated credential must reach the transport: re-register the
    // config so warm clients are invalidated and the next connection carries
    // the issued access token (§F: OAuth wired into the actual client).
    const cfg = mcp.getConfig(id);
    if (cfg) {
      mcp.registerConfig({ ...cfg, bearerToken: tokenJson.access_token });
    }

    return { ok: true, status: "authorized", expiresAt: completedMeta.expiresAt };
  });

  /** Revoke OAuth credentials for an MCP server. */
  app.delete("/api/v1/mcp/servers/:id/oauth", async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = ctx.db
      .prepare("UPDATE mcpservers SET oauth_json = NULL, oauth_secret_ref = NULL, updated_at = ? WHERE id = ?")
      .run(new Date().toISOString(), id);
    if (res.changes === 0) return notFound(reply, "MCP server not found");
    // Revocation must reach the transport immediately. If the server has a
    // STATIC bearer credential in the vault, reinstate it as the fallback —
    // passing undefined here made the in-memory config credential-less while
    // startup hydration (which reads secret_ref) would resurrect the token
    // after restart, so revocation behaved differently live vs rebooted.
    const row = ctx.db.prepare("SELECT secret_ref FROM mcpservers WHERE id = ?").get(id) as { secret_ref?: string | null } | undefined;
    const staticBearer = row?.secret_ref ? (ctx.vault.decrypt(row.secret_ref) as string) : undefined;
    const cfg = mcp.getConfig(id);
    if (cfg) {
      mcp.registerConfig({ ...cfg, bearerToken: staticBearer });
      await mcp.disconnect(id).catch(() => {});
    }
    return { ok: true };
  });
}
