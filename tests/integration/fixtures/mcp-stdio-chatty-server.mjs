#!/usr/bin/env node
// MCP stdio fixture that floods stderr (>2 MiB) BEFORE responding to
// initialization. Guards the drain guarantee: an undrained stderr pipe
// applies backpressure to the child, and a child that blocks on a stderr
// write can never answer the protocol — connect times out.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

// 3 MiB of diagnostics in 64 KiB chunks — well over the pipe buffer.
const chunk = "x".repeat(64 * 1024) + "\n";
for (let i = 0; i < 48; i++) {
  process.stderr.write(chunk);
}

const server = new Server(
  { name: "noesis-chatty-mcp", version: "1.0.0" },
  { capabilities: { tools: {} } },
);
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: "ping", description: "responds pong", inputSchema: { type: "object", properties: {} } }],
}));

const transport = new StdioServerTransport();
await server.connect(transport);
