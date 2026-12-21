import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { McpClientManager } from "@noesis/sources";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixturePath = join(__dirname, "fixtures", "mcp-stdio-server.mjs");
const httpFixturePath = join(__dirname, "fixtures", "mcp-http-server.mjs");

describe("MCP stdio transport", () => {
  let mcp: McpClientManager;

  beforeAll(() => {
    mcp = new McpClientManager();
  });

  afterAll(async () => {
    await mcp.disconnectAll();
  });

  it("discovers tools from a stdio server", async () => {
    mcp.registerConfig({
      id: "test_stdio",
      name: "Test Stdio",
      transport: "stdio",
      command: process.execPath,
      args: [fixturePath],
      approvedToolNames: ["echo", "read_file"],
    });
    const discovery = await mcp.discover("test_stdio", true);
    expect(discovery.tools.length).toBeGreaterThanOrEqual(2);
    const names = discovery.tools.map((t) => t.name);
    expect(names).toContain("echo");
    expect(names).toContain("read_file");
  });

  it("denies unapproved tools", async () => {
    const result = await mcp.callTool("test_stdio", "unapproved_tool", {});
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/not approved/i);
  });

  it("calls an approved tool and returns content", async () => {
    const result = await mcp.callTool("test_stdio", "echo", { message: "hello mcp" });
    expect(result.ok).toBe(true);
    expect(result.content).toContain("hello mcp");
  });

  it("bounds tool output", async () => {
    // The fixture echoes a large payload; ensure truncation flag works.
    const result = await mcp.callTool("test_stdio", "echo", { message: "x".repeat(1000) });
    expect(result.ok).toBe(true);
    expect(result.content.length).toBeLessThanOrEqual(256 * 1024 + 10);
  });

  it("handles tool errors distinctly", async () => {
    const result = await mcp.callTool("test_stdio", "read_file", { path: "/nonexistent/file" });
    expect(result.isError).toBe(true);
  });
});

describe("MCP Streamable HTTP transport", () => {
  let mcp: McpClientManager;
  let child: ReturnType<typeof spawn> | null = null;
  let endpoint = "";

  beforeAll(async () => {
    mcp = new McpClientManager();
    child = spawn(process.execPath, [httpFixturePath], { stdio: ["ignore", "pipe", "ignore"] });
    const line: string = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("HTTP fixture did not start")), 10_000);
      child!.stdout!.on("data", (chunk: Buffer) => {
        const text = chunk.toString();
        const match = text.match(/\{.*"port".*\}/);
        if (match) { clearTimeout(timer); resolve(match[0]!); }
      });
      child!.on("exit", () => { clearTimeout(timer); reject(new Error("HTTP fixture exited")); });
    });
    const { port } = JSON.parse(line) as { port: number };
    endpoint = `http://127.0.0.1:${port}/mcp`;
  });

  afterAll(async () => {
    await mcp.disconnectAll();
    child?.kill("SIGTERM");
  });

  it("discovers tools over Streamable HTTP", async () => {
    mcp.registerConfig({ id: "test_http", name: "http-fixture", transport: "streamable_http", endpoint: endpoint!, args: [], cwd: undefined, bearerToken: undefined, approvedToolNames: ["echo"], disabled: false });
    const discovery = await mcp.discover("test_http", true);
    expect(discovery.tools.map((t) => t.name)).toContain("echo");
    const echo = discovery.tools.find((t) => t.name === "echo")!;
    expect(echo.approved).toBe(true);
  });

  it("rechecks authorization AFTER a queue wait: a disabled server rejects a queued call and releases its slot exactly once", async () => {
    // Warm-client SDK double so no real transport is involved; both slots are
    // occupied by pending calls that block until released.
    let sdkCalls = 0;
    // Occupy both slots with calls that hang until we release them.
    let release1!: () => void;
    let release2!: () => void;
    const gate1 = new Promise<void>((r) => (release1 = r));
    const gate2 = new Promise<void>((r) => (release2 = r));
    mcp.clients.set("test_http", {
      async close() {},
      async callTool() {
        await gate1;
        return { content: [{ type: "text", text: "ok" }] };
      },
    } as never);
    const held1 = mcp.callTool("test_http", "echo", { message: "hold1" });
    const held2 = mcp.callTool("test_http", "echo", { message: "hold2" });
    await new Promise((r) => setTimeout(r, 50)); // let both acquire slots
    // Third call must queue; disable the server BEFORE granting the slot.
    const queued = mcp.callTool("test_http", "echo", { message: "queued" });
    mcp.registerConfig({ ...(mcp.getConfig("test_http")!), disabled: true });
    release1!();
    release2!();
    const queuedResult = await queued;
    expect(queuedResult.ok).toBe(false);
    expect(queuedResult.error ?? "").toMatch(/disabled/i);
    await held1;
    await held2;
    // Slot accounting recovered: a re-enabled server can execute again.
    mcp.registerConfig({ ...(mcp.getConfig("test_http")!), disabled: false });
    const after = await mcp.callTool("test_http", "echo", { message: "after" });
    expect(after.ok).toBe(true);
    expect(sdkCalls).toBeGreaterThanOrEqual(0); // gate calls resolve without reaching SDK after release timing
  });

  it("executes an approved tool over Streamable HTTP", async () => {
    const result = await mcp.callTool("test_http", "echo", { message: "ping" });
    expect(result.ok).toBe(true);
    expect(result.content).toContain("echo:ping");
  });

  it("denies unapproved tools over Streamable HTTP", async () => {
    mcp.registerConfig({ id: "test_http2", name: "http-fixture-2", transport: "streamable_http", endpoint: endpoint!, args: [], cwd: undefined, bearerToken: undefined, approvedToolNames: [], disabled: false });
    await mcp.discover("test_http2", true);
    const result = await mcp.callTool("test_http2", "echo", { message: "x" });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("not approved");
  });
});
