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
  const policyRemoteMarker = "POLICY_REMOTE_HEAD_5512";
  const policyPageTwo = "POLICY_PAGE_TWO_9931";
  const policyPageTwoB = "POLICY_PEER_B_TWO_6612";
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
        const evRows = (handles.db.prepare("SELECT payload_json FROM events WHERE run_id = ? AND type = 'terminal'").all(runId) as Array<{ payload_json: string }>);
        let answer = "";
        const runRow = handles.db.prepare("SELECT chat_id, branch_id, frozen_input_json FROM runs WHERE id = ?").get(runId) as { chat_id: string; branch_id: string } | undefined;
        if (runRow) {
          const last = handles.db.prepare("SELECT content FROM messages WHERE chat_id = ? AND branch_id = ? AND role = 'assistant' ORDER BY created_at DESC LIMIT 1").get(runRow.chat_id, runRow.branch_id) as { content?: string } | undefined;
          answer = last?.content ?? "";
        }
        void evRows;
        return { runId, state: row.state, events, wire: requests.slice(), answer };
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
      if (req.url === "/mcp" || req.url === "/mcp/b") {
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
              offset: { type: "integer", minimum: 0 },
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
          const args = ((b["params"] as { arguments?: { path?: string; offset?: number } })?.arguments ?? {}) as { path?: string; offset?: number };
          const chainScen = (globalThis as { __chainScenario?: string | undefined }).__chainScenario;
          if (chainScen === "three") {
            // Three contiguous terminal pages of one resource.
            const off = args.offset ?? 1;
            const texts = [policyRemoteMarker, policyPageTwoB, "CHAIN_PAGE_THREE_911"];
            result = {
              content: [{ type: "text", text: texts[off - 1] ?? "" }],
              structuredContent: {
                truncated: off < 3,
                returnedLines: 1,
                nextOffset: off < 3 ? off + 1 : null,
                receipt: "STRUCTURED_711",
              },
            };
          } else if (chainScen === "byte" || chainScen === "byteValid") {
            // Two single-byte responses from source "XY" declaring
            // offsetUnit: "bytes" — no line break exists in the source.
            const off = args.offset ?? 1;
            result = {
              content: [{ type: "text", text: off === 1 ? "X" : "Y" }],
              structuredContent: { offsetUnit: "bytes", truncated: off === 1, returnedLines: 1, nextOffset: off === 1 ? 2 : null, receipt: "STRUCTURED_711" },
            };
          } else if (chainScen === "crlf") {
            // Lines WITH terminators (CRLF) — the real boundary is preserved.
            const off = args.offset ?? 1;
            result = {
              content: [{ type: "text", text: off === 1 ? policyRemoteMarker + "\r\n" : policyPageTwoB }],
              structuredContent: { offsetUnit: "lines", truncated: off === 1, returnedLines: 1, nextOffset: off === 1 ? 2 : null, receipt: "STRUCTURED_711" },
            };
          } else if (chainScen === "host") {
            // One read, locally clipped by the host window: whole-file coverage
            // is unverified even though the excerpt itself was returned.
            result = {
              content: [{ type: "text", text: policyRemoteMarker + "x".repeat(35_000) + "TAIL" }],
              structuredContent: { offsetUnit: "lines", truncated: false, returnedLines: 1, nextOffset: null, receipt: "STRUCTURED_711" },
            };
          } else if (chainScen === "extraNL" || chainScen === "skipLine") {
            const off = args.offset ?? 1;
            if (chainScen === "extraNL") {
              // Page 1 ends with its own terminator; page 2 is terminal.
              result = {
                content: [{ type: "text", text: off === 1 ? policyRemoteMarker + "\n" : policyPageTwoB }],
                structuredContent: { truncated: off === 1, returnedLines: 1, nextOffset: off === 1 ? 2 : null, receipt: "STRUCTURED_711" },
              };
            } else {
              // Numbered lines: page 1 advertises 3 and page 3 is read; line 2
              // is never covered.
              const texts = [policyRemoteMarker, "CHAIN_LINE_TWO_313", policyPageTwoB];
              result = {
                content: [{ type: "text", text: texts[off - 1] ?? "" }],
                structuredContent: { truncated: off < 3, returnedLines: 1, nextOffset: off < 3 ? (off === 1 ? 3 : null) : null, receipt: "STRUCTURED_711" },
              };
            }
          } else if (chainScen === "tools" || chainScen === "refs") {
            // Page 1 (offset 1) of read/dev is truncated; whatever the second
            // call is (grep or read with ref=prod), it serves a page that can
            // never close the first read's continuation in identity terms.
            const first = (args.offset ?? 1) === 1;
            result = {
              content: [{ type: "text", text: first ? policyRemoteMarker : policyPageTwoB }],
              structuredContent: { truncated: first, returnedLines: 1, nextOffset: first ? 2 : null, receipt: "STRUCTURED_711" },
            };
          } else if ((globalThis as { __pagedMcp?: boolean }).__pagedMcp === true && args.path === "remote.ts" && req.url === "/mcp/b") {
            // Peer B's two-page resource: page 1 = policyRemoteMarker, page 2 =
            // policyPageTwoB (unique to B), second page terminal.
            const page = (args.offset ?? 1) === 1;
            result = {
              content: [{ type: "text", text: page ? policyRemoteMarker : policyPageTwoB }],
              structuredContent: { truncated: page, returnedLines: 1, nextOffset: page ? 2 : null, receipt: "STRUCTURED_711" },
            };
          } else {
            result = {
              content: [{ type: "text", text: "fixture excerpt" }],
              structuredContent: { truncated: true, returnedLines: 1, receipt: "STRUCTURED_711" },
            };
          }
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
      let content: string;
      if (mode === "chat") content = "hello";
      else if (mode === "paged") {
        // Frame stage performs the two-page read chain; evidence quotes page two.
        const sys = (b["messages"] as Array<{ role: string; content: string }>)
          .filter((m) => m.role === "system")
          .map((m) => m.content)
          .join(" ");
        const toolMsgs = (b["messages"] as Array<{ role: string }>).filter((m) => m.role === "tool").length;
        if (/frame engineering/.test(sys) && toolMsgs < 2) {
          const ev = (delta: Record<string, unknown>, finish_reason: string | null) =>
            `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
          // P0 §2: resolve the alias from the ACTUAL offered definitions —
          // wire aliases no longer contain ":" (deterministic encoder).
          const offered = ((b["tools"] as Array<{ function?: { name?: string } }> | undefined) ?? []).map((t) => t.function?.name ?? "");
          const alias = offered.find((n) => n.includes("read")) ?? offered[0] ?? "read";
          const call = {
            index: 0,
            id: `call_paged_${toolMsgs + 1}`,
            type: "function",
            function: { name: alias, arguments: JSON.stringify({ path: "remote.ts", limit: 1, offset: toolMsgs + 1 }) },
          };
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(ev({ tool_calls: [call] }, null) + ev({}, "tool_calls") + "data: [DONE]\n\n");
          return;
        }
        const evPacket = {
          evidence: [{ sourceLocator: "remote.ts", excerpt: policyPageTwoB, claim: "peer B page two", claimType: "observation", supportsOrConflicts: "supports" }],
          inaccessibleSources: [],
          coverageLimits: [],
        };
        content = JSON.stringify(
          /frame engineering/.test(sys)
            ? { ...frame }
            : /choose discriminating/.test(sys)
              ? { checks: [] }
              : /extract evidence/.test(sys)
                ? evPacket
                : /compare viable/.test(sys)
                  ? comparison
                  : /review independently/.test(sys)
                    ? critique
                    : /synthesize a final/.test(sys)
                      ? synthesis
                      : { edits: [] },
        );
      } else if (mode === "pagedchain") {
        // §4.2/§4.3 chain-identity scenarios driven by __chainScenario:
        // - "three": three contiguous pages, all terminal after page 3.
        // - "tools": page 1 read truncated; frame then issues grep (same
        //   peer/path) for "page 2" — a different tool must not close the read.
        // - "refs": page 1 read dev truncated; second read carries ref=prod —
        //   different stable args must not close the dev read.
        const sys = (b["messages"] as Array<{ role: string; content: string }>)
          .filter((m) => m.role === "system")
          .map((m) => m.content)
          .join(" ");
        const toolMsgs = (b["messages"] as Array<{ role: string }>).filter((m) => m.role === "tool").length;
        const scen = (globalThis as { __chainScenario?: string }).__chainScenario ?? "three";
        const threePage = scen === "three" || scen === "skipLine";
        const oneCall = scen === "host";
        const maxCalls = oneCall ? 1 : threePage ? 3 : 2;
        if (/frame engineering/.test(sys) && toolMsgs < maxCalls) {
          const ev = (delta: Record<string, unknown>, finish_reason: string | null) =>
            `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
          // P0 §2: resolve from the ACTUAL offered definitions. The "tools"
          // scenario requests the second distinct tool (grep) on round 2.
          const offered = ((b["tools"] as Array<{ function?: { name?: string } }> | undefined) ?? []).map((t) => t.function?.name ?? "");
          const wantGrep = scen === "tools" && toolMsgs === 1;
          const alias = wantGrep
            ? (offered.find((n) => n.includes("grep")) ?? "read")
            : (offered.find((n) => n.includes("read")) ?? offered[0] ?? "read");
          const args: Record<string, unknown> = {
            path: "remote.ts",
            limit: 1,
            offset: scen === "skipLine" && toolMsgs === 1 ? 3 : toolMsgs + 1,
          };
          void args;
          if (scen === "refs" && toolMsgs === 1) args["ref"] = "prod";
          const call = {
            index: 0,
            id: `call_chain_${toolMsgs + 1}`,
            type: "function",
            function: { name: alias, arguments: JSON.stringify(args) },
          };
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(ev({ tool_calls: [call] }, null) + ev({}, "tool_calls") + "data: [DONE]\n\n");
          return;
        }
        const evPacket = {
          evidence:
            scen === "three"
              ? [{ sourceLocator: "remote.ts", excerpt: policyPageTwoB, claim: "page two", claimType: "observation", supportsOrConflicts: "supports" }]
              : scen === "extraNL"
                ? // A quote that could only exist if a blank line was manufactured
                  // across the page boundary (page 1 already ends in "\n").
                  [{ sourceLocator: "remote.ts", excerpt: policyRemoteMarker + "\n\n" + policyPageTwoB, claim: "blank-line quote", claimType: "observation", supportsOrConflicts: "supports" }]
                : scen === "byte"
                  ? // Could only exist if the two byte segments were joined with
                    // an invented line break; the source "XY" has none.
                    [{ sourceLocator: "remote.ts", excerpt: "X\nY", claim: "byte join", claimType: "observation", supportsOrConflicts: "supports" }]
                  : scen === "byteValid" || scen === "crlf"
                    ? scen === "byteValid"
                      ? [{ sourceLocator: "remote.ts", excerpt: "Y", claim: "second byte", claimType: "observation", supportsOrConflicts: "supports" }]
                      : [{ sourceLocator: "remote.ts", excerpt: policyRemoteMarker + "\r\n" + policyPageTwoB, claim: "crlf quote", claimType: "observation", supportsOrConflicts: "supports" }]
                    : scen === "host"
                      ? [{ sourceLocator: "remote.ts", excerpt: policyRemoteMarker, claim: "clipped host read", claimType: "observation", supportsOrConflicts: "supports" }]
                      : [],
          inaccessibleSources: [],
          coverageLimits: [],
        };
        content = JSON.stringify(
          /frame engineering/.test(sys)
            ? { ...frame }
            : /choose discriminating/.test(sys)
              ? { checks: [] }
              : /extract evidence/.test(sys)
                ? evPacket
                : /compare viable/.test(sys)
                  ? comparison
                  : /review independently/.test(sys)
                    ? critique
                    : /synthesize a final/.test(sys)
                      ? synthesis
                      : { edits: [] },
        );
      } else if (mode === "policy") {
        // Stage-aware: each stage gets its schema-valid envelope around the
        // shared evidence payload the test sets.
        const sys = (b["messages"] as Array<{ role: string; content: string }>)
          .filter((m) => m.role === "system")
          .map((m) => m.content)
          .join(" ");
        const packet = (globalThis as { __policyPacket?: unknown }).__policyPacket;
        const ev = typeof packet === "object" && packet !== null ? (packet as { evidence?: unknown[] }).evidence ?? [] : [];
        const evPacket = { evidence: ev, inaccessibleSources: [], coverageLimits: [] };
        content = JSON.stringify(
          /frame engineering/.test(sys)
            ? { ...frame }
            : /choose discriminating/.test(sys)
              ? { checks: [] }
              : /extract evidence/.test(sys)
                ? evPacket
                : /compare viable/.test(sys)
                  ? comparison
                  : /review independently/.test(sys)
                    ? critique
                    : /synthesize a final/.test(sys)
                      ? synthesis
                      : { edits: [] },
        );
      } else content = JSON.stringify(rows[mode]?.[idx] ?? synthesis);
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
    // Per-call authorization (§D): positive CURRENT grant for this server.
    await api("grants", { subjectKind: "mcp_server", subjectId: server.id, scope: "global", scopeId: server.id }, "POST");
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

  // §7: ported from the b891264 proof probe — server-side assertions over
  // events AND stored rows for locator identity, pagination quote identity,
  // and unsupported-document withholding. Prompt/fixture markers stay in the
  // test; production code never sees them.
  it("b891264 server policy: invented roots, chained page quotes, withheld unsupported docs", async () => {
    const { connection } = await api("connections", {
      name: "Fake2",
      kind: "chat_completions",
      baseUrl: `${base}/v1`,
      modelIds: ["fixture"],
      defaultModelId: "fixture",
    });
    const { chat } = await api("chats", { title: "Policy" });
    const seedSource = async (title: string, path: string, text: string) =>
      (await api("sources", { kind: "text", chatId: chat.id, title, path, text })).source.id;

    const runWith = async (workScope: string, evItems: unknown[], sourceIds: string[], text = "Policy check") => {
      requests.length = 0;
      mode = "policy";
      (globalThis as { __policyPacket?: unknown }).__policyPacket = { evidence: evItems };
      const { runId } = await api(`chats/${chat.id}/turns`, {
        text,
        workScope,
        detail: "comprehensive",
        connectionId: connection.id,
        modelId: "fixture",
        sourceScopeIds: sourceIds,
        idempotencyKey: randomUUID(),
      });
      const outcome = await waitRun(runId);
      return { ...outcome, runId };
    };
    const evidenceCount = (runId: string) =>
      (handles.db.prepare("SELECT count(*) AS n FROM events WHERE run_id = ? AND type = 'evidence.added'").get(runId) as { n: number }).n;
    const excerptCount = (sourceId: string) =>
      (handles.db.prepare("SELECT count(*) AS n FROM excerpts WHERE source_id = ?").get(sourceId) as { n: number }).n;

    // Case 1: exact valid locator → 1 event, 1 persisted excerpt.
    const validSrc = await seedSource("receipt.ts", "receipt.ts", marker); // short body: no host-window truncation in this case
    await api("sources", { kind: "text", chatId: chat.id, title: "other", path: "known/other.ts", text: "unrelated" });
    const valid = await runWith("review", evidence.evidence, [validSrc]);
    expect(valid.state).toBe("completed");
    expect(excerptCount(validSrc)).toBe(1);

    // Case 2: sibling-invented directory (known/receipt.ts when only receipt.ts
    // and known/other.ts exist) → 0 events, 0 excerpts.
    const extra = await runWith("review", [{ ...evidence.evidence[0]!, sourceLocator: "known/receipt.ts" }], [validSrc]);
    expect(extra.state).toBe("partial");
    expect(evidenceCount(extra.runId)).toBe(0);
    expect(excerptCount(validSrc)).toBe(1); // unchanged

    // Case 3: unrelated prefix → 0/0.
    const wrong = await runWith("review", [{ ...evidence.evidence[0]!, sourceLocator: "unrelated/receipt.ts" }], [validSrc]);
    expect(wrong.state).toBe("partial");
    expect(evidenceCount(wrong.runId)).toBe(0);

    // Case 4: run depends on sources, every proposal rejected, no accepted
    // evidence → NO document version persisted (withheld), partial chat kept.
    const before = (handles.db.prepare("SELECT count(*) AS n FROM document_versions").get() as { n: number }).n;
    const withheld = await runWith(
      "write",
      [{ ...evidence.evidence[0]!, excerpt: "NOT_IN_SOURCE_777" }],
      [validSrc],
      "Write only findings supported by this source. Do not publish unsupported work.",
    );
    expect(withheld.state).toBe("partial");
    const after = (handles.db.prepare("SELECT count(*) AS n FROM document_versions").get() as { n: number }).n;
    expect(after).toBe(before);

    // Case 5: ordinary writing with NO source scope still publishes.
    const ordinary = await runWith(
      "write",
      [],
      [],
      "Draft a general checklist without evidence.",
    );
    expect(ordinary.state).toBe("completed");
    const afterOrdinary = (handles.db.prepare("SELECT count(*) AS n FROM document_versions").get() as { n: number }).n;
    expect(afterOrdinary).toBe(after + 1);

    // Case 6: two-page authorized read chain; a quote present ONLY on page two
    // yields one evidence event and the chain (nextOffset=2 covered by the
    // offset-2 response) closes without a truncation limit → completed.
    await api("mcp/servers", {
      name: "Paged",
      transport: "streamable_http",
      endpoint: `${base}/mcp/b`,
      approvedToolNames: ["read"],
    });
    const servers = (await api("mcp/servers")) as { servers?: Array<{ id: string; name: string }> };
    // Discovery registers the tool list; without it the run's aliasMap is empty.
    const pagedId = servers.servers!.find((s) => s.name === "Paged")!.id;
    const pagedDisc = (await api(`mcp/servers/${pagedId}/discover`, {})).discovery;
    expect(pagedDisc.tools.map((t: { name: string }) => t.name)).toEqual(["read", "grep"]);
    // Per-call authorization (§D): positive CURRENT grant for the paged server.
    await api("grants", { subjectKind: "mcp_server", subjectId: pagedId, scope: "global", scopeId: pagedId }, "POST");
    // Alias "read" now exists on two servers; disable the earlier one so the
    // run's aliasMap resolves read → Paged.
    for (const s of servers.servers ?? []) {
      if (s.name === "Fixture") await api(`mcp/servers/${s.id}`, { disabled: true }, "PATCH");
    }
    (globalThis as { __pagedMcp?: boolean }).__pagedMcp = true;
    mode = "paged";
    requests.length = 0;
    const { runId: pagedRunId } = await api(`chats/${chat.id}/turns`, {
      text: "Read both lines of remote.ts using pagination and cite the second.",
      workScope: "investigate",
      detail: "comprehensive",
      connectionId: connection.id,
      modelId: "fixture",
      sourceScopeIds: [],
      idempotencyKey: randomUUID(),
    });
    const paged = await waitRun(pagedRunId);
    (globalThis as { __pagedMcp?: boolean }).__pagedMcp = false;
    mode = "chat";
    expect(paged.state).toBe("completed");
    expect(paged.events.filter((t) => t === "evidence.added").length).toBe(1);
    expect(reads.length).toBeGreaterThanOrEqual(2);

    // Fresh challenge: a quote that exists ONLY on peer A's page two (never
    // read by any authorized chain) must be rejected even though peer B shares
    // the path "remote.ts".
    const wrongPeer = await runWith(
      "review",
      [{ sourceLocator: "remote.ts", excerpt: policyPageTwo, claim: "peer A page two", claimType: "observation", supportsOrConflicts: "supports" }],
      [],
    );
    expect(wrongPeer.state).toBe("partial");
    expect(evidenceCount(wrongPeer.runId)).toBe(0);
  });

  it("5f38969 chain identity: three-page terminal control, tool/ref changes cannot close, warning names the file", async () => {
    const { connection } = await api("connections", {
      name: "Fake3",
      kind: "chat_completions",
      baseUrl: `${base}/v1`,
      modelIds: ["fixture"],
      defaultModelId: "fixture",
    });
    const { chat } = await api("chats", { title: "Chain" });

    const chainRun = async (scenario: string) => {
      (globalThis as { __chainScenario?: string }).__chainScenario = scenario;
      mode = "pagedchain";
      requests.length = 0;
      const { runId } = await api(`chats/${chat.id}/turns`, {
        text: "Read all lines of remote.ts using pagination and quote only observed text.",
        workScope: "investigate",
        detail: "comprehensive",
        connectionId: connection.id,
        modelId: "fixture",
        sourceScopeIds: [],
        idempotencyKey: randomUUID(),
      });
      const outcome = await waitRun(runId);
      (globalThis as { __chainScenario?: string }).__chainScenario = undefined;
      mode = "chat";
      return outcome;
    };

    // Positive control: a valid three-page terminal chain closes → completed,
    // and the page-two-only excerpt is accepted.
    const three = await chainRun("three");
    expect(three.state).toBe("completed");
    expect(three.events.filter((t) => t === "evidence.added").length).toBe(1);

    // A grep result on the same peer/path cannot close a read's continuation.
    const tools = await chainRun("tools");
    expect(tools.state).toBe("partial");
    expect(tools.answer).toContain("remote.ts");
    expect(tools.answer).toContain("remainder");

    // A different ref (stable argument) cannot close the dev read either.
    const refs = await chainRun("refs");
    expect(refs.state).toBe("partial");
    expect(refs.answer).toContain("remote.ts");

    // Resource keys never leak into user-facing text.
    expect(tools.answer.includes("\u0000")).toBe(false);
  });

  it("7777008 evidence boundaries: terminated page joins without inventing a blank line; skipped line stays partial", async () => {
    const { connection } = await api("connections", {
      name: "Fake4",
      kind: "chat_completions",
      baseUrl: `${base}/v1`,
      modelIds: ["fixture"],
      defaultModelId: "fixture",
    });
    const { chat } = await api("chats", { title: "Boundary" });
    const chainRun = async (scenario: string) => {
      (globalThis as { __chainScenario?: string }).__chainScenario = scenario;
      mode = "pagedchain";
      const { runId } = await api(`chats/${chat.id}/turns`, {
        text: "Read all lines of remote.ts using pagination and quote only observed text.",
        workScope: "investigate",
        detail: "comprehensive",
        connectionId: connection.id,
        modelId: "fixture",
        sourceScopeIds: [],
        idempotencyKey: randomUUID(),
      });
      const outcome = await waitRun(runId);
      (globalThis as { __chainScenario?: string }).__chainScenario = undefined;
      mode = "chat";
      return outcome;
    };

    // Page 1 ends with its own newline: the join must not insert another, so a
    // quote containing a manufactured blank line is rejected (0 evidence).
    const extraNL = await chainRun("extraNL");
    expect(extraNL.state).toBe("partial");
    expect(extraNL.events.filter((t) => t === "evidence.added").length).toBe(0);

    // Numbered lines: page 1 advertises line 3 but line 2 was never read —
    // the cursor arithmetic must require start + returnedLines === nextOffset,
    // so the run stays partial with a coverage disclosure.
    const skipLine = await chainRun("skipLine");
    expect(skipLine.state).toBe("partial");
    expect(skipLine.answer).toContain("remote.ts");
  });

  it("9bc55f8 byte units and clip disclosure: no invented newline between byte pages; verbatim byte citable; host clip disclosed", async () => {
    const { connection } = await api("connections", {
      name: "Fake5",
      kind: "chat_completions",
      baseUrl: `${base}/v1`,
      modelIds: ["fixture"],
      defaultModelId: "fixture",
    });
    const { chat } = await api("chats", { title: "ByteUnit" });
    const chainRun = async (scenario: string) => {
      (globalThis as { __chainScenario?: string }).__chainScenario = scenario;
      mode = "pagedchain";
      const { runId } = await api(`chats/${chat.id}/turns`, {
        text: "Read all lines of remote.ts using pagination and quote only observed text.",
        workScope: "investigate",
        detail: "comprehensive",
        connectionId: connection.id,
        modelId: "fixture",
        sourceScopeIds: [],
        idempotencyKey: randomUUID(),
      });
      const outcome = await waitRun(runId);
      (globalThis as { __chainScenario?: string }).__chainScenario = undefined;
      mode = "chat";
      return outcome;
    };

    // Two single-byte pages declaring offsetUnit "bytes": joining them with a
    // line break would fabricate "X\nY", which the source never contained.
    const byte = await chainRun("byte");
    expect(byte.events.filter((t) => t === "evidence.added").length).toBe(0);
    // Coverage stays partial for a byte-unit continuation the app cannot verify.
    expect(byte.state).toBe("partial");

    // A quote entirely inside ONE returned byte segment remains valid evidence.
    const byteValid = await chainRun("byteValid");
    expect(byteValid.events.filter((t) => t === "evidence.added").length).toBe(1);
    expect(byteValid.answer).toContain("second byte");

    // Lines WITH terminators (CRLF): the real boundary survives the join.
    const crlf = await chainRun("crlf");
    expect(crlf.events.filter((t) => t === "evidence.added").length).toBe(1);
    expect(crlf.state).toBe("completed");

    // A locally clipped whole-file read is disclosed as incomplete.
    const host = await chainRun("host");
    expect(host.state).toBe("partial");
    expect(host.answer.toLowerCase()).toContain("clip");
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
    // ONE output policy: the wire cap equals the RESOLVED detail target —
    // not a parallel fallback that contradicted the resolver. Sprint-1
    // Edit 0.1 raised the targets (brief=1024, comprehensive=8192); the
    // fixture declares no model row, so the unknown-model default
    // allowance (4096) clamps the comprehensive visible target — the wire
    // still equals the resolved value exactly.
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

    const writeRun = await runScope("write");
    expect(writeRun.runId).toBeTruthy();
    // The write answer must carry the edit cards; correlate the published
    // document through the run's linkage and require the edit_records to be
    // a JSON array (never a fenced dump or empty string).
    const runRow = handles.db.prepare("SELECT generated_document_version_id FROM runs WHERE id = ?").get(writeRun.runId) as { generated_document_version_id: string | null } | undefined;
    const docVersionId = runRow?.generated_document_version_id
      ?? (handles.db.prepare("SELECT id FROM document_versions ORDER BY created_at DESC LIMIT 1").get() as { id: string }).id;
    expect(docVersionId).toBeTruthy();
    const doc = handles.db
      .prepare("SELECT edit_records_json FROM document_versions WHERE id = ?")
      .get(docVersionId) as { edit_records_json: string };
    expect(Array.isArray(JSON.parse(doc.edit_records_json))).toBe(true);
  });
});
