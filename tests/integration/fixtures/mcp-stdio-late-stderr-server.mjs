#!/usr/bin/env node
// MCP stdio fixture that writes NOTHING to stderr during startup, then
// emits a diagnostic line only when a tool is called. Guards the live-tail
// contract: getStderrTail must surface runtime stderr from a clean-start
// server, not just connect-time diagnostics.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server(
  { name: "noesis-late-stderr-mcp", version: "1.0.0" },
  { capabilities: { tools: {} } },
);
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: "diag", description: "writes one stderr line then pongs", inputSchema: { type: "object", properties: {} } }],
}));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name === "diag") {
    process.stderr.write("RUNTIME_DIAGNOSTIC_AFTER_CLEAN_START\n");
    return { content: [{ type: "text", text: "pong" }] };
  }
  return { content: [{ type: "text", text: "unknown tool" }], isError: true };
});

const transport = new StdioServerTransport();
await server.connect(transport);
