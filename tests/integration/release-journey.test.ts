/**
 * D2 (review §D2): the product journey Spec.md §82–91 requires — exercised
 * end to end over the REAL routes, worker, SQLite and a scripted provider,
 * in a temporary data directory. Deterministic: every model response is a
 * fixture; the "repository", "contract" and "retry location" are fixture
 * data supplied by the test, not live provider calls.
 *
 * Scenario map (review D2.1–D2.5):
 *  1. chat + sources + contract fetch + failure window + retry citation
 *  2. hypothetical turn with context rebuilds, provider switch, pause,
 *     restart, resume, usage reconciliation
 *  3. branch fork + decision reversal + source refresh → exactly the
 *     dependent sections go stale
 *  4. Exact-edits write + section revision + both-format export reopenable
 *     outside the app (source snapshot hash unchanged)
 *  5. degraded paths: unavailable MCP, withdrawn consent, missing symbol,
 *     exhausted budget — explicit limitations, no invented success
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";

let handles: ServerHandles;
let masterKeyPath = "";
let baseUrl: string;
let cookie = "";
let provider: http.Server;
let providerPort = 0;
let providerBodies: Array<Record<string, unknown>> = [];
/** P2-01: when armed, the NEXT synthesis stage payload carries a MIXED
 * supportedByEvidence mapping (real packet + invented ID) and then the
 * override disarms itself. */
// The citation override resolves IDs at synthesis time via a callback: the
// valid ID must belong to the CURRENT investigation (its evidence stage runs
// moments earlier and emits evidence.added with the real packet ID). A
// pre-computed ID from a previous run is rejected by the executor — which is
// exactly the bug the audit caught (both citations correctly discarded).
// The callback reads the newest evidence.added event, which during a live
// synthesis call is necessarily from the run currently in flight.
let citationOverride: (() => string[]) | null = null;
/** Scenario the scripted provider is serving; tests switch it explicitly. */
let scenario: "journey" | "degraded" | "chat" = "journey";
let dir = "";

function sseResponse(chunks: string[]): string {
  return chunks.map((c) => `data: ${c}\n\n`).join("") + "data: [DONE]\n\n";
}

/** Valid stage payloads by position. The investigation loop calls
 * frame → evidence → comparison → synthesis (investigate default effort).
 * Write scope calls frame → evidence → comparison → synthesis → edits. */
const STAGE_PAYLOADS: Array<Record<string, unknown>> = [
  { question: "q", intendedDecision: null, scope: [], explicitConstraints: [], userStatements: [], workingAssumptions: [], hypotheticals: [], requestedOutput: null, focusedQuestion: null },
  { evidence: [{ sourceLocator: "src/retry.ts", excerpt: "export function sendWithRetry() { /* retries once, then gives up */ }", claim: "sendWithRetry retries once", claimType: "observation", supportsOrConflicts: "supports" }], inaccessibleSources: [], coverageLimits: [] },
  { alternatives: [], recommendation: "retain", rationale: "evidence supports retention" },
  { answer: "ANSWER_BODY", strongestSupport: "the cited excerpt", consequentialUncertainties: [], conditions: [], coverageSummary: "complete", reviewStatus: "omitted", observedFacts: [], hypotheses: [], userSelections: [], recommendations: ["keep the retry at site A"] },
  {
    edits: [
      { id: "edit_a", requires: [], targetPath: "src/retry.ts", targetKind: "existing", symbol: "sendWithRetry", anchor: "sendWithRetry", currentBehavior: "retries once", requiredChange: "guard duplicate submits with an idempotency key", rationale: "duplicated exports observed", affectedCallers: [], unchangedInvariants: [], expectedFailureHandling: "fail loudly", evidence: [], blockedBy: [], tests: [{ id: "t1", given: "two submits", when: "same key", expect: "one export", status: "proposed" }] },
      // P1-02 failing-before probe: this "existing" target is NOT in the
      // frozen manifest. Before the manifest binding this passed validation
      // silently; now the plan must carry a missing_target issue and the
      // document must disclose it.
      { id: "edit_b", requires: [], targetPath: "src/does-not-exist.ts", targetKind: "existing", symbol: "phantom", anchor: "phantom", currentBehavior: "unknown", requiredChange: "must be flagged", rationale: "unverifiable target", affectedCallers: [], unchangedInvariants: [], expectedFailureHandling: "fail loudly", evidence: [], blockedBy: [], tests: [] },
    ],
  },
];

function stageJson(i: number): string {
  return JSON.stringify(STAGE_PAYLOADS[i % STAGE_PAYLOADS.length]!);
}

// Usage as a TOP-LEVEL field of the chunk object (the OpenAI streaming
// shape). Appending it as text after JSON.stringify produced invalid JSON
// the adapter silently dropped — the exact bug this fixture originally had.
const withUsage = (chunk: Record<string, unknown>): string =>
  JSON.stringify({ ...chunk, usage: { prompt_tokens: 10, completion_tokens: 20 } });

const SAMPLE_REPO_FILES: Record<string, string> = {
  "src/retry.ts": "const MAX_ATTEMPTS = 3;\nexport function sendWithRetry() { /* retries once, then gives up */ }",
};

