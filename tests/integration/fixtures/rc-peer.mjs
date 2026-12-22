#!/usr/bin/env node
// Minimal MCP Streamable HTTP server fixture for integration tests.
// Implements an `echo` tool and paginated discovery over Streamable HTTP.
import { createServer } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const server = new Server(
  { name: "noesis-test-mcp-http", version: "1.0.0" },
  { capabilities: { tools: { listChanged: false } } },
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
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  console.log("RC_CALL"); const name = request.params.name;
  if (name === "echo") {
    const message = String(request.params.arguments?.message ?? "");
    return { content: [{ type: "text", text: `echo:${message}` }] };
  }
  return { content: [{ type: "text", text: `Unknown tool ${name}` }], isError: true };
});

const httpServer = createServer(async (req, res) => {
  try {
    // Stateless mode: a fresh Server+transport pair per request.
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const server = new Server(
      { name: "noesis-test-mcp-http", version: "1.0.0" },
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
      ],
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      console.log("RC_CALL"); const name = request.params.name;
      if (name === "echo") {
        const message = String(request.params.arguments?.message ?? "");
        return { content: [{ type: "text", text: `echo:${message}` }] };
      }
      return { content: [{ type: "text", text: `Unknown tool ${name}` }], isError: true };
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(500).end(JSON.stringify({ error: String(err) }));
    }
  }
});

const port = Number(process.argv[2] ?? 0);
await new Promise((resolve) => httpServer.listen(port, "127.0.0.1", resolve));
console.log(JSON.stringify({ port: httpServer.address().port }));
process.on("SIGTERM", () => httpServer.close());
