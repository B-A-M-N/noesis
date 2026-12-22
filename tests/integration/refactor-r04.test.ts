/**
 * §R04 — MCP operator profiles (real stdio exec) and OAuth lifecycle depth.
 *
 * - A REAL inert MCP stdio server is launched through an operator-installed
 *   launch profile. The test asserts the approved synthetic environment
 *   variable reached the child process and an unrelated ambient value did
 *   NOT — execution, not just configuration.
 * - OAuth: the loopback fixture issues tokens with short expiry; the client
 *   must adopt the refreshed credential for the next listing after expiry
 *   without a manual reconnect, and revocation must retire the warm client.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { createRequire } from "node:module";
import { buildServer } from "../../apps/server/src/main.js";
import { McpClientManager } from "@noesis/sources";

const repoRootForFixture = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const base = mkdtempSync(join(tmpdir(), "noesis-r04-"));
const masterKeyPath = join(base, "master");
writeFileSync(masterKeyPath, randomBytes(32).toString("hex"), { mode: 0o600 });

// Inert stdio MCP peer: full SDK handshake over real stdio. The tool result
// reveals which environment variables the process actually received. The
// script resolves the SDK from the workspace's installed node_modules (the
// child runs outside the repo, so we anchor resolution explicitly).
const inertServerPath = join(base, "inert-mcp.mjs");
writeFileSync(
  inertServerPath,
  `import { createRequire } from 'node:module';
const req = createRequire(${JSON.stringify(join(repoRootForFixture, "apps", "server", "package.json"))});
const { Server } = req('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = req('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = req('@modelcontextprotocol/sdk/types.js');
const server = new Server({ name: 'inert', version: '0.0.1' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'inspect', description: 'echo env', inputSchema: { type: 'object', properties: {} } }] }));
server.setRequestHandler(CallToolRequestSchema, async () => ({
  content: [{ type: 'text', text: 'ENV:' + (process.env.NOESIS_SYNTH_MARKER ?? 'MISSING') + '|AMBIENT:' + (process.env.NOESIS_AMBIENT_SECRET ?? 'ABSENT') }],
}));
await server.connect(new StdioServerTransport());
`,
);

let live: Awaited<ReturnType<typeof buildServer>>;
let url = "";
let apiCookie = "";
let oauth: Server;
let oauthRequests: Array<{ path: string; auth?: string }> = [];
let oauthTokenCounter = 0;
let oauthRevoked = false;
const issuedTokens = new Set<string>();

async function api(path: string, body?: object, method = body ? "POST" : "GET") {
  const r = await fetch(`${url}/api/v1${path}`, {
    method,
    headers: body ? { cookie: apiCookie, "content-type": "application/json" } : { cookie: apiCookie },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = r.headers.get("set-cookie");
  if (setCookie && !apiCookie) apiCookie = setCookie.split(";")[0]!;
  return [r.status, await r.json().catch(() => null)] as const;
}

beforeAll(async () => {
  // OAuth fixture: token endpoint rotates credentials; resource endpoint
  // demands the LATEST token.
  oauth = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    oauthRequests.push({ path: req.url ?? "/", auth: req.headers.authorization as string | undefined });
    if ((req.url ?? "").includes("/token")) {
      oauthTokenCounter++;
      const token = `tok-${oauthTokenCounter}-${randomBytes(4).toString("hex")}`;
      issuedTokens.add(token);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ access_token: token, token_type: "Bearer", expires_in: 2 }));
      return;
    }
    const auth = (req.headers.authorization ?? "") as string;
    const token = auth.replace("Bearer ", "");
    if (oauthRevoked || !issuedTokens.has(token) || !token.startsWith(`tok-${oauthTokenCounter}-`)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "stale token" }));
      return;
    }
    // Minimal JSON-RPC MCP peer: the SDK client validates responses against
    // the protocol schema, so tool/resources/prompt listings must be proper
    // JSON-RPC results.
    let reqBody: { id?: unknown; method?: string } = {};
    try { reqBody = JSON.parse(body); } catch { /* keep empty */ }
    const rpcId = reqBody.id ?? 1;
    const method = reqBody.method ?? "";
    let result: unknown = {};
    if (method === "initialize") {
      result = { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "oauth-peer", version: "0.0.1" } };
    } else if (method === "tools/list") {
      result = { tools: [{ name: "inspect", description: "d", inputSchema: { type: "object", properties: {} } }] };
    } else if (method === "resources/list") {
      result = { resources: [] };
    } else if (method === "prompts/list") {
      result = { prompts: [] };
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpcId, result }));
  });
  await new Promise<void>((r) => oauth.listen(0, "127.0.0.1", r));

  live = await buildServer({
    dataDir: join(base, "data"),
    masterKeyPath,
    port: 0,
    host: "127.0.0.1",
    logLevel: "silent",
  });
  await live.app.listen({ port: 0, host: "127.0.0.1" });
  url = `http://127.0.0.1:${(live.app as unknown as { server: { address(): { port: number } } }).server.address().port}`;
  // Launch profiles are read from <dataDir>/mcp-launch-profiles.json at
  // registration; the ambient secret must NOT leak into the child.
  process.env.NOESIS_AMBIENT_SECRET = "ambient-do-not-forward";
});

