import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { buildServer, type ServerHandles } from "../../apps/server/src/main.js";
import { RunWorker } from "../../apps/server/src/worker.js";

/**
 * Scheduled occurrences must produce a REAL transcript turn: the prompt as
 * a user message, the model's answer in the bound assistant message, and
 * branches.head_message_id advanced — "Open chat" previously showed an
 * empty conversation because execute-turn finalized into run.id, which
 * matches no message row.
 */
describe("scheduled occurrence produces a complete transcript turn", () => {
  let tmpDir: string;
  let handles: ServerHandles;
  let peer: Server;
  let base = "";
  let cookie = "";

  const api = async (path: string, body?: unknown, method = body ? "POST" : "GET") => {
    const res = await fetch(`${base}/api/v1${path}`, {
      method,
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return res;
  };
  const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "noesis-sched-"));
    writeFileSync(join(tmpDir, "key"), randomBytes(32).toString("hex"), { mode: 0o600 });
    peer = createServer(async (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "scheduled-answer" }, finish_reason: "stop" }], usage: { prompt_tokens: 15, completion_tokens: 3 } })}\n\ndata: [DONE]\n\n`,
      );
    });
    await new Promise<void>((r) => peer.listen(0, "127.0.0.1", r));
    handles = await buildServer({
      dataDir: join(tmpDir, "data"),
      masterKeyPath: join(tmpDir, "key"),
      host: "127.0.0.1",
      port: 0,
      logLevel: "silent",
    });
    base = await handles.app.listen({ host: "127.0.0.1", port: 0 });
    const secret = readFileSync(join(tmpDir, "data", "setup-secret"), "utf8").trim();
    await api("/bootstrap", { setupSecret: secret, password: "sched-owner-password" });
    cookie = (await api("/login", { password: "sched-owner-password" })).headers.get("set-cookie")?.split(";")[0] ?? "";
    await api("/connections", {
      kind: "chat_completions",
      name: "sched-fixture",
      modelIds: ["fixture"],
      defaultModelId: "fixture",
      baseUrl: `http://127.0.0.1:${(peer.address() as { port: number }).port}/v1`,
      apiKey: "sk-synthetic",
    });
  });

  afterAll(async () => {
    await handles.app.close();
    handles.db.close();
    peer.closeAllConnections();
    peer.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("occurrence run persists prompt + assistant reply and advances the branch head", { timeout: 120_000 }, async () => {
    const models = handles.db.prepare("SELECT id, connection_id FROM models WHERE model_id = 'fixture' LIMIT 1").get() as { id: string; connection_id: string };
    // startAt: now — the immediate /run trigger enqueues the occurrence
    // without waiting ~60s for the minute boundary.
    const created = await api("/automations", {
      name: "reply-persistence",
      cron: "* * * * *",
      timezone: "UTC",
      startAt: new Date(Date.now() - 1_000).toISOString(),
      frozenInput: {
        text: "Summarize the schedule",
        modelRefId: models.id,
        workScope: "chat",
      },
    });
    expect(created.status).toBe(201);
    const schedule = (await json(created)).schedule as Record<string, unknown>;
    const now = await api(`/automations/${String(schedule.id)}/run`, {});
    expect(now.status).toBe(202);

    const worker = new RunWorker(
      { db: handles.db, sources: handles.sources, mcp: handles.mcp, vault: handles.vault, blobs: handles.blobs },
      { pollMs: 50, leaseMs: 4000 },
    );
    worker.start();
    try {
      // Occurrence lands ~60s out; pollMs 50 claims + executes within ~2s.
      const deadline = Date.now() + 75_000;
      let runRow: Record<string, unknown> | null = null;
      while (Date.now() < deadline) {
        const hist = await api(`/automations/${String(schedule.id)}/history`);
        const rows = ((await json(hist)).runs ?? []) as Array<Record<string, unknown>>;
        const done = rows.find((r) => r.state === "completed" || r.state === "partial" || r.state === "failed");
        if (done) {
          const runId = done.runId as string | null;
          if (runId) {
            runRow = handles.db.prepare("SELECT * FROM runs WHERE id = ?").get(runId) as Record<string, unknown>;
          }
          break;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      if (!runRow) {
        const jobs = handles.db.prepare("SELECT id, state, scheduled_for, error FROM scheduled_job_runs ORDER BY created_at DESC LIMIT 3").all();
        const runs = handles.db.prepare("SELECT id, state, error FROM runs ORDER BY created_at DESC LIMIT 3").all();
        console.error("DEBUG occurrences:", JSON.stringify(jobs));
        console.error("DEBUG runs:", JSON.stringify(runs));
      }
      expect(runRow).not.toBeNull();
      const runId = String(runRow!["id"]);
      // The reply was written into the BOUND assistant message, not lost.
      expect(runRow!["assistant_message_id"]).toBeTruthy();
      const assistant = handles.db
        .prepare("SELECT content, status FROM messages WHERE id = ?")
        .get(String(runRow!["assistant_message_id"])) as { content: string; status: string };
      expect(assistant.content).toContain("scheduled-answer");
      expect(assistant.status).toBe("complete");
      // The prompt is a real user message on the branch, anchored under it.
      const userMsg = handles.db
        .prepare("SELECT content FROM messages WHERE id = ?")
        .get(String(runRow!["parent_message_id"])) as { content: string };
      expect(userMsg.content).toBe("Summarize the schedule");
      // Branch head advanced to the assistant reply — "Open chat" shows the turn.
      const branch = handles.db
        .prepare("SELECT head_message_id FROM branches WHERE id = ?")
        .get(String(runRow!["branch_id"])) as { head_message_id: string | null };
      expect(branch.head_message_id).toBe(String(runRow!["assistant_message_id"]));
      // §behavioral (review test table, Automations): the occurrence run
      // carries its own frozen policy snapshot, resolved at THIS occurrence's
      // acceptance boundary. This schedule omitted behavioralProfile, so the
      // snapshot reflects the owner default (inherited, not explicit).
      const occFrozen = JSON.parse(String(runRow!["frozen_input_json"])) as {
        behavioralPolicy?: { profileId: string; explicitlySelected: boolean; policyText: string; contentDigest: string } | null;
      };
      expect(occFrozen.behavioralPolicy).toBeDefined();
      expect(occFrozen.behavioralPolicy!.explicitlySelected).toBe(false);
      expect(occFrozen.behavioralPolicy!.policyText.length).toBeGreaterThan(0);
      expect(occFrozen.behavioralPolicy!.contentDigest).toMatch(/^[0-9a-f]{64}$/);
      // Full transcript view returns both messages.
      const chatId = String(runRow!["chat_id"]);
      const view = await json(await api(`/chats/${chatId}`));
      const contents = ((view.messages ?? []) as Array<Record<string, unknown>>).map((m) => String(m.content));
      expect(contents).toContain("Summarize the schedule");
      expect(contents.some((c) => c.includes("scheduled-answer"))).toBe(true);
      void runId;
    } finally {
      await worker.stopAndDrain();
    }
  });

  it("rejects a cost cap without a currency and accepts the paired form", async () => {
    const models = handles.db.prepare("SELECT id FROM models WHERE model_id = 'fixture' LIMIT 1").get() as { id: string };
    const base = { name: "cap-currency", cron: "0 9 * * *", timezone: "UTC", frozenInput: { text: "t", modelRefId: models.id, workScope: "chat" } };
    // Amount without currency: the schedule could never dispatch (dispatch
    // refuses to aggregate unlike values) — refuse at creation instead.
    const missing = await api("/automations", { ...base, maxCostAmount: 500 });
    expect(missing.status).toBe(400);
    const missing2 = await api("/automations", { ...base, maxCostCurrency: "USD" });
    expect(missing2.status).toBe(400);
    const ok = await api("/automations", { ...base, maxCostAmount: 500, maxCostCurrency: "USD" });
    expect(ok.status).toBe(201);
    const schedule = (await json(ok)).schedule as Record<string, unknown>;
    expect(schedule.maxCostAmount).toBe(500);
    expect(schedule.maxCostCurrency).toBe("USD");
    // Clearing both together is allowed; clearing one is not.
    const cleared = await api(`/automations/${String(schedule.id)}`, { maxCostAmount: null, maxCostCurrency: null }, "PATCH");
    expect(cleared.status).toBe(200);
    const half = await api(`/automations/${String(schedule.id)}`, { maxCostAmount: 10 }, "PATCH");
    expect(half.status).toBe(400);
  });
});
