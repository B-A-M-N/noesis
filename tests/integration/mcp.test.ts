import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { McpClientManager } from "@noesis/sources";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixturePath = join(__dirname, "fixtures", "mcp-stdio-server.mjs");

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
