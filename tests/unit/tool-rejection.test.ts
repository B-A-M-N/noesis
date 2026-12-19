import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type Database from "better-sqlite3";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { openDatabase, runMigrations } from "../../apps/server/src/db/schema.js";
import { Repository } from "../../apps/server/src/db/repository.js";
import { executeExternalToolCall } from "../../apps/server/src/runs/tools.js";
import type { ResolvedToolEntry } from "../../apps/server/src/runs/tools.js";

/**
 * Family test for executeExternalToolCall's pre-I/O rejection paths (§3 sibling
 * rule: one bad-args defect class, every entry point). Zero MCP I/O and zero
 * tool-read budget is charged on every rejected case — asserted against the
 * peer call counter and the consumed_json ledger.
 */
describe("executeExternalToolCall rejects without MCP I/O or budget charge", () => {
  let tmpDir: string;
  let db: Database.Database;
  let repo: Repository;
  let runId: string;
  let peerCalls = 0;
  let peer: Server;
  let base = "";

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "noesis-toolrej-"));
    const handle = openDatabase(":memory:");
    db = handle.db;
    runMigrations(db);
    repo = new Repository(db);

    const chat = repo.conversations.createChat("tool-reject", null);
    const branches = repo.conversations.listBranches(chat.id);
    const run = repo.runs.createRun({
      chatId: chat.id,
      branchId: branches[0]!.id,
      parentMessageId: null,
      workScope: "chat",
      connectionId: null,
      modelId: null,
      budget: { maxModelCalls: 4, maxToolReads: 4, maxWallClockMs: 60_000 },
      frozenInput: { text: "x" },
    });
    runId = run.id;

    peer = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        peerCalls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "SHOULD_NOT_REACH" }] } }));
      });
    });
    await new Promise<void>((r) => peer.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(peer.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    peer.close();
    peer.closeAllConnections?.();
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const consumedToolReads = (): number => {
    const row = db.prepare("SELECT consumed_json FROM runs WHERE id = ?").get(runId) as { consumed_json: string };
    return (JSON.parse(row.consumed_json) as { toolReads: number }).toolReads;
  };

  const exec = (rawName: string, rawArgs: string, aliasMap: Map<string, ResolvedToolEntry>) =>
    executeExternalToolCall({
      db,
      mcp: { listConfigs: () => [], approvedTools: () => [], callTool: async () => { throw new Error("no I/O expected"); } } as never,
      rootRunId: runId,
      callId: `call_${randomUUID().slice(0, 8)}`,
      rawName,
      rawArgs,
      aliasMap,
      signal: new AbortController().signal,
    });

  it("unknown tool: error result, ok:false event, zero peer I/O, zero budget", async () => {
    const before = consumedToolReads();
    const res = await exec("no_such_tool", "{}", new Map());
    expect(res.ok).toBe(false);
    expect(res.isError).toBe(true);
    expect(res.content).toContain("not authorized");
    expect(peerCalls).toBe(0);
    expect(consumedToolReads()).toBe(before);
    const events = db.prepare("SELECT payload_json FROM events WHERE run_id = ? AND type = 'tool.finished'").all(runId) as Array<{ payload_json: string }>;
    const last = JSON.parse(events[events.length - 1]!.payload_json) as { ok: boolean };
    expect(last.ok).toBe(false);
  });

  it("malformed JSON args: error result before schema, zero peer I/O, zero budget", async () => {
    const schema = { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false };
    const aliasMap = new Map<string, ResolvedToolEntry>([
      ["read", { alias: "read", serverId: "srv", toolName: "read", inputSchema: schema } as ResolvedToolEntry],
    ]);
    const before = consumedToolReads();
    const res = await exec("read", "{not json", aliasMap);
    expect(res.ok).toBe(false);
    expect(res.malformedArgs).toBe(true);
    expect(peerCalls).toBe(0);
    expect(consumedToolReads()).toBe(before);
  });

  it("schema violation (extra property): rejected before reservation, zero peer I/O, zero budget", async () => {
    const schema = { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false };
    const aliasMap = new Map<string, ResolvedToolEntry>([
      ["read", { alias: "read", serverId: "srv", toolName: "read", inputSchema: schema } as ResolvedToolEntry],
    ]);
    const before = consumedToolReads();
    const res = await exec("read", JSON.stringify({ path: "a.ts", extra: true }), aliasMap);
    expect(res.ok).toBe(false);
    expect(res.content).toContain("Unexpected tool argument");
    expect(peerCalls).toBe(0);
    expect(consumedToolReads()).toBe(before);
  });

  it("unapproved tool on the resolved server: rejected, zero peer I/O", async () => {
    const schema = { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false };
    const aliasMap = new Map<string, ResolvedToolEntry>([
      ["read", { alias: "read", serverId: "srv", toolName: "read", inputSchema: schema } as ResolvedToolEntry],
    ]);
    // Manager reports the server config exists but approves NOTHING (revoked).
    const mcp = {
      listConfigs: () => [{ id: "srv", name: "srv", endpoint: base, approvedToolNames: [] }],
      approvedTools: () => [],
      callTool: async () => {
        throw new Error("no I/O expected");
      },
    } as never;
    const before = consumedToolReads();
    const res = await executeExternalToolCall({
      db,
      mcp,
      rootRunId: runId,
      callId: `call_${randomUUID().slice(0, 8)}`,
      rawName: "read",
      rawArgs: JSON.stringify({ path: "a.ts" }),
      aliasMap,
      signal: new AbortController().signal,
    });
    expect(res.ok).toBe(false);
    expect(peerCalls).toBe(0);
    expect(consumedToolReads()).toBe(before);
    void base;
  });
});
