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
        effort: "high",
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
  });

  it("chat scope remains a single model call", async () => {
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "Chat test" }) });
    const chat = (await chatRes.json()) as { chat: { id: string } };

    requestCount = 0;
    const turnRes = await api(`/api/v1/chats/${chat.chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "Hello", workScope: "chat", idempotencyKey: "inv-chat-1" }),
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
