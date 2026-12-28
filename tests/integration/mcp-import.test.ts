import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

import { buildServer } from "../../apps/server/src/main.js";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

type Handles = Awaited<ReturnType<typeof buildServer>>;

let handles: Handles;
let baseUrl = "";
let cookie = "";
let dir = "";

// Loopback MCP peer (Streamable HTTP fixture) used as an importable "http"
// entry so import exercises a REAL tool discovery against a live server.
let mcpPeerPort = 0;
let fixtureChild: import("node:child_process").ChildProcess | null = null;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "noesis-mcp-import-"));
  writeFileSync(join(dir, "key"), randomBytes(32).toString("hex"), { mode: 0o600 });
  handles = await buildServer({
    dataDir: join(dir, "data"),
    masterKeyPath: join(dir, "key"),
    port: 0,
    host: "127.0.0.1",
    logLevel: "silent",
  });
  const url = await handles.app.listen({ port: 0, host: "127.0.0.1" });
  baseUrl = url.replace(/\/$/, "");
  const res = await api("/api/v1/bootstrap", {
    method: "POST",
    body: JSON.stringify({ setupSecret: readSetupSecret(), password: "synthetic-owner-password" }),
  });
  expect(res.status).toBe(201);
  cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  await handles.worker.stopAndDrain();

  const { spawn } = await import("node:child_process");
  const fixturePath = join(__dirname, "fixtures", "mcp-http-server.mjs");
  const child = spawn(process.execPath, [fixturePath], { stdio: ["ignore", "pipe", "ignore"] });
  const line: string = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("HTTP fixture did not start")), 10_000);
    child.stdout!.on("data", (chunk: Buffer) => {
      const m = chunk.toString().match(/\{.*"port".*\}/);
      if (m) { clearTimeout(timer); resolve(m[0]!); }
    });
  });
  mcpPeerPort = (JSON.parse(line) as { port: number }).port;
  fixtureChild = child;

  // Fake HOME with a claude-code style mcpServers map: one http entry
  // pointing at the loopback fixture and one stdio entry (a command that
  // exists but is NOT an MCP server — import must register it and surface
  // discovery failure without rolling back).
  const fakeHome = join(dir, "home");
  mkdirSync(fakeHome, { recursive: true });
  // homedir() resolves $HOME on linux; point it at the fake home BEFORE
  // anything calls discoverInstalledMcpServers.
  process.env.HOME = fakeHome;
  writeFileSync(
    join(fakeHome, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        "import-http": { type: "http", url: `http://127.0.0.1:${mcpPeerPort}/mcp` },
        "import-broken-stdio": { command: "/bin/false", args: [] },
        "env-probe": { command: "/bin/true", args: [], env: { IMPORT_PROBE_KEY: "from-source" } },
        "timeout-probe": { command: "/bin/true", args: [] },
      },
    }),
  );
});

function readSetupSecret(): string {
  const { readFileSync } = require("node:fs") as typeof import("node:fs");
  return readFileSync(join(dir, "data", "setup-secret"), "utf8").trim();
}

afterAll(async () => {
  await handles.app.close();
  handles.db.close();
  fixtureChild?.kill();
  rmSync(dir, { recursive: true, force: true });
});

function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