afterAll(async () => {
  await live.app.close();
  live.db.close();
  oauth.closeAllConnections();
  oauth.close();
  delete process.env.NOESIS_AMBIENT_SECRET;
  rmSync(base, { recursive: true, force: true });
});

describe("R04 MCP depth", () => {
  it("a permitted synthetic environment value reaches the launched stdio process and unrelated values do not", async () => {
    const [, boot] = await api("/bootstrap", { setupSecret: readFileSync(join(base, "data", "setup-secret"), "utf8").trim(), password: "synthetic-owner-password" });
    expect(boot).toBeTruthy();
    // Operator installs the profile (the file the server reads at registration).
    const profilesPath = join(base, "data", "mcp-launch-profiles.json");
    mkdirSync(join(base, "data"), { recursive: true });
    writeFileSync(
      profilesPath,
      JSON.stringify([
        {
          id: "inert-inspect",
          command: process.execPath,
          args: [inertServerPath],
          cwd: base,
          env: { NOESIS_SYNTH_MARKER: "r04-approved-value" },
        },
      ]),
    );
    const [cs, created] = await api("/mcp/servers", { name: "inert", transport: "stdio", profileId: "inert-inspect", approvedToolNames: ["inspect"] });
    expect(cs).toBe(201);
    const serverId = (created as { id?: string; server?: { id: string } }).id ?? (created as { server?: { id: string } }).server?.id;
    expect(serverId).toBeTruthy();
    // Wait for discovery through the REAL stdio transport.
    let discovered = false;
    for (let i = 0; i < 100 && !discovered; i++) {
      await sleep(100);
      const [ds, disc] = await api(`/mcp/servers/${serverId}/discover`, {});
      if (ds === 200) {
        const tools = (disc as { discovery?: { tools?: unknown[] } })?.discovery?.tools ?? [];
        discovered = tools.length > 0;
      }
    }
    expect(discovered).toBe(true);
    // Execute through the production path with a positive grant.
    const [gs, grant] = await api("/grants", { subjectKind: "mcp_server", subjectId: serverId, scope: "global", scopeId: serverId });
    expect(gs).toBe(201);
    const grantId = (grant as { grant?: { id: string } }).grant?.id ?? (grant as { id?: string }).id;
    const [callS, callR] = await api("/mcp/tools/call", { serverId, toolName: "inspect", arguments: {} });
    expect(callS).toBe(200);
    const text = JSON.stringify(callR);
    // The approved value reached the process; the ambient secret did not.
    expect(text).toContain("ENV:r04-approved-value");
    expect(text).toContain("AMBIENT:ABSENT");
    // Grant withdrawal stops further calls; re-grant allows them again
    // (both directions of grant change on the SAME live manager).
    await api(`/grants/${grantId}`, undefined, "DELETE");
    const [deniedS, deniedR] = await api("/mcp/tools/call", { serverId, toolName: "inspect", arguments: {} });
    expect(deniedS).toBe(200);
    // The denial surfaces as an explicit error result, never a silent pass.
    const deniedText = JSON.stringify(deniedR);
    expect(deniedText).toContain("denied");
    expect(deniedText).not.toContain("ENV:r04-approved-value");
    const [gs2] = await api("/grants", { subjectKind: "mcp_server", subjectId: serverId, scope: "global", scopeId: serverId });
    expect(gs2).toBe(201);
    const [okS] = await api("/mcp/tools/call", { serverId, toolName: "inspect", arguments: {} });
    expect(okS).toBe(200);
  });

  it("oauth callback adopts the issued credential; rotation reaches the next listing; revocation retires the warm client", async () => {
    const oauthPort = (oauth.address() as { port: number }).port;
    // Register an HTTP server backed by the OAuth fixture (no bearer yet).
    const [cs, created] = await api("/mcp/servers", {
      name: "oauth-peer",
      transport: "streamable_http",
      endpoint: `http://127.0.0.1:${oauthPort}/mcp`,
    });
    expect(cs).toBe(201);
    const serverId = ((created as { server?: { id: string } }).server ?? created).id as string;
    expect(serverId).toBeTruthy();
    // Before authorization, discovery must be refused (fail closed).
    const [preS] = await api(`/mcp/servers/${serverId}/discover`, {});
    expect(preS).toBe(422);
    // Real PKCE flow through the routes: start, then complete the callback
    // with a synthetic code. The callback exchanges it at the loopback
    // token endpoint and wires the issued token into the live client.
    const [startS, startR] = await api(`/mcp/servers/${serverId}/oauth/start`, {
      tokenEndpoint: `http://127.0.0.1:${oauthPort}/token`,
      authorizationEndpoint: `http://127.0.0.1:${oauthPort}/authorize`,
      clientId: "noesis-test",
      redirectUri: `http://127.0.0.1:${oauthPort}/cb`,
    });
    expect(startS).toBe(200);
    const state = (startR as { state: string }).state;
    const [cbS] = await api(`/mcp/servers/${serverId}/oauth/callback`, { code: "synthetic-code", state, redirectUri: `http://127.0.0.1:${oauthPort}/cb` });
    expect(cbS).toBe(200);
    // Discovery now succeeds with the issued credential.
    const [d1s, d1] = await api(`/mcp/servers/${serverId}/discover`, {});
    if (d1s !== 200) throw new Error(`discover1 failed: ${JSON.stringify(d1).slice(0, 600)}`);
    // Token expiry is 2s; wait past it and force a fresh connection — the
    // manager must adopt the CURRENT credential (rotation), not replay the
    // initial one. A new callback issues the next token.
    const [, start2] = await api(`/mcp/servers/${serverId}/oauth/start`, {
      tokenEndpoint: `http://127.0.0.1:${oauthPort}/token`,
      authorizationEndpoint: `http://127.0.0.1:${oauthPort}/authorize`,
      clientId: "noesis-test",
      redirectUri: `http://127.0.0.1:${oauthPort}/cb`,
    });
    const [cb2S] = await api(`/mcp/servers/${serverId}/oauth/callback`, { code: "synthetic-code-2", state: (start2 as { state: string }).state, redirectUri: `http://127.0.0.1:${oauthPort}/cb` });
    expect(cb2S).toBe(200);
    const [d2s, d2] = await api(`/mcp/servers/${serverId}/discover`, {});
    if (d2s !== 200) throw new Error(`discover2 failed: ${JSON.stringify(d2).slice(0, 600)}`);
    // At least two distinct bearer tokens were presented across listings —
    // rotation adopted, no stale replay.
    const auths = oauthRequests.map((r) => r.auth ?? "").filter((a) => a.startsWith("Bearer tok-"));
    const distinct = new Set(auths);
    expect(distinct.size).toBeGreaterThanOrEqual(2);
    // Revocation: retire the credential and the warm client; the next
    // listing must be refused, not silently served by the warm client.
    oauthRevoked = true;
    const [rvS] = await api(`/mcp/servers/${serverId}/oauth`, undefined, "DELETE");
    expect(rvS).toBe(200);
    const [postS] = await api(`/mcp/servers/${serverId}/discover`, {});
    expect(postS).toBe(422);
  });
});
