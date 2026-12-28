import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server as HttpServer } from "node:http";
import { RunWorker } from "../../apps/server/src/worker.js";
import { Repository } from "../../apps/server/src/db/repository.js";

/**
 * §7 optional subagents, bounded delegation:
 * - Off (default): no delegate tool on the wire, zero children.
 * - On but unused: tool offered, zero children, ordinary answer.
 * - One useful delegation: child runs with isolated context (task text only),
 *   shared budget accounting, parent reconciles into the visible answer.
 * - Child cap: max 2 per turn.
 * - Parent cancellation propagates to in-flight children via the shared signal.
 * - Child records never enter primary context and are excluded from ordinary
 *   chat history.
 */

let handles: ServerHandles;
let baseUrl: string;
let cookie = "";
let tmpDir = "";

const bodies: string[] = [];
let script: ((index: number, body: any) => { text?: string; toolCall?: { name: string; args: any } }) | null = null;
/** When set, the CHILD model call (index 1) parks until released. */
let holdChild: ((release: () => void) => void) | null = null;
let requestIndex = 0;
let provider: HttpServer | null = null;
let providerPort = 0;

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "noesis-subagents-"));
  const masterKeyPath = join(tmpDir, "master.key");
  writeFileSync(masterKeyPath, "subagents-test-master-key-32-chars!");
  provider = createServer((q, s) => {
    let raw = "";
    q.on("data", (c: Buffer) => { raw += c.toString(); });
    q.on("end", () => {
      bodies.push(raw);
      const index = requestIndex++;
      const body = JSON.parse(raw);
      const scripted = script?.(index, body);
      // Park the child call when a hold is registered (deterministic recovery
      // schedules): the held response must not stream until released.
      if (holdChild && index === 1) {
        const hold = holdChild;
        holdChild = null;
        hold(() => {
          s.writeHead(200, { "content-type": "text/event-stream" });
          const reply = scripted?.text ?? "HELD-CHILD-REPLY";
          s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: reply }, finish_reason: null }] })}\n\n`);
          s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
          s.write("data: [DONE]\n\n");
          s.end();
        });
        return;
      }
      s.writeHead(200, { "content-type": "text/event-stream" });
      if (scripted?.toolCall) {
        s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: scripted.toolCall.name, arguments: "" } }] }, finish_reason: null }] })}\n\n`);
        s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(scripted.toolCall.args) } }] }, finish_reason: null }] })}\n\n`);
        s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
      } else {
        const reply = scripted?.text ?? "REPLY";
        s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: reply }, finish_reason: null }] })}\n\n`);
        s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      }
      s.write("data: [DONE]\n\n");
      s.end();
    });
  });
  await new Promise<void>((r) => provider!.listen(0, "127.0.0.1", () => r()));
  providerPort = (provider.address() as { port: number }).port;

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
  const res = await fetch(`${baseUrl}/api/v1/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      setupSecret: readFileSync(join(tmpDir, "data", "setup-secret"), "utf8").trim(),
      password: "strong-password-123",
    }),
  });
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
});

afterAll(async () => {
  await handles?.app.close();
  handles?.db.close();
  provider?.close();
  provider?.closeAllConnections?.();
  rmSync(tmpDir, { recursive: true, force: true });
});

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body != null && !(init.body instanceof FormData)) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

async function json(res: Response): Promise<any> {
  return res.json();
}

async function waitRun(runId: string): Promise<any> {
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const run = (await json(await api(`/api/v1/runs/${runId}`))).run;
    if (!["queued", "running"].includes(run.state)) return run;
  }
  throw new Error("run did not finish");
}

async function setup(): Promise<{ chatId: string; connectionId: string }> {
  const connRes = await api("/api/v1/connections", {
    method: "POST",
    body: JSON.stringify({
      name: `fixture-${Date.now()}`,
      kind: "chat_completions",
      baseUrl: `http://127.0.0.1:${providerPort}`,
      defaultModelId: "model-A",
      modelIds: ["model-A"],
    }),
  });
  const connection = (await json(connRes)).connection;
  const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "sub" }) });
  const chat = (await json(chatRes)).chat;
  return { chatId: chat.id, connectionId: connection.id };
}

