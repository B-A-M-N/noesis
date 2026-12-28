import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";

/** The server issues a one-time setup secret into its data dir at startup. */
function issuedSetupSecret(dataDir: string): string {
  return readFileSync(join(dataDir, "setup-secret"), "utf8").trim();
}
let bootstrapDataDir = "";


/**
 * Investigation loop integration test. A controlled provider endpoint returns
 * schema-valid structured JSON for each investigation stage. The test proves
 * the worker runs a multi-step loop for non-chat work scopes (not a single
 * chat call), records steps, and closes the run with a terminal record.
 */

let handles: ServerHandles;
let baseUrl: string;
let cookie: string;
let provider: http.Server;
let providerPort: number;
let requestCount = 0;

function sseResponse(chunks: string[]): string {
  return chunks.map((c) => `data: ${c}\n\n`).join("") + "data: [DONE]\n\n";
}

function stageResponse(payload: Record<string, unknown>): string {
  return JSON.stringify({
    choices: [
      { delta: { content: JSON.stringify(payload) } },
      { delta: {}, finish_reason: "stop" },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 20 },
  });
}

beforeAll(async () => {
  // Controlled provider: returns a distinct valid payload per call.
  provider = http.createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      requestCount += 1;
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "investigate-model" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        // Cycle through stage-valid payloads. The loop calls frame, evidence,
        // comparison, synthesis for investigate.
        const payloads = [
          { question: "q", intendedDecision: null, scope: [], explicitConstraints: [], userStatements: [], workingAssumptions: [], hypotheticals: [], requestedOutput: null, focusedQuestion: null },
          { evidence: [], inaccessibleSources: [], coverageLimits: [] },
          { alternatives: [], recommendation: "none", rationale: "insufficient evidence" },
          { answer: "Supported answer.", strongestSupport: "none", consequentialUncertainties: [], conditions: [], coverageSummary: "partial", reviewStatus: "omitted", observedFacts: [], hypotheses: [], userSelections: [], recommendations: [] },
        ];
        const payload = payloads[(requestCount - 1) % payloads.length]!;
        res.end(sseResponse([stageResponse(payload as Record<string, unknown>)]));
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
  });
  await new Promise<void>((resolve) => {
    provider.listen(0, "127.0.0.1", () => {
      providerPort = (provider.address() as AddressInfo).port;
      resolve();
    });
  });

  const tmpDir = mkdtempSync(join(tmpdir(), "noesis-investigate-"));
  bootstrapDataDir = join(tmpDir, "data");
  const masterKeyPath = join(tmpDir, "master.key");
  writeFileSync(masterKeyPath, "investigate-test-master-key-32-chars!!");
  handles = await buildServer({
    dataDir: join(tmpDir, "data"),
    masterKeyPath,
    host: "127.0.0.1",
    port: 0,
    logLevel: "silent",
  });
  await handles.app.listen({ host: "127.0.0.1", port: 0 });
  const address = handles.app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  provider.close();
  await handles?.app.close();
  handles?.db.close();
});

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body != null) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

function grabCookie(res: Response): string {
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie) return "";
  return setCookie.split(";")[0]!;
}