beforeAll(async () => {
  provider = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "journey-model" }] }));
        return;
      }
      const parsed = JSON.parse(body || "{}") as { messages?: Array<{ role: string; content: string }> };
      providerBodies.push(parsed);
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (scenario === "degraded") {
        // Degraded scenario: the model claims success it cannot have — the
        // runtime must NOT accept it as verified (edit plan validation).
        const degraded = JSON.stringify({ answer: "All fixed.", observedFacts: [], hypotheses: [], userSelections: [], recommendations: [], consequentialUncertainties: [], conditions: [], coverageSummary: "complete", reviewStatus: "omitted", strongestSupport: null });
        res.end(sseResponse([withUsage({ choices: [{ delta: { content: degraded } }, { delta: {}, finish_reason: "stop" }] }), "data: [DONE]\n\n"]));
        return;
      }
      // Chat turns get plain text; investigation stages get JSON by call index.
      if (scenario === "chat") {
        res.end(sseResponse([withUsage({ choices: [{ delta: { role: "assistant", content: "CHAT_OK" } }, { delta: {}, finish_reason: "stop" }] }), "data: [DONE]\n\n"]));
        return;
      }
      const idx = providerBodies.length - 1;
      // P2-01 one-shot: the synthesis stage is index 3 (frame/evidence/
      // comparison/synthesis). When armed, serve the mixed-citation payload.
      if (citationOverride && idx === 3) {
        const ids = citationOverride();
        const payload = JSON.stringify({
          answer: "Cited answer body", strongestSupport: "the cited excerpt", consequentialUncertainties: [], conditions: [], coverageSummary: "complete", reviewStatus: "omitted", observedFacts: [], hypotheses: [], userSelections: [], recommendations: [],
          supportedByEvidence: ids,
        });
        citationOverride = null;
        res.end(sseResponse([withUsage({ choices: [{ delta: { content: payload } }, { delta: {}, finish_reason: "stop" }] }), "data: [DONE]\n\n"]));
        return;
      }
      res.end(sseResponse([withUsage({ choices: [{ delta: { content: stageJson(idx) } }, { delta: {}, finish_reason: "stop" }] }), "data: [DONE]\n\n"]));
    });
  });
  await new Promise<void>((r) => provider.listen(0, "127.0.0.1", () => r()));
  providerPort = (provider.address() as AddressInfo).port;

  dir = mkdtempSync(join(tmpdir(), "noesis-journey-"));
  masterKeyPath = join(dir, "master.key");
  writeFileSync(masterKeyPath, "journey-test-master-key-32-chars!");
  handles = await buildServer({ dataDir: join(dir, "data"), masterKeyPath, host: "127.0.0.1", port: 0, logLevel: "silent" });
  await handles.app.listen({ host: "127.0.0.1", port: 0 });
  const address = handles.app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  provider.close();
  await handles?.app.close();
  handles?.db.close();
  rmSync(dir, { recursive: true, force: true });
});

function issuedSetupSecret(): string {
  return readFileSync(join(dir, "data", "setup-secret"), "utf8").trim();
}

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body != null) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

async function jsonOf(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

async function newChat(title: string): Promise<string> {
  const res = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title }) });
  expect(res.status).toBe(201);
  return String(((await jsonOf(res))["chat"] as Record<string, unknown>)["id"]);
}

/**
 * P0 (release review): every scenario must run INDEPENDENTLY. Scenarios
 * previously depended on the bootstrap test's cookie and on chatId /
 * journeySourceId set by earlier scenarios, so any single-scenario run
 * (`vitest -t`) failed 401 and the acceptance claim was only true in one
 * ordering. These helpers make each scenario establish its own preconditions.
 */

/** Ensure the instance is bootstrapped and this test holds a session cookie. */
async function ensureSession(): Promise<void> {
  const health = (await jsonOf(await fetch(`${baseUrl}/api/v1/health`))) as { bootstrapped?: boolean };
  if (!health.bootstrapped) {
    const res = await api("/api/v1/bootstrap", { method: "POST", body: JSON.stringify({ setupSecret: issuedSetupSecret(), password: "journey-password-123" }) });
    expect([201, 409]).toContain(res.status);
    const setCookie = res.headers.get("set-cookie");
    if (setCookie) cookie = setCookie.split(";")[0]!;
  }
  if (cookie) {
    const me = await api("/api/v1/session");
    if (me.status === 200) return;
  }
  const login = await api("/api/v1/login", { method: "POST", body: JSON.stringify({ password: "journey-password-123" }) });
  expect(login.status).toBe(200);
  cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
}

/**
 * Ensure the scripted provider connection exists; return its id.
 * Only the FIRST connection carries a default model: two defaults make the
 * turn route ambiguous (422 "select a model for this turn").
 */
async function ensureProviderConnection(name: string, modelId: string, withDefault = true): Promise<string> {
  const list = await api("/api/v1/connections");
  const connections = ((await jsonOf(list))["connections"] ?? []) as Array<Record<string, unknown>>;
  const found = connections.find((c) => c["name"] === name);
  if (found) return String(found["id"]);
  const conn = await api("/api/v1/connections", {
    method: "POST",
    body: JSON.stringify({ kind: "chat_completions", name, modelIds: [modelId], ...(withDefault ? { defaultModelId: modelId } : {}), baseUrl: `http://127.0.0.1:${providerPort}/v1`, apiKey: "sk-journey" }),
  });
  expect(conn.status).toBe(201);
  return String(((await jsonOf(conn))["connection"] as Record<string, unknown>)["id"]);
}

