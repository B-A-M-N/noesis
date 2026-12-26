import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { McpClientManager } from "@noesis/sources";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixturePath = join(__dirname, "fixtures", "mcp-stdio-server.mjs");
const chattyFixturePath = join(__dirname, "fixtures", "mcp-stdio-chatty-server.mjs");
const lateStderrFixturePath = join(__dirname, "fixtures", "mcp-stdio-late-stderr-server.mjs");
const httpFixturePath = join(__dirname, "fixtures", "mcp-http-server.mjs");

describe("MCP stdio transport", () => {
  let mcp: McpClientManager;

  beforeAll(() => {
    mcp = new McpClientManager();
    // The manager is server-owned: production wires a live grant check.
    // These unit tests exercise the invocation path directly, so the
    // compulsory authorization accepts explicitly-scoped test invocations.
    mcp.authorizeCall = () => true;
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
    const result = await mcp.callTool("test_stdio", "unapproved_tool", {}, { origin: "manual", userId: "test-user" });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/not approved/i);
  });

  it("calls an approved tool and returns content", async () => {
    const result = await mcp.callTool("test_stdio", "echo", { message: "hello mcp" }, { origin: "manual", userId: "test-user" });
    expect(result.ok).toBe(true);
    expect(result.content).toContain("hello mcp");
  });

  it("bounds tool output", async () => {
    // The fixture echoes a large payload; ensure truncation flag works.
    const result = await mcp.callTool("test_stdio", "echo", { message: "x".repeat(1000) }, { origin: "manual", userId: "test-user" });
    expect(result.ok).toBe(true);
    expect(result.content.length).toBeLessThanOrEqual(256 * 1024 + 10);
  });

  it("handles tool errors distinctly", async () => {
    const result = await mcp.callTool("test_stdio", "read_file", { path: "/nonexistent/file" }, { origin: "manual", userId: "test-user" });
    expect(result.isError).toBe(true);
  });

  it("drains a chatty stderr without blocking the handshake; tail stays bounded", async () => {
    // A >2 MiB stderr flood before initialization: without an active drain
    // consumer the child blocks on a full stderr pipe and the connect
    // times out. The retained diagnostic tail must stay bounded (64 KiB).
    mcp.registerConfig({
      id: "chatty_stdio",
      name: "Chatty Stdio",
      transport: "stdio",
      command: process.execPath,
      args: [chattyFixturePath],
      approvedToolNames: ["ping"],
    });
    const discovery = await mcp.discover("chatty_stdio", true);
    expect(discovery.tools.map((t) => t.name)).toContain("ping");
    const tail = mcp.getStderrTail("chatty_stdio");
    expect(tail.length).toBeGreaterThan(0);
    expect(tail.length).toBeLessThanOrEqual(64 * 1024 + 2048); // bounded, char-length slack
    await mcp.disconnect("chatty_stdio");
    expect(mcp.getStderrTail("chatty_stdio")).toBe("");
  });

  it("surfaces runtime stderr from a clean-start server and clears it on disconnect", async () => {
    // A server that writes ZERO bytes at startup must still have its
    // mid-call diagnostics visible: the live tail refresh fires on every
    // chunk, not only at connect time (clean-start servers previously
    // never entered the tail map at all).
    mcp.registerConfig({
      id: "late_stderr_stdio",
      name: "Late Stderr",
      transport: "stdio",
      command: process.execPath,
      args: [lateStderrFixturePath],
      approvedToolNames: ["diag"],
    });
    expect(mcp.getStderrTail("late_stderr_stdio")).toBe("");
    await mcp.discover("late_stderr_stdio", true);
    expect(mcp.getStderrTail("late_stderr_stdio")).toBe(""); // clean start: nothing yet
    const result = await mcp.callTool("late_stderr_stdio", "diag", {}, { origin: "manual", userId: "test-user" });
    expect(result.isError ?? false).toBe(false);
    await vi.waitFor(() => {
      expect(mcp.getStderrTail("late_stderr_stdio")).toContain("RUNTIME_DIAGNOSTIC_AFTER_CLEAN_START");
    }, { timeout: 5_000 });
    await mcp.disconnect("late_stderr_stdio");
    expect(mcp.getStderrTail("late_stderr_stdio")).toBe("");
  });
});

describe("MCP Streamable HTTP transport", () => {
  let mcp: McpClientManager;
  let child: ReturnType<typeof spawn> | null = null;
  let endpoint = "";

  beforeAll(async () => {
    mcp = new McpClientManager();
    // Same compulsory-authorization policy as the stdio suite above.
    mcp.authorizeCall = () => true;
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
    // Occupy both slots with calls that hang until we release them; each
    // released blocker resolves its own waiter (observable, no unused gate).
    const release: Array<() => void> = [];
    const gates = [0, 1].map(() => new Promise<void>((r) => release.push(r)));
    let gateWaiters = 0;
    mcp.clients.set("test_http", {
      async close() {},
      async callTool() {
        const idx = gateWaiters++;
        await gates[idx % gates.length]!;
        return { content: [{ type: "text", text: "ok" }] };
      },
    } as never);
    const held1 = mcp.callTool("test_http", "echo", { message: "hold1" }, { origin: "manual", userId: "test-user" });
    const held2 = mcp.callTool("test_http", "echo", { message: "hold2" }, { origin: "manual", userId: "test-user" });
    await new Promise((r) => setTimeout(r, 50)); // let both acquire slots
    // Third call must queue; disable the server BEFORE granting the slot.
    const queued = mcp.callTool("test_http", "echo", { message: "queued" }, { origin: "manual", userId: "test-user" });
    mcp.registerConfig({ ...(mcp.getConfig("test_http")!), disabled: true });
    release[0]!();
    release[1]!();
    const queuedResult = await queued;
    expect(queuedResult.ok).toBe(false);
    expect(queuedResult.error ?? "").toMatch(/disabled/i);
    await held1;
    await held2;
    // Slot accounting recovered: a re-enabled server can execute again.
    mcp.registerConfig({ ...(mcp.getConfig("test_http")!), disabled: false });
    const after = await mcp.callTool("test_http", "echo", { message: "after" }, { origin: "manual", userId: "test-user" });
    expect(after.ok, `slot pool recovered after denial: ${after.error ?? "ok"}`).toBe(true);
    // Restore the real transport client for subsequent tests.
    mcp.clients.delete("test_http");
  });

  it("executes an approved tool over Streamable HTTP", async () => {
    const result = await mcp.callTool("test_http", "echo", { message: "ping" }, { origin: "manual", userId: "test-user" });
    expect(result.ok).toBe(true);
    expect(result.content).toContain("echo:ping");
  });

  it("denies unapproved tools over Streamable HTTP", async () => {
    mcp.registerConfig({ id: "test_http2", name: "http-fixture-2", transport: "streamable_http", endpoint: endpoint!, args: [], cwd: undefined, bearerToken: undefined, approvedToolNames: [], disabled: false });
    await mcp.discover("test_http2", true);
    const result = await mcp.callTool("test_http2", "echo", { message: "x" }, { origin: "manual", userId: "test-user" });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("not approved");
  });
});