describe("investigation loop", () => {
  it("bootstrap and add a connection to the controlled provider", async () => {
    const res = await api("/api/v1/bootstrap", {
      method: "POST",
      body: JSON.stringify({ setupSecret: issuedSetupSecret(bootstrapDataDir), password: "strong-password-123" }),
    });
    expect(res.status).toBe(201);
    cookie = grabCookie(res);

    const connRes = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({
        name: "investigate-endpoint",
        kind: "chat_completions",
        baseUrl: `http://127.0.0.1:${providerPort}/v1`,
        apiKey: "sk-test",
        modelIds: ["investigate-model"],
        defaultModelId: "investigate-model",
      }),
    });
    expect(connRes.status).toBe(201);
  });

  it("investigate scope runs a multi-step loop, not a single chat call", async () => {
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "Investigate test" }) });
    const chat = (await chatRes.json()) as { chat: { id: string } };

    requestCount = 0;
    const turnRes = await api(`/api/v1/chats/${chat.chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "Can retries duplicate exports?",
        workScope: "investigate",
        // Default effort: critique is NOT planned → the executor-owned
        // review outcome must be "skipped" regardless of the model's
        // reviewStatus self-report (the fixture claims "omitted"; the
        // runtime's own derivation is what the test pins).
        idempotencyKey: "inv-turn-1",
      }),
    });
    expect(turnRes.status).toBe(202);
    const turn = (await turnRes.json()) as { runId: string };

    // Wait for the worker to drain the run.
    let runState = "";
    for (let i = 0; i < 60; i++) {
      const runRes = await api(`/api/v1/runs/${turn.runId}`);
      const runBody = (await runRes.json()) as { run: { state: string } };
      runState = runBody.run.state;
      if (runState === "completed" || runState === "partial" || runState === "failed") break;
      await new Promise((r) => setTimeout(r, 100));
    }

    // The investigation loop must have made multiple model calls (frame, evidence,
    // comparison, synthesis), not the single call a chat turn makes.
    expect(requestCount).toBeGreaterThanOrEqual(3);

    // Steps must be persisted for each stage.
    const steps = handles.db.prepare("SELECT kind, status FROM steps WHERE run_id = ? ORDER BY order_index").all(turn.runId) as Array<{ kind: string; status: string }>;
    expect(steps.length).toBeGreaterThanOrEqual(3);
    expect(steps.map((s) => s.kind)).toContain("frame");
    expect(steps.map((s) => s.kind)).toContain("synthesis");

    // The run must close with a terminal record.
    expect(["completed", "partial"]).toContain(runState);
    const events = handles.db.prepare("SELECT type FROM events WHERE run_id = ? ORDER BY seq").all(turn.runId) as Array<{ type: string }>;
    expect(events.map((e) => e.type)).toContain("terminal");

    // Phase 3 (reviewer §6): the executor persists an owned outcome in
    // consumed_json — derived from step rows and routing facts, not from
    // the model's reviewStatus self-report. The scripted synthesis claims
    // reviewStatus "omitted"; with no critique planned at this effort the
    // executor must agree via its OWN derivation (skipped), and coverage
    // must reflect zero inspected sources.
    const consumed = JSON.parse(
      (handles.db.prepare("SELECT consumed_json FROM runs WHERE id = ?").get(turn.runId) as { consumed_json: string }).consumed_json,
    ) as { investigationOutcome?: { status: string; review: { status: string; independence: string }; coverage: { inspectedSources: number } } };
    expect(consumed.investigationOutcome).toBeDefined();
    expect(consumed.investigationOutcome!.review.status).toBe("skipped");
    expect(consumed.investigationOutcome!.review.independence).toBe("none");
    expect(consumed.investigationOutcome!.coverage.inspectedSources).toBe(0);
  });

  it("stage dispatch states the output contract to the provider (Phase 2)", async () => {
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "Contract test" }) });
    const chat = (await chatRes.json()) as { chat: { id: string } };

    const systemPrompts: string[] = [];
    const probe = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        if (req.url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "contract-model" }] }));
          return;
        }
        const sys = (JSON.parse(body) as { messages: Array<{ role: string; content: string }> }).messages.find((m) => m.role === "system")?.content ?? "";
        systemPrompts.push(sys);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sseResponse([stageResponse({ question: "q", intendedDecision: null, scope: [], explicitConstraints: [], userStatements: [], workingAssumptions: [], hypotheticals: [], requestedOutput: null, focusedQuestion: null })]));
      });
    });
    await new Promise<void>((resolve) => {
      probe.listen(0, "127.0.0.1", () => resolve());
    });
    const probePort = (probe.address() as AddressInfo).port;
    const connRes = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({
        name: "contract-endpoint",
        kind: "chat_completions",
        baseUrl: `http://127.0.0.1:${probePort}/v1`,
        apiKey: "sk-test",
        modelIds: ["contract-model"],
        defaultModelId: "contract-model",
      }),
    });
    expect(connRes.status).toBe(201);

    const turnRes = await api(`/api/v1/chats/${chat.chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "Contract probe",
        workScope: "investigate",
        // Explicit model: a second connection exists at this point, so the
        // single-connection default would be ambiguous (422).
        modelId: "contract-model",
        idempotencyKey: "inv-contract-1",
      }),
    });
    expect(turnRes.status).toBe(202);
    const turn = (await turnRes.json()) as { runId: string };
    for (let i = 0; i < 60; i++) {
      const runRes = await api(`/api/v1/runs/${turn.runId}`);
      const body = (await runRes.json()) as { run: { state: string } };
      if (["completed", "partial", "failed", "cancelled"].includes(body.run.state)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    probe.close();

    // EVERY stage's system prompt must carry the DERIVED contract — the
    // reviewer traced that "intendedDecision" never reached the provider.
    // The frame prompt names it; every prompt names the contract header.
    expect(systemPrompts.length).toBeGreaterThanOrEqual(3);
    expect(systemPrompts[0]).toContain("REQUIRED OUTPUT SHAPE");
    expect(systemPrompts[0]).toContain('"intendedDecision"');
    expect(systemPrompts[0]).toContain('"focusedQuestion"');
    for (const sys of systemPrompts) {
      expect(sys).toContain("REQUIRED OUTPUT SHAPE");
    }
  });

  it("chat scope remains a single model call", async () => {
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "Chat test" }) });
    const chat = (await chatRes.json()) as { chat: { id: string } };

    requestCount = 0;
    const turnRes = await api(`/api/v1/chats/${chat.chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "Hello", workScope: "chat", modelId: "investigate-model", idempotencyKey: "inv-chat-1" }),
    });
    expect(turnRes.status).toBe(202);
    const turn = (await turnRes.json()) as { runId: string };

    let runState = "";
    for (let i = 0; i < 60; i++) {
      const runRes = await api(`/api/v1/runs/${turn.runId}`);
      const runBody = (await runRes.json()) as { run: { state: string } };
      runState = runBody.run.state;
      if (runState === "completed" || runState === "partial" || runState === "failed") break;
      await new Promise((r) => setTimeout(r, 100));
    }

    // A chat turn makes exactly one model call.
    expect(requestCount).toBe(1);
    expect(["completed", "partial"]).toContain(runState);
  });
});