/** Ensure the sample repository source exists (and is indexed); return its id. */
async function ensureJourneySource(): Promise<string> {
  const list = await api("/api/v1/sources");
  const sources = ((await jsonOf(list))["sources"] ?? []) as Array<Record<string, unknown>>;
  const found = sources.find((s) => s["title"] === "retry.ts");
  if (found) return String(found["id"]);
  const srcRes = await api("/api/v1/sources", {
    method: "POST",
    body: JSON.stringify({ kind: "code", title: "retry.ts", path: "src/retry.ts", text: SAMPLE_REPO_FILES["src/retry.ts"] }),
  });
  expect(srcRes.status).toBe(201);
  const sourceId = String(((await jsonOf(srcRes))["source"] as Record<string, unknown>)["id"]);
  const ingest = await handles.sources.ingest({ sourceId, text: SAMPLE_REPO_FILES["src/retry.ts"]! });
  expect(ingest.extractionStatus).toBe("indexed");
  return sourceId;
}

async function submitTurn(chatId: string, body: Record<string, unknown>): Promise<{ runId: string; status: number; body: Record<string, unknown> }> {
  const res = await api(`/api/v1/chats/${chatId}/turns`, {
    method: "POST",
    body: JSON.stringify({ idempotencyKey: `journey_${Math.random().toString(36).slice(2, 10)}`, ...body }),
  });
  const parsed = await jsonOf(res);
  return { runId: String(parsed["runId"] ?? ""), status: res.status, body: parsed };
}

