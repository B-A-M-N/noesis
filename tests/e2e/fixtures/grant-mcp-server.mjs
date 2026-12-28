/**
 * Minimal streamable-HTTP MCP server for the grant-persistence browser
 * journey: one read-only tool, no auth. Prints {"port": N} on stdout.
 */
import http from "node:http";

const TOOL = {
  name: "grant_probe",
  description: "Read-only grant journey probe",
  inputSchema: { type: "object", properties: { message: { type: "string" } }, required: [] },
  annotations: { readOnlyHint: true },
};

// GRANT_MCP_TOOL_COUNT > 1 exposes additional same-server tools sharing the
// probe prefix (MCP-03 pin/edit variants need >1 and 0 approved states).
const EXTRA_TOOLS = Array.from({ length: Math.max(0, Number(process.env.GRANT_MCP_TOOL_COUNT ?? "1") - 1) }, (_, i) => ({
  name: `grant_probe_${i + 2}`,
  description: `Read-only grant journey probe ${i + 2}`,
  inputSchema: { type: "object", properties: { message: { type: "string" } }, required: [] },
  annotations: { readOnlyHint: true },
}));
const TOOLS = [TOOL, ...EXTRA_TOOLS];

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    res.writeHead(200, { "content-type": "application/json" });
    let id = null, method = null;
    try { const p = JSON.parse(body || "{}"); id = p.id; method = p.method; } catch { /* ignore */ }
    if (method === "initialize") {
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "grant-journey", version: "1.0.0" } } }));
      return;
    }
    if (method === "tools/list") {
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { tools: TOOLS } }));
      return;
    }
    if (method === "tools/call") {
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "grant-probe-ok" }] } }));
      return;
    }
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
  });
});

server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  console.log(JSON.stringify({ port: addr.port }));
});