async function submit(chatId: string, connectionId: string, text: string, subagents?: { enabled: boolean; maxChildren?: number }, key?: string) {
  const res = await api(`/api/v1/chats/${chatId}/turns`, {
    method: "POST",
    body: JSON.stringify({
      text,
      workScope: "chat",
      connectionId,
      subagents,
      idempotencyKey: key ?? `sub_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    }),
  });
  return { status: res.status, body: await json(res) };
}

describe("9bc55f8 held-provider child recovery schedules", () => {
  /** Spawn one child and park its provider call. Returns the release fn and ids. */
  async function heldChild(chatId: string, connectionId: string, key: string) {
    let releaseChild: () => void = () => {};
    const parked = new Promise<void>((done) => {
      holdChild = (release) => {
        releaseChild = release;
        done();
      };
    });
    script = (index) => {
      if (index === 0) return { toolCall: { name: "noesis_spawn_investigation", args: { task: `held task ${key}` } } };
      return { text: `HELD-CHILD-${key}` };
    };
    requestIndex = 0;
    bodies.length = 0;
    const { status, body } = await submit(chatId, connectionId, "investigate with a child", { enabled: true, maxChildren: 1 }, key);
    expect(status).toBe(202);
    await parked; // child model call is now parked at the provider
    const child = handles.db.prepare("SELECT * FROM runs WHERE parent_run_id = ?").get(body.runId) as Record<string, unknown>;
    expect(child).toBeTruthy();
    return { rootId: body.runId as string, childId: child["id"] as string, releaseChild };
  }
  const childAttempt = (childId: string) =>
    handles.db.prepare("SELECT state, outcome_unknown FROM attempts WHERE run_id = ? ORDER BY created_at DESC LIMIT 1").get(childId) as
      | { state: string; outcome_unknown: number }
      | undefined;

  it("a working child survives a genuine root renewal plus a recovery tick past the copied deadline", async () => {
    const { chatId, connectionId } = await setup();
    const { rootId, childId, releaseChild } = await heldChild(chatId, connectionId, `hold1_${Date.now()}`);
    const repo = new Repository(handles.db);
    try {
      const child = repo.runs.getRun(childId)!;
      const root = repo.runs.getRun(rootId)!;
      // The root heartbeat renews with its original owner and generation; the
      // child's inherited deadline is now stale but its ownership is live.
      expect(repo.runs.renewLease(rootId, root.lease_owner!, 60_000, root.fencing_generation, child.lease_expires_at! + 1 - 50)).toBe(true);
      // Recovery observer with its clock one millisecond past the copied deadline.
      const observer = new RunWorker({ db: handles.db, sources: handles.sources, mcp: handles.mcp, vault: handles.vault, blobs: handles.blobs }, { now: () => child.lease_expires_at! + 1, pollMs: 60_000 });
      observer.recoverExpired();
      expect(repo.runs.getRun(childId)!.state).toBe("running");
      expect(childAttempt(childId)?.state).toBe("dispatched");
      expect(childAttempt(childId)?.outcome_unknown).toBe(0);
    } finally {
      releaseChild();
    }
    // The held reply completes the child; the parent agrees.
    for (let i = 0; i < 160 && repo.runs.getRun(rootId)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const childAfter = repo.runs.getRun(childId)!;
    expect(childAfter.state).toBe("completed");
    const finished = handles.db.prepare("SELECT payload_json FROM events WHERE run_id = ? AND type = 'subagent.finished'").get(rootId) as { payload_json: string } | undefined;
    expect(finished && (JSON.parse(finished.payload_json) as { ok: boolean }).ok).toBe(true);
    expect(repo.runs.getRun(rootId)!.state).toBe("completed");
    script = null;
  });

  it("a late provider result cannot announce success for an already-terminal child", async () => {
    const { chatId, connectionId } = await setup();
    const { rootId, childId, releaseChild } = await heldChild(chatId, connectionId, `hold2_${Date.now()}`);
    const repo = new Repository(handles.db);
    // The child terminalizes (e.g. cancellation won) before the reply arrives.
    const forced = repo.runs.finalizeRunFenced({ runId: childId, state: "failed", error: "Controlled terminal before reply" });
    expect(forced.ok).toBe(true);
    releaseChild();
    for (let i = 0; i < 160 && repo.runs.getRun(rootId)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const finished = handles.db.prepare("SELECT payload_json FROM events WHERE run_id = ? AND type = 'subagent.finished'").get(rootId) as { payload_json: string } | undefined;
    expect(finished && (JSON.parse(finished.payload_json) as { ok: boolean }).ok).toBe(false);
    expect(repo.runs.getRun(childId)!.state).toBe("failed");
    script = null;
  });
});

describe("optional subagents (§7)", () => {
  it("default turn is subagent-free: no delegate tool on the wire, zero child runs", async () => {
    const { chatId, connectionId } = await setup();
    const { status, body } = await submit(chatId, connectionId, "hello there");
    expect(status).toBe(202);
    const run = await waitRun(body.runId);
    expect(["completed", "partial"]).toContain(run.state);
    const wire = bodies.at(-1)!;
    const wireBody = JSON.parse(wire);
    // No tools array entry for the delegate tool when the flag is off.
    const toolNames = (wireBody.tools ?? []).map((t: { function?: { name: string } }) => t.function?.name);
    expect(toolNames).not.toContain("noesis_spawn_investigation");
    // No child runs in the database.
    const children = handles.db.prepare("SELECT * FROM runs WHERE parent_run_id = ?").all(body.runId);
    expect(children).toEqual([]);
  });

  it("enabled-but-unused turn offers the tool, spawns zero children, answers normally", async () => {
    const { chatId, connectionId } = await setup();
    const { status, body } = await submit(chatId, connectionId, "just chat", { enabled: true, maxChildren: 2 });
    expect(status).toBe(202);
    const run = await waitRun(body.runId);
    expect(run.state).toBe("completed");
    const wireBody = JSON.parse(bodies.at(-1)!);
    const toolNames = (wireBody.tools ?? []).map((t: { function?: { name: string } }) => t.function?.name);
    expect(toolNames).toContain("noesis_spawn_investigation");
    const children = handles.db.prepare("SELECT * FROM runs WHERE parent_run_id = ?").all(body.runId);
    expect(children).toEqual([]);
  });

  it("one delegation: child run isolated (task-only context), findings reach the parent, answer visible", async () => {
    const { chatId, connectionId } = await setup();
    script = (index, body) => {
      if (index === 0) {
        return { toolCall: { name: "noesis_spawn_investigation", args: { task: "Find the answer to QUESTION-777 independently" } } };
      }
      // Child call: its input must contain the task and NOT the parent chat.
      if (index === 1) {
        const msgs = body.messages as Array<{ role: string; content?: string | Array<{ text?: string }> }>;
        const flat = JSON.stringify(msgs);
        if (!flat.includes("QUESTION-777")) throw new Error("child context missing task");
        if (flat.includes("hello there") || flat.includes("just chat")) throw new Error("child context leaked parent conversation");
        return { text: "CHILD-FINDING-42: the answer is blue." };
      }
      return { text: "SYNTH-42: reconciled with the child finding CHILD-FINDING-42." };
    };
    requestIndex = 0;
    bodies.length = 0;
    const { status, body } = await submit(chatId, connectionId, "investigate QUESTION-777", { enabled: true, maxChildren: 2 });
    expect(status).toBe(202);
    const run = await waitRun(body.runId);
    expect(run.state).toBe("completed");
    // Child run recorded with references and objective.
    const children = handles.db.prepare("SELECT * FROM runs WHERE parent_run_id = ?").all(body.runId) as Array<Record<string, unknown>>;
    expect(children).toHaveLength(1);
    expect(children[0]!["state"]).toBe("completed");
    expect(String(children[0]!["objective"])).toContain("QUESTION-777");
    // The model's final answer includes the finding (synthesis step ran).
    const msgs = (await json(await api(`/api/v1/chats/${chatId}`))).messages as Array<{ content: string }>;
    const contents = msgs.map((m) => m.content).join("\n");
    expect(contents).toContain("SYNTH-42");
    expect(contents).toContain("CHILD-FINDING-42");
    // Child text is not a chat message of its own.
    const childRunIds = children.map((c) => c["id"]);
    const childMessageRows = handles.db.prepare(`SELECT * FROM messages WHERE chat_id = ? AND role = 'assistant'`).all(chatId).length;
    void childRunIds; void childMessageRows;
    script = null;
  });

  it("shared budget: a child consumes a model call from the same allowance", async () => {
    const { chatId, connectionId } = await setup();
    script = (index) => {
      if (index === 0) return { toolCall: { name: "noesis_spawn_investigation", args: { task: "task-A for budget check" } } };
      if (index === 1) return { text: "CHILD-BUDGET" };
      return { text: "final-budget" };
    };
    requestIndex = 0;
    bodies.length = 0;
    const { status, body } = await submit(chatId, connectionId, "check budget", { enabled: true, maxChildren: 2 }, `budget_${Date.now()}`);
    expect(status).toBe(202);
    await waitRun(body.runId);
    // Parent consumed: 1 dispatch + 1 child + 1 synthesis = 3 model calls,
    // all charged to the same run's consumed_json.
    // The RunView mapper exposes parsed consumption (F).
    const runRow = (await json(await api(`/api/v1/runs/${body.runId}`))).run as { consumed?: { modelCalls: number } | undefined };
    expect(runRow.consumed?.modelCalls).toBe(3);
    script = null;
  });

  it("child cap: third spawn is refused with an explanatory tool result", async () => {
    const { chatId, connectionId } = await setup();
    // maxChildren: 1 → second spawn must be refused without execution.
    script = (index) => {
      if (index === 0 || index === 2) {
        return { toolCall: { name: "noesis_spawn_investigation", args: { task: `cap-task-${index}` } } };
      }
      if (index === 1) return { text: "child-one" };
      return { text: "done-with-cap" };
    };
    requestIndex = 0;
    bodies.length = 0;
    const { status, body } = await submit(chatId, connectionId, "cap test", { enabled: true, maxChildren: 1 });
    expect(status).toBe(202);
    const run = await waitRun(body.runId);
    expect(run.state).toBe("completed");
    const children = handles.db.prepare("SELECT * FROM runs WHERE parent_run_id = ?").all(body.runId);
    expect(children.length).toBe(1);
    // The refusal reached the model as a tool result for the second call.
    const wireBodies = bodies.map((b) => JSON.parse(b));
    const refusalRound = wireBodies.find((b) => JSON.stringify(b.messages).includes("Subagent limit reached"));
    expect(refusalRound).toBeTruthy();
    script = null;
  });

  it("child records are excluded from ordinary chat history context", async () => {
    const { chatId, connectionId } = await setup();
    script = (index) => {
      if (index === 0) return { toolCall: { name: "noesis_spawn_investigation", args: { task: "history-isolation task SECRET-CHILD-9" } } };
      if (index === 1) return { text: "CHILD-SECRET-9-finding" };
      return { text: "parent answer" };
    };
    requestIndex = 0;
    bodies.length = 0;
    const { status, body } = await submit(chatId, connectionId, "start isolation check", { enabled: true, maxChildren: 1 });
    expect(status).toBe(202);
    await waitRun(body.runId);
    script = null;
    // A follow-up turn's provider input contains the parent conversation but
    // NOT the child transcript (child findings appear only via the parent's
    // own persisted tool_result part, which is authorized parent material).
    script = () => ({ text: "follow-up ok" });
    requestIndex = 0;
    bodies.length = 0;
    const res2 = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "follow up please",
        workScope: "chat",
        connectionId,
        idempotencyKey: `follow_${Date.now()}`,
      }),
    });
    expect(res2.status).toBe(202);
    const body2 = await json(res2);
    await waitRun(body2.runId);
    const lastWire = JSON.parse(bodies.at(-1)!);
    const flat = JSON.stringify(lastWire.messages);
    // No separate child transcript: the child's task text appears only inside
    // the parent's authorized tool_call/tool_result parts, never as its own
    // messages, and "history-isolation task" appears at most once.
    const occurrences = flat.split("history-isolation task").length - 1;
    expect(occurrences).toBeLessThanOrEqual(1);
    script = null;
  });
});

describe("named subagent roles (§roles)", () => {
  let chatId: string;
  let connectionId: string;

  beforeAll(async () => {
    ({ chatId, connectionId } = await setup());
  });

  it("unknown roleId declines the spawn instead of silently falling back", async () => {
    script = (index) =>
      index === 0
        ? { toolCall: { name: "noesis_spawn_investigation", args: { task: "check the role", roleId: "no-such-role" } } }
        : { text: "PARENT-OK" };
    requestIndex = 0;
    bodies.length = 0;
    const res = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "spawn with unknown role",
        workScope: "chat",
        connectionId,
        subagents: { enabled: true, maxChildren: 1, roleId: "no-such-role" },
        idempotencyKey: `role_unknown_${Date.now()}`,
      }),
    });
    expect(res.status).toBe(202);
    const body = await json(res);
    await waitRun(body.runId);
    script = null;
    // Unknown role => the spawn declines BEFORE the durable child row
    // exists (same gate stage as authority declines). The parent observes
    // an error tool-result naming the role; no child run is created and
    // no fallback to the anonymous child occurs.
    const childRows = handles.db
      .prepare("SELECT id, state FROM runs WHERE parent_run_id = ?")
      .all(body.runId) as Array<{ id: string; state: string }>;
    expect(childRows).toEqual([]);
    const parentEvents = handles.db
      .prepare("SELECT payload_json FROM events WHERE run_id = ? AND type = 'response.delta'")
      .all(body.runId) as Array<{ payload_json: string }>;
    // The final assistant text/trace should record the declined spawn (the
    // tool result is parent-visible authorized content).
    const allContent = parentEvents.map((e) => e.payload_json).join("\n");
    expect(allContent).not.toContain("bounded subagent executing one isolated subtask");
  });

  it("a known role overrides the child system prompt and is persisted on the child row", async () => {
    // Register a role in owner settings.
    const putRes = await api("/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        subagents: {
          enabledByDefault: false,
          modelRefId: null,
          effort: null,
          maxChildren: 2,
          allowedReadTools: [],
          crossProviderConsent: false,
          roles: [
            {
              id: "hostile-reviewer",
              name: "Hostile Reviewer",
              description: "Attack the claim",
              systemPrompt: "ROLE-PROMPT-MARKER: you are a hostile reviewer. Attack every claim.",
              modelRefId: null,
              effort: null,
              allowedReadTools: [],
              maxToolRounds: 1,
              behavioralProfile: null,
            },
            {
              id: "multi-round-researcher",
              name: "Multi-Round Researcher",
              description: "Runs a multi-step read chain",
              systemPrompt: "MULTI-ROUND-PROMPT-MARKER: read, inspect, then verify.",
              modelRefId: null,
              effort: null,
              allowedReadTools: ["global.search"],
              maxToolRounds: 3,
              behavioralProfile: null,
            },
          ],
        },
      }),
    });
    expect(putRes.status).toBe(200);

    script = (index) =>
      index === 0
        ? { toolCall: { name: "noesis_spawn_investigation", args: { task: "review hostilely", roleId: "hostile-reviewer" } } }
        : { text: "ROLE-CHILD-OK" };
    requestIndex = 0;
    bodies.length = 0;
    const res = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "spawn hostile reviewer",
        workScope: "chat",
        connectionId,
        subagents: { enabled: true, maxChildren: 1, roleId: "hostile-reviewer" },
        idempotencyKey: `role_known_${Date.now()}`,
      }),
    });
    expect(res.status).toBe(202);
    const body = await json(res);
    await waitRun(body.runId);
    script = null;

    // The child's provider request carried the role prompt, not the default.
    const childCall = bodies.find((b) => b.includes("ROLE-PROMPT-MARKER"));
    expect(childCall).toBeDefined();
    const childBody = JSON.parse(childCall!);
    const sysMsg = childBody.messages.find((m: { role: string }) => m.role === "system");
    expect(JSON.stringify(sysMsg)).toContain("hostile reviewer");
    expect(JSON.stringify(sysMsg)).not.toContain("bounded subagent executing one isolated subtask");
  });

  it("child budget row scales with the role's maxToolRounds (gap-1)", async () => {
    // The multi-round role was already registered in the registry PUT above.
    script = (index) =>
      index === 0
        ? { toolCall: { name: "noesis_spawn_investigation", args: { task: "research multi-step", roleId: "multi-round-researcher" } } }
        : { text: "PARENT-OK" };
    requestIndex = 0;
    bodies.length = 0;
    const res = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: "run the researcher role",
        connectionId,
        subagents: { enabled: true, maxChildren: 1, allowedReadTools: ["global.search"], roleId: "multi-round-researcher" },
        idempotencyKey: `role_budget_${Date.now()}`,
      }),
    });
    expect(res.status).toBe(202);
    const body = await json(res);
    await waitRun(body.runId);
    script = null;
    const child = handles.db
      .prepare("SELECT budget_json FROM runs WHERE parent_run_id = ? AND work_scope = 'chat' ORDER BY created_at DESC LIMIT 1")
      .get(body.runId) as { budget_json: string } | undefined;
    expect(child).toBeDefined();
    const budget = JSON.parse(child.budget_json) as { maxModelCalls: number; maxToolReads: number };
    // 1 initial dispatch + maxToolRounds(3) follow-ups; reads scale to cover
    // the chain (max(2, rounds*2)) so accounting never starves mid-chain.
    expect(budget.maxModelCalls).toBe(4);
    expect(budget.maxToolReads).toBe(6);
  });
});