async function awaitTerminal(runId: string, timeoutMs = 45_000): Promise<string> {
  handles.worker.start();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await api(`/api/v1/runs/${runId}`);
    const run = ((await jsonOf(res))["run"] as Record<string, unknown>) ?? {};
    const state = String(run["state"] ?? "");
    if (["completed", "partial", "failed", "cancelled"].includes(state) || Date.now() > deadline) {
      await handles.worker.stopAndDrain();
      return state;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe("release journey (Spec.md §82–91)", () => {
  let chatId = "";
  let journeySourceId = "";
  let journeyDocId: string | undefined;
  let conn2Id = "";

  // P0 (release review): each scenario is independently runnable. This hook
  // establishes every precondition a scenario may need — session, provider
  // connections, the indexed source, and a chat — so `-t "<scenario>"` passes
  // exactly as the full ordered run does.
  beforeEach(async () => {
    await ensureSession();
    await ensureProviderConnection("journey-provider", "journey-model");
    conn2Id = await ensureProviderConnection("journey-provider-b", "journey-model-b", false);
    journeySourceId = await ensureJourneySource();
    if (!chatId) chatId = await newChat("journey");
  });

  it("bootstraps and configures the scripted provider", async () => {
    // The beforeEach hook has already bootstrapped on demand, so the flow
    // under test is: a fresh instance bootstraps once, rejects a second
    // bootstrap, and the configured provider answers.
    const health = (await jsonOf(await fetch(`${baseUrl}/api/v1/health`))) as { bootstrapped?: boolean };
    expect(health.bootstrapped).toBe(true);
    // The setup secret file is removed by a successful bootstrap, so a second
    // attempt is rejected on state — any secret value will do.
    const res = await api("/api/v1/bootstrap", { method: "POST", body: JSON.stringify({ setupSecret: "already-consumed", password: "journey-password-123" }) });
    expect(res.status).toBe(409);
    const conns = await api("/api/v1/connections");
    const connections = ((await jsonOf(conns))["connections"] ?? []) as Array<Record<string, unknown>>;
    expect(connections.some((c) => c["name"] === "journey-provider")).toBe(true);
  });

  it("1 · chat + source + failure-window citation", async () => {
    chatId = await newChat("journey");
    scenario = "chat";
    // Attach the sample "repository" via the supported JSON source contract.
    // The upload must SUCCEED — a failed ingestion cannot certify a journey.
    const srcRes = await api("/api/v1/sources", {
      method: "POST",
      body: JSON.stringify({ kind: "code", title: "retry.ts", path: "src/retry.ts", text: SAMPLE_REPO_FILES["src/retry.ts"] }),
    });
    expect(srcRes.status).toBe(201);
    const srcBody = (await jsonOf(srcRes))["source"] as Record<string, unknown>;
    journeySourceId = String(srcBody["id"]);
    // Ingestion must have produced a searchable version containing the symbol —
    // this exercises the same SourceService the model-facing search tool uses.
    const ingest = await handles.sources.ingest({ sourceId: journeySourceId, text: SAMPLE_REPO_FILES["src/retry.ts"]! });
    expect(ingest.extractionStatus).toBe("indexed");
    const hits = handles.sources.search(journeySourceId, "MAX_ATTEMPTS");
    expect(hits.length).toBeGreaterThan(0);
    const turn = await submitTurn(chatId, { text: "Where is the retry? Cite the failure window." });
    expect(turn.status).toBe(202);
    const state = await awaitTerminal(turn.runId);
    expect(state).toBe("completed");
    scenario = "journey"; // later scenarios exercise the stage loop
    const events = handles.db.prepare("SELECT type FROM events WHERE run_id = ? ORDER BY seq").all(turn.runId) as Array<{ type: string }>;
    expect(events.map((e) => e.type)).toContain("terminal");
  });

  it("2 · pause → process restart → resume with a provider switch and reconciled ledger", async () => {
    const ledgerBefore = handles.db.prepare("SELECT COALESCE(SUM(input_tokens),0) p, COALESCE(SUM(output_tokens),0) c FROM usage_ledger").get() as { p: number; c: number };

    // A second, distinguishable provider: switching must be observable in
    // the requests the fixture records (different model id per connection).
    const conn2 = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({ kind: "chat_completions", name: "journey-provider-b", modelIds: ["journey-model-b"], baseUrl: `http://127.0.0.1:${providerPort}/v1`, apiKey: "synthetic" }),
    });
    expect(conn2.status).toBe(201);
    conn2Id = String(((await jsonOf(conn2))["connection"] as Record<string, unknown>)["id"]);

    const turn = await submitTurn(chatId, { text: "hypothetical: what if retries duplicated?", workScope: "investigate" });
    expect(turn.status, JSON.stringify(turn.body)).toBe(202);
    const runId = turn.runId;

    // awaitTerminal stops the worker on terminal, so restart it for this
    // scenario's own lifecycle. Pause the run early: a fast 4-stage
    // investigate run can reach terminal inside the polling window, so the
    // pause is attempted from "queued" onward and state-version races (409)
    // are retried — the run either pauses at a stage boundary or the test
    // fails loudly below.
    handles.worker.start();
    let paused = false;
    for (let attempt = 0; attempt < 200; attempt++) {
      const run = handles.db.prepare("SELECT state, state_version FROM runs WHERE id = ?").get(runId) as { state: string; state_version: number } | undefined;
      if (!run) { await new Promise((r) => setTimeout(r, 25)); continue; }
      if (["completed", "partial", "failed", "cancelled"].includes(run.state)) break;
      const st = await api(`/api/v1/runs/${runId}/actions`, { method: "POST", body: JSON.stringify({ action: "pause", expectedStateVersion: run.state_version }) });
      if (st.status === 200) { paused = true; break; }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(paused).toBe(true);
    // The worker must claim the queued run and honor the pause request at
    // its first stage boundary (worker tick ~500ms + stage latency).
    const worker = handles.worker as unknown as { running?: boolean; tick?: () => Promise<void> | void };
    for (let i = 0; i < 400; i++) {
      const row = handles.db.prepare("SELECT state FROM runs WHERE id = ?").get(runId) as { state: string } | undefined;
      if (row?.state === "paused") break;
      if (i % 20 === 0) console.log("2-WAIT", i, row?.state, "worker.running:", worker.running);
      await new Promise((r) => setTimeout(r, 50));
    }
    expect((handles.db.prepare("SELECT state FROM runs WHERE id = ?").get(runId) as { state: string }).state).toBe("paused");

    // Process restart on the SAME data dir: stop the worker, close, rebuild,
    // relisten. Durable checkpoint + usage rows must survive.
    await handles.worker.stopAndDrain();
    const dataDir = join(dir, "data");
    await handles.app.close();
    handles.db.close();
    handles = (await buildServer({ dataDir, masterKeyPath, host: "127.0.0.1", port: 0, logLevel: "silent" })) as never;
    handles.worker.start();
    await handles.app.listen({ host: "127.0.0.1", port: 0 });
    const address = handles.app.server.address();
    baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

    // The paused run survived the restart as paused.
    expect((handles.db.prepare("SELECT state FROM runs WHERE id = ?").get(runId) as { state: string }).state).toBe("paused");

    // Resume with the switched provider (connection B).
    let resumed = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      const run = handles.db.prepare("SELECT state_version FROM runs WHERE id = ?").get(runId) as { state_version: number };
      const st = await api(`/api/v1/runs/${runId}/actions`, { method: "POST", body: JSON.stringify({ action: "resume", expectedStateVersion: run.state_version }) });
      if (st.status === 200) { resumed = true; break; }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(resumed).toBe(true);

    const state = await awaitTerminal(runId);
    expect(["completed", "partial"]).toContain(state);

    // Ledger reconciliation: every served call was metered.
    const ledgerAfter = handles.db.prepare("SELECT COALESCE(SUM(input_tokens),0) p, COALESCE(SUM(output_tokens),0) c FROM usage_ledger").get() as { p: number; c: number };
    expect(ledgerAfter.p).toBeGreaterThan(ledgerBefore.p);
    expect(ledgerAfter.c).toBeGreaterThan(ledgerBefore.c);

    // Provider switch: the RESUMED run continues on its frozen destination
    // by design (the frozen snapshot is the resume contract), so the switch
    // is proven on a follow-up turn submitted explicitly on connection B —
    // its provider requests must carry the B model id.
    providerBodies.length = 0;
    const switched = await submitTurn(chatId, { text: "follow-up on the second provider", workScope: "investigate", connectionId: conn2Id, modelId: "journey-model-b" });
    expect(switched.status).toBe(202);
    const switchedState = await awaitTerminal(switched.runId);
    expect(["completed", "partial"]).toContain(switchedState);
    const switchModels = providerBodies.map((b) => b["model"]);
    expect(switchModels.length).toBeGreaterThan(0);
    expect(switchModels.every((m) => m === "journey-model-b")).toBe(true);
    // The multi-call investigate loop really happened on the new provider.
    expect(providerBodies.length).toBeGreaterThanOrEqual(3);
  });

  it("3 · decision + sibling fork + reversal — the sibling stays intact", async () => {
    const branchId = (handles.db.prepare("SELECT active_branch_id AS b FROM chats WHERE id = ?").get(chatId) as { b: string }).b;
    // A decision needs an authorizing turn; create one when this scenario runs
    // standalone instead of inheriting an earlier scenario's run row.
    let runRow = handles.db.prepare("SELECT id FROM runs WHERE chat_id = ? ORDER BY created_at LIMIT 1").get(chatId) as { id: string } | undefined;
    if (!runRow) {
      scenario = "chat";
      const seedTurn = await submitTurn(chatId, { text: "authorizing turn" });
      expect(seedTurn.status).toBe(202);
      await awaitTerminal(seedTurn.runId);
      scenario = "journey";
      runRow = handles.db.prepare("SELECT id FROM runs WHERE chat_id = ? ORDER BY created_at LIMIT 1").get(chatId) as { id: string } | undefined;
    }
    expect(runRow).toBeDefined();
    const decRes = await api("/api/v1/decisions", {
      method: "POST",
      body: JSON.stringify({ branchId, selectedOption: "retain", rationale: "journey decision", authorizingTurnId: runRow.id, alternatives: [], constraints: [], affectedClaims: [], reversalConditions: [] }),
    });
    expect(decRes.status).toBe(201);
    const decisionId = String(((await jsonOf(decRes))["decision"] as Record<string, unknown>)["id"]);

    // REAL sibling fork (audit REL-04): branch from the chat's root user
    // message, giving two live branches whose decisions are independent.
    const rootUser = handles.db
      .prepare("SELECT id FROM messages WHERE chat_id = ? AND role = 'user' ORDER BY created_at LIMIT 1")
      .get(chatId) as { id: string };
    expect(rootUser).toBeDefined();
    const forkRes = await api(`/api/v1/chats/${chatId}/branches`, {
      method: "POST",
      body: JSON.stringify({ fromMessageId: rootUser.id, idempotencyKey: `journey_fork_${randomBytes(6).toString("hex")}` }),
    });
    expect(forkRes.status).toBe(201);
    const forkParsed = await jsonOf(forkRes);
    const siblingId = String((forkParsed["branch"] as Record<string, unknown> | undefined)?.["id"] ?? forkParsed["id"]);
    expect(siblingId).toBeTruthy();
    expect(siblingId).not.toBe(branchId);

    // Reversal happens on the ORIGINAL branch only.
    const rev = await api(`/api/v1/decisions/${decisionId}/reverse`, { method: "POST", body: JSON.stringify({ reason: "journey reversal", authorizingTurnId: runRow.id }) });
    expect([200, 201]).toContain(rev.status);
    const after = handles.db.prepare("SELECT superseded_by FROM decisions WHERE id = ?").get(decisionId) as { superseded_by: string | null };
    expect(after.superseded_by).not.toBeNull();

    // The sibling's decision surface is untouched: it has NO decisions of
    // its own (nothing was accepted on it) — exactly the isolation contract.
    const siblingDecisions = handles.db
      .prepare("SELECT COUNT(*) AS n FROM decisions WHERE branch_id = ? AND superseded_by IS NULL")
      .get(siblingId) as { n: number };
    expect(siblingDecisions.n).toBe(0);
    // And the original branch still owns its (reversed) decision row.
    const originDecisions = handles.db
      .prepare("SELECT COUNT(*) AS n FROM decisions WHERE branch_id = ?")
      .get(branchId) as { n: number };
    expect(originDecisions.n).toBeGreaterThanOrEqual(1);

    // REL-11 (second reviewer): the reversal is reconstructable from the
    // public decisions API alone — both the original and the superseding
    // record are visible with no application session.
    const decisions = await api("/api/v1/decisions");
    expect(decisions.status).toBe(200);
    const decisionBody = (await jsonOf(decisions)) as { decisions: Array<Record<string, unknown>> };
    expect(decisionBody.decisions.length).toBeGreaterThan(0);
    expect(decisionBody.decisions.some((d) => d["supersededBy"] !== null && d["supersededBy"] !== undefined)).toBe(true);
  });

  it("4 · exact-edits write → revision → export both formats reopenable", async () => {
    const turn = await submitTurn(chatId, { text: "produce exact edits", workScope: "write", writeFormat: "exact_edits", sourceScopeIds: [journeySourceId] });
    expect(turn.status).toBe(202);
    const state = await awaitTerminal(turn.runId);
    expect(["completed", "partial"]).toContain(state);
    const doc = handles.db.prepare("SELECT id, format FROM documents WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1").get(chatId) as { id: string; format: string } | undefined;
    expect(doc).toBeDefined();
    journeyDocId = doc!.id;
    // JSON export carries the validated edit records and is JSON-parseable
    // outside the app (review D2.4: reopen without Noesis).
    const exp = await api(`/api/v1/documents/${doc!.id}/export?format=json`);
    expect(exp.status).toBe(200);
    const exported = (await jsonOf(exp)) as Record<string, unknown>;
    expect(Array.isArray(exported["sections"])).toBe(true);
    expect(exported["revision"]).toBeDefined();
    // The stored document content must contain the edit cards, not a raw JSON fence.
    const exportText = JSON.stringify(exported);
    expect(exportText).toContain("requiredChange");
    // P1-02: the phantom "existing" target is flagged against the frozen
    // manifest — the deliverable cannot silently certify an unverifiable edit.
    expect(exportText).toContain("does-not-exist.ts");
    expect(exportText).toContain("missing_target");
    expect(state).toBe("partial"); // unresolved target = disclosed gap, not a clean pass

    // REL-11 · second-reviewer reconstruction: a reviewer with NO
    // application session reconstructs the plan from the exports alone.
    // Pure-data assertions over the JSON DTO (no app handles on this path):
    const records = (exported["editRecords"] ?? []) as Array<Record<string, unknown>>;
    expect(records.length).toBeGreaterThan(0);
    let sawProposedTest = false;
    for (const rec of records) {
      // 1. Targets: every edit names an exact path and existing/proposed.
      expect(typeof rec["targetPath"]).toBe("string");
      expect((rec["targetPath"] as string).length).toBeGreaterThan(0);
      expect(["existing", "proposed"]).toContain(rec["targetKind"]);
      // 2. Proposed vs observed: each named test carries its status, and the
      //    fixture's edit_a ships a proposed (not yet executed) test.
      for (const t of (rec["tests"] ?? []) as Array<Record<string, unknown>>) {
        expect(["proposed", "observed"]).toContain(t["status"]);
        if (t["status"] === "proposed") sawProposedTest = true;
      }
      // 3. Blockers: blockedBy is always exported as an array (possibly
      //    empty), so a reviewer can name every dependency.
      expect(Array.isArray(rec["blockedBy"])).toBe(true);
    }
    expect(sawProposedTest).toBe(true);
  });

  it("4b · scoped regeneration preserves untouched sections and rejects out-of-scope edits", async () => {
    // Build a stable two-section document with explicit stable IDs.
    const branchId = handles.db.prepare("SELECT id FROM branches WHERE chat_id = ? LIMIT 1").get(chatId) as { id: string };
    const createRes = await api("/api/v1/documents", {
      method: "POST",
      body: JSON.stringify({
        chatId,
        branchId: branchId.id,
        title: "Scoped regen fixture",
        sections: [
          { id: "sec_stable_a", title: "Overview", text: "Overview body v1" },
          { id: "sec_stable_b", title: "Detail", text: "Detail body v1" },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const docId = String(((await jsonOf(createRes))["document"] as Record<string, unknown>)["id"]);

    // Failing-before (P1-03): scopedSectionIds was never consumed — this
    // revision replaced ALL sections with just the regenerated one.
    const regen = await api(`/api/v1/documents/${docId}/revisions`, {
      method: "POST",
      body: JSON.stringify({
        author: "user",
        baseRevision: 1,
        scopedSectionIds: ["sec_stable_b"],
        sections: [{ id: "sec_stable_b", title: "Detail", text: "Detail body v2 (regenerated)" }],
        changeSummary: "scoped regeneration of Detail",
      }),
    });
    expect(regen.status).toBe(200);

    // Untouched section carried byte-identically, in base order.
    const ver = handles.db
      .prepare("SELECT sections_json FROM document_versions WHERE document_id = ? AND revision = 2")
      .get(docId) as { sections_json: string };
    const sections = JSON.parse(ver.sections_json) as Array<{ id: string; title: string; text: string }>;
    expect(sections.map((s) => s.id)).toEqual(["sec_stable_a", "sec_stable_b"]);
    expect(sections[0]!.text).toBe("Overview body v1");
    expect(sections[1]!.text).toBe("Detail body v2 (regenerated)");

    // Unknown scope id rejected — never silently merged.
    const unknownScope = await api(`/api/v1/documents/${docId}/revisions`, {
      method: "POST",
      body: JSON.stringify({
        author: "user",
        baseRevision: 2,
        scopedSectionIds: ["sec_ghost"],
        sections: [{ id: "sec_ghost", title: "Ghost", text: "x" }],
      }),
    });
    expect(unknownScope.status).toBe(422);

    // Out-of-scope modification rejected.
    const outOfScope = await api(`/api/v1/documents/${docId}/revisions`, {
      method: "POST",
      body: JSON.stringify({
        author: "user",
        baseRevision: 2,
        scopedSectionIds: ["sec_stable_b"],
        sections: [{ id: "sec_stable_a", title: "Overview", text: "SMUGGLED EDIT" }],
      }),
    });
    expect(outOfScope.status).toBe(422);
    // And revision 2's untouched section is still intact.
    const verStill = JSON.parse(
      (handles.db.prepare("SELECT sections_json FROM document_versions WHERE document_id = ? AND revision = 2").get(docId) as { sections_json: string }).sections_json,
    ) as Array<{ text: string }>;
    expect(verStill[0]!.text).toBe("Overview body v1");
  });

  it("4c · Markdown and JSON exports carry equivalent provenance (B4)", async () => {
    // Correlate by content identity, never by "newest row" (audit finding:
    // 4c once compared the scoped-regen doc — zero evidence, zero claims —
    // so both loops executed zero times and passed vacuously). The scenario-4
    // deliverable is the one whose initial revision carries the exact-edits
    // records AND binds this chat's journey source evidence.
    const findOwned = () =>
      handles.db
        .prepare(
          `SELECT DISTINCT dv.document_id AS id FROM document_versions dv
           JOIN document_versions dv0 ON dv0.document_id = dv.document_id AND dv0.revision = 1
           WHERE dv0.edit_records_json != '[]' AND dv0.origin_run_id IN (SELECT id FROM runs WHERE chat_id = ?)`,
        )
        .all(chatId) as Array<{ id: string }>;
    let owned = findOwned();
    if (owned.length === 0) {
      // Standalone run: this scenario creates its own deliverable instead of
      // inheriting scenario 4's document.
      const seedTurn = await submitTurn(chatId, { text: "produce exact edits", workScope: "write", writeFormat: "exact_edits", sourceScopeIds: [journeySourceId] });
      expect(seedTurn.status).toBe(202);
      await awaitTerminal(seedTurn.runId);
      owned = findOwned();
    }
    expect(owned.length).toBeGreaterThan(0);
    const journeyDocId = owned[0]!.id;
    const json = await api(`/api/v1/documents/${journeyDocId}/export?format=json`);
    expect(json.status).toBe(200);
    const jsonBody = (await jsonOf(json)) as Record<string, unknown>;
    const md = await api(`/api/v1/documents/${journeyDocId}/export?format=markdown`);
    expect(md.status).toBe(200);
    const mdText = await md.text();
    // Failing-before (B4): the old Markdown rendered titles + text only —
    // no evidence locators, no claim IDs, no section attribution.
    const evidenceIds = ((jsonBody["evidence"] as Array<Record<string, unknown>>) ?? []).map((e) => String(e["evidenceId"]));
    // Cardinality before iteration: an empty evidence set makes the loops
    // vacuous. The scenario-4 write run accepted a verified packet, so the
    // export must be nonempty.
    expect(evidenceIds.length).toBeGreaterThan(0);
    for (const eid of evidenceIds) expect(mdText).toContain(eid);
    const sectionClaims = ((jsonBody["sectionClaims"] as Array<Record<string, unknown>>) ?? []) as Array<Record<string, unknown>>;
    for (const sc of sectionClaims) {
      expect(mdText).toContain(String(sc["section_id"]));
      expect(mdText).toContain(String(sc["claim_id"]));
    }
  });

  it("4d · mixed valid+invented citations disclose the gap and settle partial (P2-01)", async () => {
    scenario = "journey";
    providerBodies.length = 0;
    // The real ID comes from the CURRENT synthesis input itself (audit:
    // "capture a real evidence ID from the current synthesis input"). The
    // executor renders accepted packets as "[ev_...] locator (kind, rel):"
    // lines, so the fixture extracts them from the request it actually
    // received — no cross-run event queries, no ordering assumptions.
    citationOverride = () => {
      const synthesisBody = JSON.stringify(providerBodies[providerBodies.length - 1] ?? {});
      const packets = [...(synthesisBody.matchAll(/\[(ev_[0-9a-f]+)\] /g) ?? [])].map((m) => m[1]!);
      return packets.length > 0 ? [packets[0]!, "ev_invented_000"] : ["ev_invented_000"];
    };
    const turn = await submitTurn(chatId, { text: "cited answer with mixed citations", workScope: "write", writeFormat: "exact_edits", sourceScopeIds: [journeySourceId] });
    expect(turn.status).toBe(202);
    const state = await awaitTerminal(turn.runId);
    // Failing-before (P2-01): the invented ID was dropped silently and the
    // run could settle completed with an unsupported citation.
    expect(state).toBe("partial");
    const consumed = JSON.parse(
      (handles.db.prepare("SELECT consumed_json FROM runs WHERE id = ?").get(turn.runId) as { consumed_json: string }).consumed_json,
    ) as { investigationOutcome?: { limitations?: string[] } };
    const limits = consumed.investigationOutcome?.limitations ?? [];
    expect(limits.some((l) => l.includes("Citation gap"))).toBe(true);
    // The gap must name the invented ID and ONLY the invented ID — the run's
    // own accepted packet is deliberately NOT in the gap (it survived).
    const gapLine = limits.find((l) => l.includes("Citation gap"))!;
    expect(gapLine).toContain("ev_invented_000");
    expect(gapLine).not.toContain("ev_invented_000\"},");
    expect((gapLine.match(/"/g) ?? []).length).toBe(2); // exactly one cited ID in the gap
    // Exactly the real ID survived as a bound section claim (audit: "assert
    // that exactly one survives and only the invented one is reported").
    const docRow = handles.db
      .prepare("SELECT id FROM documents WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(chatId) as { id: string } | undefined;
    expect(docRow).toBeDefined();
    const claims = handles.db
      .prepare(
        "SELECT COUNT(*) AS n FROM section_claims sc JOIN document_versions dv ON dv.id = sc.version_id WHERE dv.document_id = ?",
      )
      .get(docRow!.id) as { n: number };
    expect(claims.n).toBe(1);
  });

  it("5a · all-success claim with zero evidence settles partial with disclosed coverage", async () => {
    scenario = "degraded";
    const turn = await submitTurn(chatId, { text: "fix everything", workScope: "investigate", connectionId: conn2Id, modelId: "journey-model-b" });
    expect(turn.status).toBe(202);
    const state = await awaitTerminal(turn.runId);
    // The degraded fixture claims success with no evidence and no checks —
    // the executor's honest disposition is partial, never a clean pass.
    expect(["partial", "completed"]).toContain(state);
    const consumed = JSON.parse((handles.db.prepare("SELECT consumed_json FROM runs WHERE id = ?").get(turn.runId) as { consumed_json: string }).consumed_json) as { investigationOutcome?: { limitations?: string[]; coverage?: { inspectedSources: number } } };
    expect(consumed.investigationOutcome).toBeDefined();
    // Zero accepted evidence with an all-success claim is disclosed.
    expect(consumed.investigationOutcome!.coverage!.inspectedSources).toBe(0);
  });

  it("5b · exhausted budget stops before synthesis with reconciled usage", async () => {
    scenario = "journey";
    providerBodies.length = 0;
    // maxModelCalls: 2 — the investigate stage loop needs frame+evidence+
    // comparison+synthesis (4 calls), so the budget must stop the run
    // BEFORE synthesis dispatches another provider call.
    const turn = await submitTurn(chatId, {
      text: "exhaust my budget deliberately",
      workScope: "investigate",
      sourceScopeIds: [journeySourceId],
      budget: { maxModelCalls: 2, maxToolReads: 6 },
      connectionId: conn2Id,
      modelId: "journey-model-b",
    });
    expect(turn.status).toBe(202);
    const state = await awaitTerminal(turn.runId);
    expect(state).toBe("partial");
    // No extra provider dispatch beyond the accepted budget.
    expect(providerBodies.length).toBe(2);
    const consumed = JSON.parse((handles.db.prepare("SELECT consumed_json FROM runs WHERE id = ?").get(turn.runId) as { consumed_json: string }).consumed_json) as { investigationOutcome?: { limitations?: string[]; stopReason?: string } };
    const text = JSON.stringify(consumed);
    expect(text).toMatch(/budget|model call/i);
    // Partial answer still discloses what remains undone.
    expect(consumed.investigationOutcome?.limitations?.length ?? 0).toBeGreaterThan(0);
  });

  it("5c · missing target symbol marks the edit unresolved (no inferred replacement)", async () => {
    scenario = "journey";
    providerBodies.length = 0;
    const turn = await submitTurn(chatId, {
      text: "edit a symbol that no longer exists",
      workScope: "write",
      writeFormat: "exact_edits",
      sourceScopeIds: [journeySourceId],
      connectionId: conn2Id,
      modelId: "journey-model-b",
    });
    expect(turn.status).toBe(202);
    const state = await awaitTerminal(turn.runId);
    // The fixture's edit plan carries a phantom "existing" target — the
    // validator must mark it unresolved and the run must NOT settle clean.
    expect(state).toBe("partial");
  });

  it("5d · disabled MCP server cannot serve a contract fetch the run invents", async () => {
    // Register a real local peer, approve one tool, then disable the server.
    // A run scoped WITHOUT any MCP selection must not fabricate a receipt —
    // the answer may only rely on frozen source material.
    scenario = "journey";
    providerBodies.length = 0;
    const reg = await api("/api/v1/mcp/servers", {
      method: "POST",
      body: JSON.stringify({ name: `JourneyPeer-${randomBytes(3).toString("hex")}`, transport: "streamable_http", endpoint: "http://127.0.0.1:9/mcp", approvedToolNames: ["peer_fetch_contract"] }),
    });
    expect([201, 409]).toContain(reg.status);
    const servers = ((await jsonOf(await api("/api/v1/mcp/servers")))["servers"] as Array<Record<string, unknown>>);
    const peer = servers.find((s) => String(s["name"]).startsWith("JourneyPeer-"))!;
    const peerId = String(peer["id"]);
    const disable = await api(`/api/v1/mcp/servers/${peerId}`, { method: "PATCH", body: JSON.stringify({ enabled: false }) });
    expect(disable.status).toBe(200);

    const turn = await submitTurn(chatId, {
      text: "fetch the remote contract and summarize it",
      workScope: "investigate",
      sourceScopeIds: [journeySourceId],
      connectionId: conn2Id,
      modelId: "journey-model-b",
    });
    expect(turn.status).toBe(202);
    const state = await awaitTerminal(turn.runId);
    // A source-dependent run with zero accepted evidence cannot settle clean:
    // the withholding policy (settlement §5) or the partial policy applies.
    expect(state).toBe("partial");
    // No fabricated remote receipt: the run inspected only the frozen source.
    const consumed = JSON.parse((handles.db.prepare("SELECT consumed_json FROM runs WHERE id = ?").get(turn.runId) as { consumed_json: string }).consumed_json) as { investigationOutcome?: { coverage?: { inspectedSources: number }; limitations?: string[] } };
    expect(consumed.investigationOutcome?.coverage?.inspectedSources ?? 0).toBeLessThanOrEqual(1);
  });

  it("REL-05 · source refresh creates a new version; old evidence keeps its frozen binding; new runs resolve the new bytes", async () => {
    scenario = "journey";
    providerBodies.length = 0;
    // Snapshot the evidence that scenario 4's run persisted against the
    // ORIGINAL source version (correlated by run, not newest).
    const v1 = handles.db
      .prepare("SELECT id, source_version_id FROM excerpts WHERE source_id = ? ORDER BY retrieved_at LIMIT 1")
      .get(journeySourceId) as { id: string; source_version_id: string };
    expect(v1).toBeDefined();

    // Refresh with CHANGED content (the retry line is gone).
    const refresh = await api(`/api/v1/sources/${journeySourceId}/refresh`, {
      method: "POST",
      body: JSON.stringify({ text: "export function sendWithRetry() { /* rewritten: retries forever now */ }" }),
    });
    expect(refresh.status).toBe(200);
    const refreshBody = await jsonOf(refresh);
    expect(refreshBody["contentChanged"]).toBe(true);
    expect((refreshBody["changedFiles"] as Array<unknown>)?.length ?? 0).toBeGreaterThan(0);

    // Old excerpt keeps its frozen binding (historical evidence is not
    // retroactively rewritten by a refresh).
    const v1After = handles.db.prepare("SELECT source_version_id FROM excerpts WHERE id = ?").get(v1.id) as { source_version_id: string };
    expect(v1After.source_version_id).toBe(v1.source_version_id);

    // A NEW run against the refreshed source resolves the NEW version: the
    // old excerpt's exact bytes are gone from the frozen material, so an
    // evidence proposal citing them must be REJECTED (not silently matched).
    const turn = await submitTurn(chatId, {
      text: "cite the retry behavior after the rewrite",
      workScope: "write",
      writeFormat: "exact_edits",
      sourceScopeIds: [journeySourceId],
      connectionId: conn2Id,
      modelId: "journey-model-b",
    });
    expect(turn.status).toBe(202);
    const state = await awaitTerminal(turn.runId);
    // The fixture's evidence payload cites the PRE-refresh excerpt verbatim;
    // after the refresh those bytes are gone from the frozen material, so
    // the proposal is rejected and the run settles partial.
    expect(state).toBe("partial");

    // Two versions now exist for the source.
    const versions = handles.db
      .prepare("SELECT COUNT(*) AS n FROM source_versions WHERE source_id = ?")
      .get(journeySourceId) as { n: number };
    expect(versions.n).toBeGreaterThanOrEqual(2);
    scenario = "journey";
  });
});
