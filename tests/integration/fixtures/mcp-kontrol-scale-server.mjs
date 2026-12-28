#!/usr/bin/env node
// Kontrol-scale MCP Streamable HTTP fixture: 185 tools (12 marked
// read-only via annotations, the rest mutating) plus a slow tool for
// per-server timeout verification. Mirrors the large-catalog shape the
// real Kontrol server presents (discovery, annotations, long-poll waits).
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const TOOL_COUNT = 185;
const READ_ONLY_COUNT = 12;

const tools = Array.from({ length: TOOL_COUNT }, (_, i) => {
  const readOnly = i < READ_ONLY_COUNT;
  const name = readOnly ? `kontrol_get_${i}` : `kontrol_apply_${i}`;
  return {
    name,
    description: readOnly ? `Read-only Kontrol probe ${i}` : `Mutating Kontrol operation ${i}`,
    inputSchema: {
      type: "object",
      properties: { message: { type: "string" } },
      required: ["message"],
    },
    annotations: readOnly ? { readOnlyHint: true } : { readOnlyHint: false },
  };
});
const SLOW_TOOL = "kontrol_wait_long";
tools.push({
  name: SLOW_TOOL,
  description: "Long-poll workspace wait (default 60s timeout starves it)",
  inputSchema: { type: "object", properties: { seconds: { type: "number" } }, required: [] },
  annotations: { readOnlyHint: true },
});

const server = new Server(
  { name: "noesis-test-mcp-kontrol", version: "1.0.0" },
  { capabilities: { tools: { listChanged: false } } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const name = request.params.name;
  // Peer-effect counter (audit REL-08): append-only file so tests can prove
  // zero NEW tool invocations after an approval withdrawal.
  try { appendFileSync("/tmp/ks-peer-hits", `${name}\n`); } catch {}
  if (name === SLOW_TOOL) {
    const seconds = Math.min(Number(request.params.arguments?.seconds ?? 5), 15);
    await new Promise((r) => setTimeout(r, seconds * 1000));
    return { content: [{ type: "text", text: `waited:${seconds}` }] };
  }
  const message = String(request.params.arguments?.message ?? "");
  return { content: [{ type: "text", text: `kontrol:${name}:${message}` }] };
});

const httpServer = createServer(async (req, res) => {
  try {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const server = new Server(
      { name: "noesis-test-mcp-kontrol", version: "1.0.0" },
      { capabilities: { tools: { listChanged: false } } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const name = request.params.name;
      // Peer-effect counter on the SERVED handler (this is the per-connection
      // instance that actually answers; the module-scope registration above
      // is unused).
      try { appendFileSync("/tmp/ks-peer-hits", `${name}\n`); } catch {}
      if (name === SLOW_TOOL) {
        const seconds = Math.min(Number(request.params.arguments?.seconds ?? 5), 15);
        await new Promise((r) => setTimeout(r, seconds * 1000));
        return { content: [{ type: "text", text: `waited:${seconds}` }] };
      }
      const message = String(request.params.arguments?.message ?? "");
      return { content: [{ type: "text", text: `kontrol:${name}:${message}` }] };
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
    // Stateless mode: close out after this request's stream ends.
    res.on("close", () => {
      void transport.close().catch(() => {});
      void server.close().catch(() => {});
    });
  } catch (err) {
    console.error(String(err));
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});

const port = Number(process.env["KONTROL_FIXTURE_PORT"] ?? 0);
httpServer.listen(port, "127.0.0.1", () => {
  const addr = httpServer.address();
  console.log(JSON.stringify({ port: typeof addr === "object" && addr ? addr.port : port }));
});
