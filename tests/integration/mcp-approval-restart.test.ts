import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { buildServer, type ServerHandles } from "../../apps/server/src/main.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const stdioFixture = join(__dirname, "fixtures", "mcp-stdio-server.mjs");

describe("Native MCP discover, approve, revoke, disable, and restart hydration", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  // Two full server boots (initial + restart) plus migration index
  // creation — the 5s default cannot hold both under load. 60s is honest
  // for real boots, not a retry loop.
  it("persists discovered tools and approvals across server restart and enforces revocation/disable", { timeout: 60_000 }, async () => {
    const tmp = mkdtempSync(join(tmpdir(), "noesis-mcp-restart-"));
    const dataDir = join(tmp, "data");
    const keyPath = join(tmp, "master.key");
    writeFileSync(keyPath, randomUUID() + randomUUID(), { mode: 0o600 });
    const password = "correct-horse-battery-staple";

    const startInstance = async (): Promise<ServerHandles> => {
      return buildServer({ dataDir, masterKeyPath: keyPath, logLevel: "silent" });
    };

    let handles = await startInstance();
    cleanups.push(async () => {
      try {
        await handles.worker.stopAndDrain();
        await handles.app.close();
        handles.db.close();
      } catch {
        // already closed
      }
      rmSync(tmp, { recursive: true, force: true });
    });

    let cookie = "";
    const req = async (method: "GET" | "POST" | "PATCH", path: string, payload?: unknown) => {
      const r = await handles.app.inject({
        method,
        url: `/api/v1/${path}`,
        payload: payload as Record<string, unknown> | undefined,
        headers: cookie ? { cookie } : {},
      });
      if (r.cookies.length > 0) {
        cookie = r.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
      }
      return { status: r.statusCode, json: r.body ? (r.json() as Record<string, unknown>) : {} };
    };

    const setupSecret = readFileSync(join(dataDir, "setup-secret"), "utf8").trim();
    expect((await req("POST", "bootstrap", { setupSecret, password })).status).toBe(201);

    // stdio launch authority is operator-owned (§F): install a launch profile
    // the way an operator would, then reference its ID from the browser request.
    writeFileSync(
      join(dataDir, "mcp-launch-profiles.json"),
      JSON.stringify([{ id: "test-fixture", command: process.execPath, args: [stdioFixture], cwd: null, env: {} }]),
    );
    const added = await req("POST", "mcp/servers", {
      name: "Local Stdio Fixture",
      transport: "stdio",
      profileId: "test-fixture",
      approvedToolNames: [],
    });
    expect(added.status).toBe(201);
    const serverId = String((added.json["server"] as { id: string }).id);

    // Approving an undiscovered tool fails with 422
    const badApprove = await req("PATCH", `mcp/servers/${serverId}`, { approvedToolNames: ["echo"] });
    expect(badApprove.status).toBe(422);

    // Discover tools
    const disc = await req("POST", `mcp/servers/${serverId}/discover`, {});
    expect(disc.status).toBe(200);

    // Approve ONLY "echo"
    const approved = await req("PATCH", `mcp/servers/${serverId}`, { approvedToolNames: ["echo"] });
    expect(approved.status).toBe(200);

    // The per-call authorization boundary (§D) requires a positive CURRENT
    // grant on top of operator approval; seed one before any tool call.
    const grantRes = await req("POST", "grants", {
      subjectKind: "mcp_server",
      subjectId: serverId,
      scope: "global",
      scopeId: serverId,
    });
    expect(grantRes.status).toBe(201);

    // Calling approved "echo" succeeds; unapproved tool is denied
    const callOk = await req("POST", "mcp/tools/call", {
      serverId,
      toolName: "echo",
      arguments: { message: "before-restart" },
    });
    expect(callOk.status).toBe(200);
    expect((callOk.json["result"] as { ok: boolean; content: string }).ok).toBe(true);
    expect((callOk.json["result"] as { content: string }).content).toContain("before-restart");

    // --- RESTART SERVER on same dataDir + masterKeyPath ---
    await handles.worker.stopAndDrain();
    await handles.app.close();
    handles.db.close();

    handles = await startInstance();
    cookie = "";
    expect((await req("POST", "login", { password })).status).toBe(200);

    // Persisted server, discovered tools, and approved list all survive restart!
    const listed = await req("GET", "mcp/servers");
    expect(listed.status).toBe(200);
    const servers = listed.json["servers"] as Array<{ id: string; approvedToolNames: string[]; discoveredTools: Array<{ name: string }> }>;
    const hydrated = servers.find((s) => s.id === serverId);
    expect(hydrated).toBeDefined();
    expect(hydrated!.approvedToolNames).toEqual(["echo"]);
    expect(hydrated!.discoveredTools.some((t) => t.name === "echo")).toBe(true);

    // Approved tool still executes after restart
    const callAfter = await req("POST", "mcp/tools/call", {
      serverId,
      toolName: "echo",
      arguments: { message: "after-restart" },
    });
    expect(callAfter.status).toBe(200);
    expect((callAfter.json["result"] as { ok: boolean; content: string }).ok).toBe(true);
    expect((callAfter.json["result"] as { content: string }).content).toContain("after-restart");

    // Revoke "echo" -> subsequent call is denied!
    expect((await req("PATCH", `mcp/servers/${serverId}`, { approvedToolNames: [] })).status).toBe(200);
    const callRevoked = await req("POST", "mcp/tools/call", {
      serverId,
      toolName: "echo",
      arguments: { message: "should-deny" },
    });
    expect((callRevoked.json["result"] as { ok: boolean }).ok).toBe(false);
  });

  // P1-03: toolTimeoutMs supplied at REGISTRATION must persist. Both
  // INSERT paths (manual + installed import) historically omitted the
  // column, so a timeout chosen at registration silently reverted to the
  // 60s default after restart.
  it("persists toolTimeoutMs from registration and PATCH across restart; PATCH null restores default", { timeout: 60_000 }, async () => {
    const tmp = mkdtempSync(join(tmpdir(), "noesis-mcp-timeout-"));
    const dataDir = join(tmp, "data");
    const keyPath = join(tmp, "master.key");
    writeFileSync(keyPath, randomUUID() + randomUUID(), { mode: 0o600 });
    const password = "correct-horse-battery-staple";

    const startInstance = (): Promise<ServerHandles> => buildServer({ dataDir, masterKeyPath: keyPath, logLevel: "silent" });

    let handles = await startInstance();
    cleanups.push(async () => {
      try {
        await handles.worker.stopAndDrain();
        await handles.app.close();
        handles.db.close();
      } catch {
        // already closed
      }
      rmSync(tmp, { recursive: true, force: true });
    });

    let cookie = "";
    const req = async (method: "GET" | "POST" | "PATCH", path: string, payload?: unknown) => {
      const r = await handles.app.inject({
        method,
        url: `/api/v1/${path}`,
        payload: payload as Record<string, unknown> | undefined,
        headers: cookie ? { cookie } : {},
      });
      if (r.cookies.length > 0) {
        cookie = r.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
      }
      return { status: r.statusCode, json: r.body ? (r.json() as Record<string, unknown>) : {} };
    };

    const setupSecret = readFileSync(join(dataDir, "setup-secret"), "utf8").trim();
    expect((await req("POST", "bootstrap", { setupSecret, password })).status).toBe(201);

    writeFileSync(
      join(dataDir, "mcp-launch-profiles.json"),
      JSON.stringify([{ id: "test-fixture", command: process.execPath, args: [stdioFixture], cwd: null, env: {} }]),
    );

    // Manual registration WITH a non-default timeout
    const added = await req("POST", "mcp/servers", {
      name: "Timeout Fixture",
      transport: "stdio",
      profileId: "test-fixture",
      approvedToolNames: [],
      toolTimeoutMs: 180_000,
    });
    expect(added.status).toBe(201);
    const serverId = String((added.json["server"] as { id: string }).id);

    const timeoutOf = (): number | null => {
      const servers = (handles.db.prepare("SELECT tool_timeout_ms FROM mcpservers WHERE id = ?").get(serverId) as { tool_timeout_ms: number | null });
      return servers.tool_timeout_ms;
    };
    expect(timeoutOf()).toBe(180_000);

    // Restart: registration-time timeout must survive
    await handles.worker.stopAndDrain();
    await handles.app.close();
    handles.db.close();
    handles = await startInstance();
    cookie = "";
    expect((await req("POST", "login", { password })).status).toBe(200);
    expect(timeoutOf()).toBe(180_000);
    const listed = await req("GET", "mcp/servers");
    const hydrated = (listed.json["servers"] as Array<{ id: string; toolTimeoutMs: number | null }>).find((s) => s.id === serverId);
    expect(hydrated?.toolTimeoutMs).toBe(180_000);

    // PATCH to a different value, restart again, must survive
    expect((await req("PATCH", `mcp/servers/${serverId}`, { toolTimeoutMs: 120_000 })).status).toBe(200);
    await handles.worker.stopAndDrain();
    await handles.app.close();
    handles.db.close();
    handles = await startInstance();
    cookie = "";
    expect((await req("POST", "login", { password })).status).toBe(200);
    expect(timeoutOf()).toBe(120_000);

    // PATCH null -> back to the 60s default at call time; column is NULL
    expect((await req("PATCH", `mcp/servers/${serverId}`, { toolTimeoutMs: null })).status).toBe(200);
    expect(timeoutOf()).toBeNull();
  });
});
