#!/usr/bin/env node
// Minimal MCP stdio server fixture for integration tests.
// Implements echo, read_file, and an unapproved tool.
// Optional second argv: a path to append every tools/call as one JSON line
// (name + arguments) so tests can count ACTUAL invocations at the peer.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { readFileSync, appendFileSync } from "node:fs";

const auditPath = process.argv[2] ?? null;

const server = new Server(
  { name: "noesis-test-mcp", version: "1.0.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "echo",
      description: "Echo a message back",
      inputSchema: {
        type: "object",
        properties: { message: { type: "string" } },
        required: ["message"],
      },
    },
    {
      name: "read_file",
      description: "Read a file from the filesystem",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
    {
      name: "unapproved_tool",
      description: "A tool that should be denied by default",
      inputSchema: { type: "object", properties: {} },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  if (auditPath) {
    try { appendFileSync(auditPath, JSON.stringify([name, args]) + "\n"); } catch { /* audit is best-effort */ }
  }
  if (name === "echo") {
    const message = (args && args.message) ? args.message : "";
    return { content: [{ type: "text", text: message }] };
  }
  if (name === "read_file") {
    const path = (args && args.path) ? args.path : "";
    try {
      const content = readFileSync(path, "utf8");
      return { content: [{ type: "text", text: content }] };
    } catch (err) {
      return {
        content: [{ type: "text", text: `Error reading file: ${String(err)}` }],
        isError: true,
      };
    }
  }
  if (name === "unapproved_tool") {
    return { content: [{ type: "text", text: "This should not be reachable." }] };
  }
  throw new Error(`Unknown tool: ${name}`);
});

const transport = new StdioServerTransport();
await server.connect(transport);
