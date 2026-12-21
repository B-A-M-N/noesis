import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import { McpAddServerRequest, McpToolCallRequest } from "@noesis/contracts";
import { newId } from "@noesis/sources/util";
import type { ServerContext } from "../context.js";
import { loadMcpLaunchProfiles } from "../config.js";
import type { FastifyRequest } from "fastify";

/** Authenticated user ID for this request (same convention as routes.ts). */
function currentUser(request: FastifyRequest): string {
  return (request as FastifyRequest & { user: { id: string } }).user.id;
}
import { redactSecrets } from "../storage/vault.js";
import { validate, notFound, unprocessable, conflict } from "./http.js";

const McpOAuthStartRequest = z.object({
  authorizationEndpoint: z.string().url(),
  tokenEndpoint: z.string().url(),
  clientId: z.string().min(1).max(200),
  redirectUri: z.string().url(),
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
  approvedToolNames: z.array(z.string().min(1).max(200)).max(200).optional(),
  disabled: z.boolean().optional(),
});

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

  app.get("/api/v1/mcp/servers", async () => ({
    servers: mcp.listConfigs().map((cfg) => {
      const disc = mcp.getDiscovery(cfg.id);
      return {
        ...(redactSecrets(cfg) as Record<string, unknown>),
        discoveredTools: disc?.tools ?? [],
      };
    }),
  }));

  // Operator-installed stdio launch profiles: list IDs so the browser can
  // reference (never name) a launch configuration.
  app.get("/api/v1/mcp/launch-profiles", async () => ({
    profiles: ctx.launchProfiles.map((p) => ({ id: p.id, command: p.command })),
  }));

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
      launchProfileHash = createHash("sha256").update(JSON.stringify({ command: profile.command, args: profile.args, cwd: profile.cwd, env: profile.env ?? {} })).digest("hex");
    }
    let secretRef: string | null = null;
    if (body.bearerToken) secretRef = ctx.vault.encrypt(body.bearerToken);
    mcp.registerConfig({
      id,
      name: body.name,
      transport: body.transport,
      endpoint: body.endpoint,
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
        "INSERT INTO mcpservers (id, name, transport, endpoint, command, args_json, cwd, secret_ref, approved_tools_json, disabled, discovery_json, created_at, updated_at, launch_profile_id, launch_profile_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?)",
      )
      .run(id, body.name, body.transport, body.endpoint ?? null, launch?.command ?? null, JSON.stringify(launch?.args ?? []), launch?.cwd ?? null, secretRef, JSON.stringify(body.approvedToolNames), now, now, launchProfileId, launchProfileHash);
    return reply.code(201).send({ server: redactSecrets({ id, name: body.name, transport: body.transport }) });
  });

  app.patch("/api/v1/mcp/servers/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(McpUpdateServerSchema, request.body, reply);
    if (!body) return;
    const cfg = mcp.getConfig(id);
    const dbRow = ctx.db
      .prepare("SELECT id, discovery_json, approved_tools_json, disabled FROM mcpservers WHERE id = ?")
      .get(id) as { id: string; discovery_json: string | null; approved_tools_json: string | null; disabled: number } | undefined;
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
    const nextDisabled = body.disabled !== undefined ? body.disabled : Boolean(cfg.disabled);
    const now = new Date().toISOString();
    ctx.db
      .prepare("UPDATE mcpservers SET approved_tools_json = ?, disabled = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(nextApproved), nextDisabled ? 1 : 0, now, id);
    mcp.registerConfig({
      ...cfg,
      approvedToolNames: nextApproved,
      disabled: nextDisabled,
    });
    if (nextDisabled) {
      await mcp.disconnect(id).catch(() => {});
    }
    const updatedCfg = mcp.getConfig(id)!;
    return {
      server: {
        ...(redactSecrets(updatedCfg) as Record<string, unknown>),
        discoveredTools: mcp.getDiscovery(id)?.tools ?? [],
      },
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
    if (meta.state !== body.state) return unprocessable(reply, "OAuth state mismatch");
    if (meta.redirectUri !== body.redirectUri) return unprocessable(reply, "OAuth redirect URI mismatch");

    const verifier = ctx.vault.decrypt(meta.verifierRef);
    const tokenRes = await fetch(meta.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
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
    // Revocation must reach the transport immediately: drop the warm client
    // so the next call re-reads current (credential-less) state.
    const cfg = mcp.getConfig(id);
    if (cfg) {
      mcp.registerConfig({ ...cfg, bearerToken: undefined });
      await mcp.disconnect(id).catch(() => {});
    }
    return { ok: true };
  });
}