async function json(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

describe("MCP installed-server import", () => {
  test("scan lists configured servers without registering anything", async () => {
    const res = await api("/api/v1/mcp/discover-installed");
    expect(res.status).toBe(200);
    const body = await json(res);
    const discovered = body["discovered"] as Array<Record<string, unknown>>;
    const names = discovered.map((d) => String(d["name"]));
    expect(names).toContain("import-http");
    expect(names).toContain("import-broken-stdio");
    // Nothing registered by scanning alone.
    const servers = (await json(await api("/api/v1/mcp/servers")))["servers"] as Array<Record<string, unknown>>;
    expect(servers).toHaveLength(0);
  });

  test("import registers an http entry and discovers its tools live", async () => {
    const res = await api("/api/v1/mcp/import-installed", {
      method: "POST",
      body: JSON.stringify({ names: ["import-http"] }),
    });
    expect(res.status).toBe(200);
    const body = await json(res);
    const results = body["results"] as Array<{ name: string; ok: boolean; tools?: number; error?: string }>;
    expect(results).toHaveLength(1);
    expect(results[0]!.ok).toBe(true);
    expect(results[0]!.error).toBeUndefined();
    expect(results[0]!.tools!).toBeGreaterThan(0);
    // The server row exists with zero approved tools (deny by default).
    const servers = (await json(await api("/api/v1/mcp/servers")))["servers"] as Array<Record<string, unknown>>;
    const row = servers.find((s) => s["name"] === "import-http");
    expect(row).toBeDefined();
    expect(row!["approvedCount"]).toBe(0);
    // Tool names are namespaced per server in discovery, count from the row.
    expect((row!["discoveredTools"] as unknown[]).length).toBe(results[0]!.tools);
  });

  test("import reports discovery failure without rolling back registration", async () => {
    const res = await api("/api/v1/mcp/import-installed", {
      method: "POST",
      body: JSON.stringify({ names: ["import-broken-stdio"] }),
    });
    expect(res.status).toBe(200);
    const body = await json(res);
    const results = body["results"] as Array<{ name: string; ok: boolean; tools?: number; error?: string }>;
    expect(results[0]!.ok).toBe(true);
    expect(results[0]!.tools).toBe(0);
    // Registered despite discovery failure.
    const servers = (await json(await api("/api/v1/mcp/servers")))["servers"] as Array<Record<string, unknown>>;
    expect(servers.some((s) => s["name"] === "import-broken-stdio")).toBe(true);
    // Its launch profile was persisted for operator visibility.
    const { readFileSync, existsSync } = require("node:fs") as typeof import("node:fs");
    const profilePath = join(dir, "data", "mcp-launch-profiles.json");
    expect(existsSync(profilePath)).toBe(true);
    const profiles = JSON.parse(readFileSync(profilePath, "utf8")) as Array<{ id: string; command: string }>;
    expect(profiles.some((p) => p.id.includes("import-broken-stdio") && p.command === "/bin/false")).toBe(true);
  });

  test("duplicate names are rejected without touching existing rows", async () => {
    const res = await api("/api/v1/mcp/import-installed", {
      method: "POST",
      body: JSON.stringify({ names: ["import-http"] }),
    });
    expect(res.status).toBe(200);
    const body = await json(res);
    const results = body["results"] as Array<{ name: string; ok: boolean; error?: string }>;
    expect(results[0]!.ok).toBe(false);
    expect(results[0]!.error).toContain("Already registered");
    const servers = (await json(await api("/api/v1/mcp/servers")))["servers"] as Array<Record<string, unknown>>;
    expect(servers.filter((s) => s["name"] === "import-http")).toHaveLength(1);
  });

  test("import with toolTimeoutMs persists the timeout on the registered row", async () => {
    // timeout-probe is a dedicated /bin/true stdio entry no other test
    // imports, keeping the unknown-names test's env-probe expectation intact.
    const res2 = await api("/api/v1/mcp/import-installed", {
      method: "POST",
      body: JSON.stringify({ names: ["timeout-probe"], toolTimeoutMs: 300_000 }),
    });
    expect(res2.status).toBe(200);
    const body = await json(res2);
    const results = body["results"] as Array<{ name: string; ok: boolean; serverId?: string; error?: string }>;
    expect(results[0]!.ok).toBe(true);
    const serverId = results[0]!.serverId!;
    const row = handles.db.prepare("SELECT tool_timeout_ms FROM mcpservers WHERE id = ?").get(serverId) as { tool_timeout_ms: number | null };
    expect(row.tool_timeout_ms).toBe(300_000);
  });

  test("unknown names fail individually and do not abort the batch", async () => {
    const res = await api("/api/v1/mcp/import-installed", {
      method: "POST",
      body: JSON.stringify({ names: ["no-such-server", "env-probe"] }),
    });
    expect(res.status).toBe(200);
    const body = await json(res);
    const results = body["results"] as Array<{ name: string; ok: boolean; error?: string }>;
    expect(results).toHaveLength(2);
    expect(results[0]!.ok).toBe(false);
    expect(results[0]!.error).toContain("Not found");
    expect(results[1]!.ok).toBe(true);
  });
});