describe("Phase 6: write format instructions reach the provider", () => {
  it("decision_record format injects reversal-condition requirements into write stages", async () => {
    const prompts: string[] = [];
    const fmt = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        if (req.url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "fmt-model" }] }));
          return;
        }
        const sys = (JSON.parse(body) as { messages: Array<{ role: string; content: string }> }).messages.find((m) => m.role === "system")?.content ?? "";
        prompts.push(sys);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sseResponse([stageResponse({ question: "q", intendedDecision: null, scope: [], explicitConstraints: [], userStatements: [], workingAssumptions: [], hypotheticals: [], requestedOutput: null, focusedQuestion: null })]));
      });
    });
    await new Promise<void>((r) => fmt.listen(0, "127.0.0.1", () => r()));
    const fmtPort = (fmt.address() as AddressInfo).port;
    const connRes = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({
        name: "fmt-endpoint",
        kind: "chat_completions",
        baseUrl: `http://127.0.0.1:${fmtPort}/v1`,
        apiKey: "sk-test",
        modelIds: ["fmt-model"],
        defaultModelId: "fmt-model",
      }),
    });
    expect(connRes.status).toBe(201);
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "Format test" }) });
    const chat = (await chatRes.json()) as { chat: { id: string } };
    const turnRes = await api(`/api/v1/chats/${chat.chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "Record the retry decision",
        workScope: "write",
        writeFormat: "decision_record",
        modelId: "fmt-model",
        idempotencyKey: "inv-fmt-1",
      }),
    });
    expect(turnRes.status).toBe(202);
    const turn = (await turnRes.json()) as { runId: string };
    for (let i = 0; i < 80; i++) {
      const runRes = await api(`/api/v1/runs/${turn.runId}`);
      const s = ((await runRes.json()) as { run: { state: string } }).run.state;
      if (["completed", "partial", "failed", "cancelled"].includes(s)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    fmt.close();

    // The decision-record structure requirement must reach the provider on
    // the Write stages — previously writeFormat shaped only the stored
    // document format, never the prompt (reviewer §5.2).
    const withFormat = prompts.filter((p) => p.includes("DELIVERABLE FORMAT"));
    expect(withFormat.length).toBeGreaterThan(0);
    expect(withFormat.some((p) => p.includes("REVERSAL CONDITIONS"))).toBe(true);
  });
});

describe("Phase 4: bounded adaptive follow-up", () => {
  it("checks-driven follow-up rounds stay within the runtime cap and re-synthesize", async () => {
    // Dedicated provider: frame returns checks with follow-up candidates,
    // then evidence validates a packet, then synthesis. requestIndex drives
    // the sequence; the follow-up loop reuses evidence+synthesis payloads.
    const seq: Array<Record<string, unknown>> = [];
    let calls = 0;
    const fu = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        if (req.url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "fu-model" }] }));
          return;
        }
        calls += 1;
        const isChecks = body.includes("discriminating checks");
        const isEvidence = body.includes("Extract evidence");
        const isSynth = body.includes("Synthesize the answer");
        let payload: Record<string, unknown>;
        if (isChecks) {
          payload = {
            checks: [
              { uncertainty: "Does the retry path duplicate exports?", expectedSource: "src/exports.ts", boundedAction: "read the retry handler", expectedImpact: "high", exitCondition: "handler identified" },
              { uncertainty: "Is the dedupe key stable?", expectedSource: "src/keys.ts", boundedAction: "read the key builder", expectedImpact: "medium", exitCondition: "key logic read" },
            ],
          };
        } else if (isEvidence) {
          payload = {
            evidence: [{ sourceLocator: "src/exports.ts:1", excerpt: "export const retry = true", claim: "retry flag is set", claimType: "observation", supportsOrConflicts: "supports" }],
            inaccessibleSources: [],
            coverageLimits: [],
          };
        } else if (isSynth) {
          payload = { answer: `Answer ${calls}`, strongestSupport: "retry flag", consequentialUncertainties: [], conditions: [], coverageSummary: "one file", reviewStatus: "omitted", observedFacts: [], hypotheses: [], userSelections: [], recommendations: [] };
        } else {
          payload = { question: "q", intendedDecision: null, scope: [], explicitConstraints: [], userStatements: [], workingAssumptions: [], hypotheticals: [], requestedOutput: null, focusedQuestion: null };
        }
        seq.push(payload);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sseResponse([stageResponse(payload)]));
      });
    });
    await new Promise<void>((r) => fu.listen(0, "127.0.0.1", () => r()));
    const fuPort = (fu.address() as AddressInfo).port;
    const connRes = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({
        name: "fu-endpoint",
        kind: "chat_completions",
        baseUrl: `http://127.0.0.1:${fuPort}/v1`,
        apiKey: "sk-test",
        modelIds: ["fu-model"],
        defaultModelId: "fu-model",
      }),
    });
    expect(connRes.status).toBe(201);

    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "Follow-up test" }) });
    const chat = (await chatRes.json()) as { chat: { id: string } };
    const turnRes = await api(`/api/v1/chats/${chat.chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "Follow-up probe",
        workScope: "investigate",
        modelId: "fu-model",
        // High effort plans a critique stage too; use default so the primary
        // plan is frame/checks/evidence/comparison/synthesis and the budget
        // (20 calls) leaves room for the follow-up rounds.
        idempotencyKey: "inv-fu-1",
      }),
    });
    expect(turnRes.status).toBe(202);
    const turn = (await turnRes.json()) as { runId: string };
    let runState = "";
    for (let i = 0; i < 100; i++) {
      const runRes = await api(`/api/v1/runs/${turn.runId}`);
      runState = ((await runRes.json()) as { run: { state: string } }).run.state;
      if (["completed", "partial", "failed", "cancelled"].includes(runState)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    fu.close();

    expect(["completed", "partial"]).toContain(runState);
    // The primary plan must have run at least frame/checks/evidence/comparison/synthesis.
    const steps = handles.db.prepare("SELECT kind, status FROM steps WHERE run_id = ? ORDER BY order_index").all(turn.runId) as Array<{ kind: string; status: string }>;
    const kinds = steps.map((s) => s.kind);
    expect(kinds).toContain("checks");
    expect(kinds).toContain("synthesis");
    // Follow-up rounds (if any ran) are evidence→synthesis PAIRS, capped at 2.
    const evidenceCount = kinds.filter((k) => k === "evidence").length;
    const synthCount = kinds.filter((k) => k === "synthesis").length;
    const followUpRounds = evidenceCount - 1;
    expect(followUpRounds).toBeLessThanOrEqual(2);
    expect(synthCount).toBe(1 + followUpRounds);
    // The follow-up activity is disclosed when it ran.
    if (followUpRounds > 0) {
      const events = handles.db.prepare("SELECT payload_json FROM events WHERE run_id = ? AND type = 'activity'").all(turn.runId) as Array<{ payload_json: string }>;
      const activitySummaries = events.map((e) => (JSON.parse(e.payload_json) as { summary?: string }).summary ?? "");
      expect(activitySummaries.some((s) => s.includes("adaptive follow-up"))).toBe(true);
      // The LAST synthesis is the reconciled answer (replaces the first draft).
      const lastSynth = seq.filter((p) => (p as { answer?: string }).answer).at(-1) as { answer: string };
      expect(lastSynth.answer).toContain("Answer");
    }
  });

  it("H-1: follow-up step order_index is strictly monotonic (evidence/synthesis pairs interleave, not N,N+3)", async () => {
    // When run in isolation (-t filter), bootstrap first — the shared
    // cookie is only established by the first test in the file.
    if (!cookie) {
      const bs = await api("/api/v1/bootstrap", {
        method: "POST",
        body: JSON.stringify({ setupSecret: issuedSetupSecret(bootstrapDataDir), password: "strong-password-123" }),
      });
      expect([201, 409]).toContain(bs.status); // 409 = already bootstrapped
      cookie = grabCookie(bs) ?? cookie;
      if (!cookie) {
        const login = await api("/api/v1/login", { method: "POST", body: JSON.stringify({ password: "strong-password-123" }) });
        expect(login.status).toBe(200);
        cookie = grabCookie(login)!;
      }
    }
    // Reuse the same provider shape as the test above: checks emit two
    // follow-up candidates so at least one follow-up pair executes.
    let calls2 = 0;
    const fu = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        if (req.url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "fu-order-model" }] }));
          return;
        }
        const isChecks = body.includes("discriminating checks");
        const isEvidence = body.includes("Extract evidence");
        const isSynth = body.includes("Synthesize the answer");
        let payload: Record<string, unknown>;
        if (isChecks) {
          payload = { checks: [{ uncertainty: "u1?", expectedSource: "src/exports.ts", boundedAction: "read", expectedImpact: "high", exitCondition: "done" }] };
        } else if (isEvidence) {
          payload = { evidence: [{ sourceLocator: "src/exports.ts:1", excerpt: "export const retry = true", claim: "retry flag", claimType: "observation", supportsOrConflicts: "supports" }], inaccessibleSources: [], coverageLimits: [] };
        } else if (isSynth) {
          payload = { answer: `A${calls2}`, strongestSupport: "s", consequentialUncertainties: [], conditions: [], coverageSummary: "c", reviewStatus: "omitted", observedFacts: [], hypotheses: [], userSelections: [], recommendations: [] };
        } else {
          payload = { question: "q", intendedDecision: null, scope: [], explicitConstraints: [], userStatements: [], workingAssumptions: [], hypotheticals: [], requestedOutput: null, focusedQuestion: null };
        }
        calls2 += 1;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sseResponse([stageResponse(payload)]));
      });
    });
    await new Promise<void>((r) => fu.listen(0, "127.0.0.1", () => r()));
    const fuPort = (fu.address() as AddressInfo).port;
    const connRes = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({ name: "fu-order-endpoint", kind: "chat_completions", baseUrl: `http://127.0.0.1:${fuPort}/v1`, apiKey: "sk-test", modelIds: ["fu-order-model"], defaultModelId: "fu-order-model" }),
    });
    expect(connRes.status).toBe(201);
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "Follow-up order test" }) });
    const chat = (await chatRes.json()) as { chat: { id: string } };
    const turnRes = await api(`/api/v1/chats/${chat.chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "Follow-up order probe", workScope: "investigate", modelId: "fu-order-model", idempotencyKey: "inv-fu-order-1" }),
    });
    expect(turnRes.status).toBe(202);
    const turn = (await turnRes.json()) as { runId: string };
    let runState = "";
    for (let i = 0; i < 100; i++) {
      const runRes = await api(`/api/v1/runs/${turn.runId}`);
      runState = ((await runRes.json()) as { run: { state: string } }).run.state;
      if (["completed", "partial", "failed", "cancelled"].includes(runState)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    fu.close();
    expect(["completed", "partial"]).toContain(runState);

    // H-1 invariant: order_index values are strictly increasing WITHOUT
    // gaps in the written step sequence — round-N evidence sits directly
    // after round-(N-1) synthesis, not two indices ahead.
    const orders = handles.db.prepare("SELECT order_index FROM steps WHERE run_id = ? ORDER BY order_index").all(turn.runId) as Array<{ order_index: number }>;
    expect(orders.length).toBeGreaterThanOrEqual(5);
    for (let i = 1; i < orders.length; i++) {
      expect(orders[i]!.order_index).toBe(orders[i - 1]!.order_index + 1);
    }
  });
});
