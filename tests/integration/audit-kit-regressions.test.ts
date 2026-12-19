import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { buildServer, type ServerHandles } from "../../apps/server/src/main.js";
import { validateToolSchema } from "../../apps/server/src/runs/tools.js";

describe("ef7c265 audit-kit regressions: MCP protocol, Chat detail plan, Review/Investigate/Write evidence & ceilings", () => {
  let tmpDir: string;
  let handles: ServerHandles;
  let peer: Server;
  let base = "";
  let cookie = "";
  let mode = "chat";
  let schemaVersion = 1;
  const requests: Array<Record<string, unknown>> = [];
  const reads: unknown[] = [];

  const marker = "READ_RECEIPT_7219";
  const tail = "LATE_CALLER_9821";
  const frame = {
    question: "q",
    intendedDecision: null,
    scope: [],
    explicitConstraints: [],
    userStatements: [],
    workingAssumptions: [],
    hypotheticals: [],
    requestedOutput: null,
    focusedQuestion: null,
  };
  const evidence = {
    evidence: [
      {
        sourceLocator: "receipt.ts",
        excerpt: marker,
        claim: "receipt seen",
        claimType: "observation",
        supportsOrConflicts: "supports",
      },
    ],
    inaccessibleSources: [],
    coverageLimits: [],
  };
  const critique = {
    independentFindings: ["F"],
    strongestObjection: "unclear",
    disagreementsResolved: [],
    disagreementsUnresolved: [],
    sameModelReview: true,
  };
  const comparison = { alternatives: [], recommendation: "check", rationale: "why" };
  const synthesis = {
    answer: "ANSWER_821",
    strongestSupport: "record",
    consequentialUncertainties: [],
    conditions: [],
    coverageSummary: "partial",
    reviewStatus: "omitted",
    observedFacts: [],
    hypotheses: [],
    userSelections: [],
    recommendations: [],
  };

  async function api(path: string, payload?: unknown, method = payload !== undefined ? "POST" : "GET") {
    const res = await handles.app.inject({
      method: method as "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
      url: `/api/v1/${path}`,
      headers: cookie ? { cookie } : {},
      payload: payload as Record<string, unknown> | undefined,
    });
    if (res.cookies.length > 0) cookie = res.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    if (res.statusCode >= 400) throw new Error(`${path} -> ${res.statusCode}: ${res.body}`);
    return res.json();
  }

  async function waitRun(runId: string) {
    for (let i = 0; i < 160; i++) {
      const row = handles.db.prepare("SELECT state FROM runs WHERE id = ?").get(runId) as { state: string };
      if (["completed", "partial", "failed", "cancelled"].includes(row.state)) {
        const events = (handles.db.prepare("SELECT type FROM events WHERE run_id = ?").all(runId) as Array<{ type: string }>).map(
          (e) => e.type,
        );
        return { state: row.state, events, wire: requests.slice() };
      }
      await new Promise((r) => setTimeout(r, 35));
    }
    throw new Error(`timeout waiting for ${runId}`);
  }

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "noesis-audit-reg-"));
    const keyPath = join(tmpDir, "key");
    const dataDir = join(tmpDir, "data");
    writeFileSync(keyPath, randomUUID(), { mode: 0o600 });

    peer = createServer(async (req, res) => {
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      let raw = "";
      for await (const c of req) raw += c;
      const b = JSON.parse(raw || "{}") as Record<string, unknown>;
      if (req.url === "/mcp") {
        if (b["id"] == null) {
          res.writeHead(202).end();
          return;
        }
        const tool = {
          name: "read",
          description: "Read fixture file",
          inputSchema: {
            type: "object",
            properties: {
              path: { type: "string" },
              limit: { type: "integer", maximum: schemaVersion === 1 ? 8 : 4 },
            },
            required: ["path"],
            additionalProperties: false,
          },
        };
        let result: Record<string, unknown> = {};
        if (b["method"] === "initialize") {
          const params = b["params"] as { protocolVersion: string };
          result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1.0" } };
        } else if (b["method"] === "tools/list") {
          const params = b["params"] as { cursor?: string } | undefined;
          result = params?.cursor === "p2" ? { tools: [{ ...tool, name: "grep" }] } : { tools: [tool], nextCursor: "p2" };
        } else if (b["method"] === "tools/call") {
          reads.push(b["params"]);
          result = {
            content: [{ type: "text", text: "fixture excerpt" }],
            structuredContent: { truncated: true, returnedLines: 1, receipt: "STRUCTURED_711" },
          };
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: b["id"], result }));
        return;
      }

      const idx = requests.length;
      requests.push(b);
      const rows: Record<string, unknown[]> = {
        review: [frame, evidence, critique],
        investigate: [frame, { checks: [] }, evidence, comparison, synthesis],
        write: [frame, evidence, comparison, synthesis, { edits: [] }],
        retry: [{}, frame, evidence, critique],
        unsupported: [frame, { ...evidence, evidence: [{ ...evidence.evidence[0], excerpt: "MISSING_999" }] }, critique],
      };
      const content = mode === "chat" ? "hello" : JSON.stringify(rows[mode]?.[idx] ?? synthesis);
      const ev = (delta: Record<string, unknown>, finish_reason: string | null) =>
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(ev({ content }, null) + ev({}, "stop") + "data: [DONE]\n\n");
    });
    await new Promise<void>((r) => peer.listen(0, "127.0.0.1", () => r()));
    const addr = peer.address();
    base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    handles = await buildServer({ masterKeyPath: keyPath, dataDir, host: "127.0.0.1", port: 0, logLevel: "silent" });
    await api("bootstrap", { setupSecret: readFileSync(join(dataDir, "setup-secret"), "utf8").trim(), password: randomUUID() });
  });

  afterAll(async () => {
    await handles.worker.stopAndDrain();
    await handles.mcp.disconnectAll();
    await handles.app.close();
    handles.db.close();
    peer.close();
    peer.closeAllConnections();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("paginates MCP discovery, preserves structuredContent + peer truncation, enforces schema types/bounds, and revokes approval on schema change", async () => {
    const { server } = await api("mcp/servers", {
      name: "Fixture",
      transport: "streamable_http",
      endpoint: `${base}/mcp`,
      approvedToolNames: [],
    });
    const first = (await api(`mcp/servers/${server.id}/discover`, {})).discovery;
    expect(first.tools.map((t: { name: string }) => t.name)).toEqual(["read", "grep"]);

    await api(`mcp/servers/${server.id}`, { approvedToolNames: ["read"] }, "PATCH");
    const { result } = await api("mcp/tools/call", { serverId: server.id, toolName: "read", arguments: { path: "receipt.ts" } });
    expect(result.ok).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.peerTruncated).toBe(true);
    expect(result.structuredContent?.receipt).toBe("STRUCTURED_711");

    const readSchema = first.tools.find((t: { name: string }) => t.name === "read").inputSchema;
    expect(validateToolSchema(readSchema, { path: 7, limit: 100 }).ok).toBe(false);
    expect(validateToolSchema(readSchema, { path: "a.ts", limit: 100 }).ok).toBe(false);
    expect(validateToolSchema(readSchema, { path: "a.ts", limit: 4, extra: true }).ok).toBe(false);
    expect(validateToolSchema(readSchema, { path: "a.ts", limit: 4 }).ok).toBe(true);

    schemaVersion = 2;
    const second = (await api(`mcp/servers/${server.id}/discover`, {})).discovery;
    expect(second.toolSchemaHash).not.toBe(first.toolSchemaHash);
    expect(second.tools.some((t: { name: string; approved: boolean }) => t.name === "read" && t.approved)).toBe(false);
    schemaVersion = 1;
  });

  it("differentiates Chat Brief vs Comprehensive and fixes Review/Investigate/Write evidence, tail, retry, cap, partial, and edit array", async () => {
    const { connection } = await api("connections", {
      name: "Fake",
      kind: "chat_completions",
      baseUrl: `${base}/v1`,
      modelIds: ["fixture"],
      defaultModelId: "fixture",
    });
    const { chat } = await api("chats", { title: "Audit" });
    const { source } = await api("sources", {
      kind: "text",
      chatId: chat.id,
      title: "receipt.ts",
      path: "receipt.ts",
      text: `${marker}\n${"x".repeat(14_000)}\n${tail}`,
    });

    const runScope = async (kind: string, detail = "comprehensive", extra: Record<string, unknown> = {}) => {
      requests.length = 0;
      mode = kind;
      const workScope = ["retry", "unsupported"].includes(kind) ? "review" : kind;
      const cid = kind === "chat" ? (await api("chats", { title: "ChatCmp" })).chat.id : chat.id;
      const { runId } = await api(`chats/${cid}/turns`, {
        text: "Audit the receipt",
        workScope,
        detail,
        connectionId: connection.id,
        modelId: "fixture",
        sourceScopeIds: kind === "chat" ? [] : [source.id],
        idempotencyKey: randomUUID(),
        ...extra,
      });
      return waitRun(runId);
    };

    const brief = await runScope("chat", "brief");
    const comp = await runScope("chat", "comprehensive");
    expect(brief.wire.at(-1)?.["max_tokens"]).toBe(1024);
    expect(comp.wire.at(-1)?.["max_tokens"]).toBe(4096);
    expect(JSON.stringify(brief.wire.at(-1)?.["messages"])).not.toBe(JSON.stringify(comp.wire.at(-1)?.["messages"]));

    const rr = await runScope("review", "comprehensive", { maxOutputTokens: 512 });
    expect(rr.wire.every((w) => Number(w["max_tokens"]) <= 512)).toBe(true);
    expect(JSON.stringify(rr.wire.at(-1))).toContain(marker);
    expect(JSON.stringify(rr.wire)).toContain(tail);

    const inv = await runScope("investigate");
    expect(JSON.stringify(inv.wire.at(-1))).toContain(marker);

    const retried = await runScope("retry");
    expect(retried.wire.length).toBeGreaterThan(1);
    expect(JSON.stringify(retried.wire[0]?.["messages"])).not.toBe(JSON.stringify(retried.wire[1]?.["messages"]));

    const unsup = await runScope("unsupported");
    expect(unsup.state).toBe("partial");

    await runScope("write");
    const doc = handles.db
      .prepare("SELECT edit_records_json FROM document_versions ORDER BY created_at DESC LIMIT 1")
      .get() as { edit_records_json: string };
    expect(Array.isArray(JSON.parse(doc.edit_records_json))).toBe(true);
  });
});
