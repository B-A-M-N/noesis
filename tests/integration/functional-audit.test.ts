import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID, randomBytes } from "node:crypto";
import { buildServer, type ServerHandles } from "../../apps/server/src/main.js";

/**
 * Functional-architecture audit (b6f5f1e) regressions. Each test guards one
 * probe finding at the API/worker boundary with synthetic fixtures only.
 */

describe("functional audit b6f5f1e: acceptance, delivery, holds, effort, handoff", () => {
  let tmpDir: string;
  let handles: ServerHandles;
  let peer: Server;
  let base = "";
  let cookie = "";
  const captured: Array<{ path: string; body: Record<string, unknown> }> = [];

  const api = async (path: string, body?: unknown, method = body ? "POST" : "GET") => {
    const res = await fetch(`${base}/api/v1${path}`, {
      method,
      headers: body ? { cookie, "content-type": "application/json" } : { cookie },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!cookie && res.headers.get("set-cookie")) cookie = res.headers.get("set-cookie")!.split(";")[0]!;
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "noesis-audit2-"));
    writeFileSync(join(tmpDir, "key"), randomBytes(32).toString("hex"), { mode: 0o600 });
    peer = createServer(async (req, res) => {
      let b = "";
      for await (const chunk of req) b += chunk;
      captured.push({ path: req.url ?? "", body: b ? JSON.parse(b) : {} });
      // The hold scenario needs an answer WITHOUT usage (unpriced hold);
      // named /hold-* paths omit it, everything else reports usage.
      const usageless = (req.url ?? "").includes("/hold-");
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "answer" }, finish_reason: "stop" }], ...(usageless ? {} : { usage: { prompt_tokens: 23, completion_tokens: 5 } }) })}\n\ndata: [DONE]\n\n`,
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
    await api("/bootstrap", { setupSecret: secret, password: "audit-owner-password" });
  });

  afterAll(async () => {
    await handles.app.close();
    handles.db.close();
    peer.closeAllConnections();
    peer.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const waitTerminal = async (runId: string, timeoutMs = 10_000): Promise<string> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const row = handles.db.prepare("SELECT state, finished_at FROM runs WHERE id = ?").get(runId) as
        | { state: string; finished_at: string | null }
        | undefined;
      if (row?.finished_at) return row.state;
      if (Date.now() > deadline) throw new Error(`run ${runId} did not settle: ${row?.state}`);
      await new Promise((r) => setTimeout(r, 40));
    }
  };

  const link = async (name: string) => {
    const { json } = await api("/connections", {
      kind: "chat_completions",
      name,
      modelIds: ["fixture"],
      defaultModelId: "fixture",
      baseUrl: `http://127.0.0.1:${(peer.address() as { port: number }).port}/${name}`,
      apiKey: "synthetic",
    });
    return (json as { connection: { id: string } }).connection.id;
  };

  const newChat = async (title: string) => {
    const { json } = await api("/chats", { title });
    return (json as { chat: { id: string; active_branch_id: string } }).chat;
  };

  const send = async (chat: { id: string; active_branch_id: string }, connectionId: string, extra: Record<string, unknown> = {}) => {
    const { status, json } = await api(`/chats/${chat.id}/turns`, {
      branchId: chat.active_branch_id,
      text: "ordinary question",
      connectionId,
      modelId: "fixture",
      idempotencyKey: `aud2-${chat.id}-${randomUUID()}`,
      ...extra,
    });
    return { status, runId: (json as { runId?: string }).runId, json };
  };

  it("numeric usage cap reads back as a number, not [redacted]", async () => {
    expect((await api("/settings", { usageCapTokensPerDay: 888888 }, "PUT")).status).toBe(200);
    const { json } = await api("/settings");
    const settings = json.settings as Record<string, unknown>;
    expect(settings.usageCapTokensPerDay).toBe(888888);
  });

  it("saved defaultDetail reaches the resolved turn settings when omitted", async () => {
    expect((await api("/settings", { defaultDetail: "brief" }, "PUT")).status).toBe(200);
    const conn = await link("detail-alpha");
    const chat = await newChat("detail-default");
    handles.worker.stopAndDrain();
    const { runId } = await send(chat, conn);
    expect(runId).toBeTruthy();
    const frozen = JSON.parse(
      (handles.db.prepare("SELECT frozen_input_json FROM runs WHERE id = ?").get(runId!) as { frozen_input_json: string }).frozen_input_json,
    ) as { detail?: string };
    expect(frozen.detail).toBe("brief");
    await api("/settings", { defaultDetail: null }, "PUT");
    handles.worker.start();
  });

  it("a pin added after acceptance stays out of the queued prompt; accepted instruction stays", async () => {
    expect((await api("/settings", { personalInstructions: "AUDIT_ACCEPTED_MARK" }, "PUT")).status).toBe(200);
    const conn = await link("freeze-alpha");
    const chat = await newChat("freeze");
    handles.worker.stopAndDrain();
    const { runId } = await send(chat, conn);
    expect((await api("/pins", { scope: "branch", scopeId: chat.active_branch_id, text: "AUDIT_LATE_PIN" })).status).toBe(201);
    expect((await api("/settings", { personalInstructions: "AUDIT_LATER_MARK" }, "PUT")).status).toBe(200);
    handles.worker.start();
    expect(await waitTerminal(runId!)).toBe("completed");
    const wire = JSON.stringify(captured.at(-1)?.body ?? {});
    expect(wire).toContain("AUDIT_ACCEPTED_MARK");
    expect(wire).not.toContain("AUDIT_LATE_PIN");
    expect(wire).not.toContain("AUDIT_LATER_MARK");
    await api("/settings", { personalInstructions: null }, "PUT");
  });

  it("unsettled predecessor blocks a same-branch successor with the active run id", async () => {
    const conn = await link("serial-alpha");
    const chat = await newChat("serial");
    handles.worker.stopAndDrain();
    const first = await send(chat, conn, { text: "First question" });
    expect(first.status).toBe(202);
    const second = await send(chat, conn, { text: "FOLLOWUP_QUESTION", expectedHeadMessageId: (first.json as { messageId?: string }).messageId ?? null });
    // Queued (unclaimed) predecessor: the successor must 409 with activeRunId.
    expect(second.status).toBe(409);
    expect((second.json.error as { details?: { activeRunId?: string } }).details?.activeRunId).toBe(first.runId);
    // Settle the parked run and restart so later tests are independent.
    handles.db
      .prepare("UPDATE runs SET state = 'completed', finished_at = ? WHERE id = ? AND state NOT IN ('completed','partial','failed','cancelled')")
      .run(new Date().toISOString(), first.runId!);
    handles.worker.start();
  });

  it("deleting a conversation preserves its unpriced hold against the daily cap", async () => {
    try {
    // §behavioral: accepted turns carry the core-doctrine policy block in
    // system context (~350 estimated input tokens) — the cap absorbs that
    // real on-the-wire input. 450 was calibrated for a doctrine-free prompt.
    expect((await api("/settings", { usageCapTokensPerDay: 1100 }, "PUT")).status).toBe(200);
    const conn = await link("hold-alpha");
    const original = await newChat("hold-original");
    const first = await send(original, conn, { maxOutputTokens: 256 });
    expect(await waitTerminal(first.runId!)).toBe("completed");
    const holdsBefore = handles.db.prepare("SELECT count(*) n FROM usage_ledger WHERE state = 'hold'").get() as { n: number };
    expect(holdsBefore.n).toBeGreaterThan(0);
    expect((await api(`/chats/${original.id}`, undefined, "DELETE")).status).toBe(200);
    const holdsAfter = handles.db.prepare("SELECT count(*) n FROM usage_ledger WHERE state = 'hold'").get() as { n: number };
    expect(holdsAfter.n).toBe(holdsBefore.n);
    captured.length = 0;
    const next = await newChat("hold-after");
    const second = await send(next, conn, { maxOutputTokens: 256 });
    expect(await waitTerminal(second.runId!)).toBe("partial");
    // The hold survives: the next request cannot reach the transport.
    expect(captured.length).toBe(0);
    } finally {
      expect((await api("/settings", { usageCapTokensPerDay: null }, "PUT")).status).toBe(200);
    }
  });

  it("unverified Auto claims no native effort level", async () => {
    const conn = await link("effort-alpha");
    const chat = await newChat("effort-auto");
    const { runId } = await send(chat, conn);
    expect(await waitTerminal(runId!)).toBe("completed");
    const assistant = JSON.parse(
      (handles.db.prepare("SELECT settings_json FROM messages WHERE id = (SELECT assistant_message_id FROM runs WHERE id = ?)").get(runId) as { settings_json: string })
        .settings_json,
    ) as { effort?: string | null };
    expect(assistant.effort ?? null).toBeNull();
  });

  it("resolved output target and wire max_tokens agree", async () => {
    const { status } = await api(`/connections/${await link("wire-alpha")}/models`, {
      modelIds: ["fixture"],
      capabilities: [{ modelId: "fixture", maxOutputTokens: 16384, contextTokens: 32000, reasoning: { kind: "enum", levels: ["low", "medium", "high"] } }],
    });
    expect(status).toBe(200);
    const conn = (await api("/connections").then((r) => r.json as { connections: Array<{ id: string; name: string }> })).connections.find((c) => c.name === "wire-alpha")!.id;
    const chat = await newChat("wire-agree");
    const { runId } = await send(chat, conn, { effort: "high" });
    expect(await waitTerminal(runId!)).toBe("completed");
    const wire = captured.at(-1)!.body as { max_tokens?: number; reasoning_effort?: string };
    expect(wire.reasoning_effort).toBe("high");
    const frozenInput = JSON.parse(
      (handles.db.prepare("SELECT frozen_input_json FROM runs WHERE id = ?").get(runId!) as { frozen_input_json: string }).frozen_input_json,
    ) as { effortSelection?: { responseTokens?: number; wireMaxOutputTokens?: number } };
    const frozenEffort = frozenInput.effortSelection;
    // Sprint-1 Edit 0.1: elevated effort EXPANDS the total output ceiling.
    // The wire carries the resolved TOTAL (wireMaxOutputTokens = visible
    // target + reasoning budget, clamped to the model allowance), which is
    // strictly larger than the visible target on a high-effort turn.
    expect(wire.max_tokens).toBe(frozenEffort?.wireMaxOutputTokens);
    expect(wire.max_tokens).toBeGreaterThan(frozenEffort?.responseTokens ?? 0);
  });

  it("deleted source refuses reads and stops queued use", async () => {
    const conn = await link("src-alpha");
    const chat = await newChat("source-lifecycle");
    const form = new FormData();
    form.append("file", new Blob(["AUDIT_TEMP_NOTE"], { type: "text/plain" }), "note.txt");
    const up = await fetch(`${base}/api/v1/sources/upload?chatId=${chat.id}`, { method: "POST", headers: { cookie }, body: form });
    expect(up.status).toBe(201);
    const file = (await up.json()) as { source: { id: string } };
    const path = `/sources/${file.source.id}`;
    expect((await api(path)).status).toBe(200);
    handles.worker.stopAndDrain();
    const queued = await send(chat, conn, { sourceScopeIds: [file.source.id] });
    expect(queued.status).toBe(202);
    expect((await api(path, undefined, "DELETE")).status).toBe(200);
    expect((await api(path)).status).toBe(404);
    handles.worker.start();
    expect(await waitTerminal(queued.runId!)).toBe("failed");
    expect(JSON.stringify(captured.at(-1)?.body ?? {})).not.toContain("AUDIT_TEMP_NOTE");
  });

  it("PATCH /prompt-presets/:id edits a saved prompt (owner-scoped) and 404s on foreign/missing rows", async () => {
    const created = await api("/prompt-presets", { name: "PATCH_TEST", content: "original text" });
    expect(created.status).toBe(201);
    const id = String((created.json as Record<string, unknown>)["preset"] ? (created.json as { preset: { id: string } }).preset.id : (created.json as { id: string }).id);
    const patched = await api(`/prompt-presets/${id}`, { name: "PATCH_TEST_2", content: "revised text" }, "PATCH");
    expect(patched.status).toBe(200);
    const listed = await api("/prompt-presets");
    const found = (listed.json as { presets: Array<{ id: string; name: string; content: string }> }).presets.find((p) => p.id === id);
    expect(found?.name).toBe("PATCH_TEST_2");
    expect(found?.content).toBe("revised text");
    expect((await api(`/prompt-presets/${id}`, { name: "x", content: "y" }, "DELETE")).status).toBe(200);
    expect((await api(`/prompt-presets/${id}`, { name: "nope", content: "nope" }, "PATCH")).status).toBe(404);
  });

  it("PATCH /prompt-presets/:id rejects requests with no owner session (ownership boundary)", async () => {
    // Single-owner instance: the only reachable foreign-identity vector is
    // an unauthenticated caller. The SQL owner predicate (AND user_id = ?)
    // makes a row owned by another user invisible to this update even if
    // the instance later gains multiple owners; this pins the 401 path.
    const created = await api("/prompt-presets", { name: "OWN_TEST", content: "owned" });
    expect(created.status).toBe(201);
    const id = String((created.json as { preset: { id: string } }).preset.id);
    const anon = await fetch(`${base}/api/v1/prompt-presets/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "hijacked", content: "hijacked" }),
    });
    expect(anon.status).toBe(401);
    const listed = await api("/prompt-presets");
    const found = (listed.json as { presets: Array<{ id: string; name: string }> }).presets.find((p) => p.id === id);
    expect(found?.name).toBe("OWN_TEST"); // untouched
    expect((await api(`/prompt-presets/${id}`, null, "DELETE").then((r) => r.status))).toBe(200);
  });

  it("PATCH /pins/:id edits a pin's text and 404s on missing rows", async () => {
    const chat = await newChat("pin-patch");
    const created = await api("/pins", { scope: "chat", scopeId: chat.id, text: "original pin" });
    expect(created.status).toBe(201);
    const pinPath = "/pins";
    const all = await api(pinPath);
    const pin = (all.json as { pins: Array<{ id: string; text: string }> }).pins.find((p) => p.text === "original pin");
    expect(pin).toBeTruthy();
    const patched = await api(`/pins/${pin!.id}`, { text: "revised pin" }, "PATCH");
    expect(patched.status).toBe(200);
    const after = await api(pinPath);
    const updated = (after.json as { pins: Array<{ id: string; text: string }> }).pins.find((p) => p.id === pin!.id);
    expect(updated?.text).toBe("revised pin");
    expect((await api(`/pins/${pin!.id}`, { text: "gone" }, "DELETE")).status).toBe(200);
    expect((await api(`/pins/${pin!.id}`, { text: "nope" }, "PATCH")).status).toBe(404);
  });
});
