import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server as HttpServer } from "node:http";
import { randomUUID, createHash } from "node:crypto";

/**
 * Daily-use §3: persistent Default reasoning.
 * - one canonical store: PUT /settings defaultEffort writes the scoped user
 *   preference (effort_preferences), GET returns one normalized defaultEffort;
 * - a legacy settings.default_effort value is honored only when no canonical
 *   preference (including a recorded clear) supersedes it;
 * - compare falls back to chat/model/owner preferences per side;
 * - restart, repeat writes and unrelated updates never resurrect old values.
 */

let handles: ServerHandles;
let baseUrl: string;
let cookie = "";
let prov: HttpServer;
let provPort = 0;
const wireBodies: string[] = [];
let dir = "";

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "noesis-default-reasoning-"));
  const masterKeyPath = join(dir, "master.key");
  writeFileSync(masterKeyPath, "default-reasoning-master-key-32-char!!");
  prov = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      wireBodies.push(raw);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })}\n\n` +
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      );
    });
  });
  await new Promise<void>((r) => prov.listen(0, "127.0.0.1", () => r()));
  provPort = (prov.address() as { port: number }).port;
  handles = await buildServer({ dataDir: join(dir, "data"), masterKeyPath, host: "127.0.0.1", port: 0, logLevel: "silent" });
  await handles.app.listen({ host: "127.0.0.1", port: 0 });
  const address = handles.app.server.address();
  baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  const secret = readFileSync(join(dir, "data", "setup-secret"), "utf8").trim();
  const boot = await fetch(`${baseUrl}/api/v1/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ setupSecret: secret, password: "correct horse battery staple" }),
  });
  cookie = boot.headers.get("set-cookie")?.split(";")[0] ?? "";
});

afterAll(async () => {
  await handles?.app.close();
  handles?.db.close();
  prov.close();
  rmSync(dir, { recursive: true, force: true });
});

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body != null) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

async function json(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

async function makeConnection(name: string): Promise<{ connectionId: string; modelRefId: string }> {
  const conn = (await json(await api("/api/v1/connections", {
    method: "POST",
    body: JSON.stringify({ name, kind: "chat_completions", baseUrl: `http://127.0.0.1:${provPort}/v1`, modelIds: ["shared-model"], defaultModelId: "shared-model" }),
  }))) as { connection: { id: string } };
  const saved = (await json(await api(`/api/v1/connections/${conn.connection.id}/models`, {
    method: "POST",
    body: JSON.stringify({ modelIds: ["shared-model"], defaultModelId: "shared-model" }),
  }))) as { models: Array<{ id: string }> };
  return { connectionId: conn.connection.id, modelRefId: saved.models[0]!.id };
}

async function newChat(title: string): Promise<string> {
  const c = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title }) }))) as { chat: { id: string } };
  return c.chat.id;
}

async function sendTurn(chatId: string, connectionId: string, modelRefId: string, key: string, extra: Record<string, unknown> = {}): Promise<{ reasoningEffort: string | null }> {
  wireBodies.length = 0;
  const res = await api(`/api/v1/chats/${chatId}/turns`, {
    method: "POST",
    body: JSON.stringify({ text: `turn ${key}`, workScope: "chat", connectionId, modelRefId, idempotencyKey: key, ...extra }),
  });
  expect(res.status).toBe(202);
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 50));
    const run = handles.db.prepare("SELECT state FROM runs WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1").get(chatId) as { state: string };
    if (run.state !== "queued" && run.state !== "running") break;
  }
  const hit = wireBodies.find((b) => b.includes("reasoning_effort"));
  return { reasoningEffort: hit ? ((JSON.parse(hit) as { reasoning_effort?: string }).reasoning_effort ?? null) : null };
}

async function waitCompare(parentMessageId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await api("/api/v1/compare", { method: "POST", body: JSON.stringify({ parentMessageId, idempotencyKey: randomUUID(), ...body }) });
  const payload = (await json(res)) as { runs?: Array<{ runId: string }>; ok?: boolean; message?: string };
  if (payload.runs) {
    for (const r of payload.runs) {
      for (let i = 0; i < 160; i++) {
        await new Promise((r2) => setTimeout(r2, 50));
        const row = handles.db.prepare("SELECT state FROM runs WHERE id = ?").get(r.runId) as { state: string };
        if (row.state !== "queued" && row.state !== "running") break;
      }
    }
  }
  return payload;
}

describe("persistent default reasoning", () => {
  it("PUT /settings writes the canonical user-scope preference; GET normalizes; clear is recorded; repeat writes keep one row", async () => {
    const put = await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ defaultEffort: "high" }) });
    expect(put.status).toBe(200);
    let get = (await json(await api("/api/v1/settings"))) as { settings: Record<string, unknown> };
    expect(get.settings["defaultEffort"]).toBe("high");
    let rows = handles.db.prepare("SELECT effort FROM effort_preferences WHERE scope = 'user' ORDER BY updated_at").all() as Array<{ effort: string }>;
    expect(rows.length).toBe(1);
    expect(rows[0]!.effort).toBe("high");

    // Repeat write replaces, never accumulates.
    await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ defaultEffort: "low" }) });
    rows = handles.db.prepare("SELECT effort FROM effort_preferences WHERE scope = 'user' ORDER BY updated_at").all() as Array<{ effort: string }>;
    expect(rows.length).toBe(1);
    expect(rows[0]!.effort).toBe("low");

    // Unrelated settings update must not resurrect or drop the preference.
    await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ theme: "light" }) });
    get = (await json(await api("/api/v1/settings"))) as { settings: Record<string, unknown> };
    expect(get.settings["defaultEffort"]).toBe("low");

    // Clear (null) is authoritative: GET returns null, row removed, legacy stays cleared.
    await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ defaultEffort: null }) });
    get = (await json(await api("/api/v1/settings"))) as { settings: Record<string, unknown> };
    expect(get.settings["defaultEffort"]).toBeNull();
    rows = handles.db.prepare("SELECT effort FROM effort_preferences WHERE scope = 'user'").all() as Array<{ effort: string }>;
    expect(rows.length).toBe(0);
  });

  it("legacy-only settings.default_effort is honored until a canonical preference or clear exists", async () => {
    // Seed the legacy column directly (pre-upgrade state).
    const userId = (handles.db.prepare("SELECT id FROM users LIMIT 1").get() as { id: string }).id;
    handles.db.prepare("UPDATE settings SET default_effort = 'medium' WHERE user_id = ?").run(userId);
    let get = (await json(await api("/api/v1/settings"))) as { settings: Record<string, unknown> };
    expect(get.settings["defaultEffort"]).toBe("medium");
    // Canonical write supersedes it.
    await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ defaultEffort: "high" }) });
    get = (await json(await api("/api/v1/settings"))) as { settings: Record<string, unknown> };
    expect(get.settings["defaultEffort"]).toBe("high");
    // Clear removes the canonical preference; the recorded clear wins over the stale legacy value.
    await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ defaultEffort: null }) });
    get = (await json(await api("/api/v1/settings"))) as { settings: Record<string, unknown> };
    expect(get.settings["defaultEffort"]).toBeNull();
  });

  it("restart with a legacy-only default: fresh login sees it in Settings and the provider request carries it", async () => {
    const userId = (handles.db.prepare("SELECT id FROM users LIMIT 1").get() as { id: string }).id;
    handles.db.prepare("DELETE FROM effort_preferences WHERE user_id = ? AND scope = 'user'").run(userId);
    handles.db.prepare("UPDATE settings SET default_effort = 'medium' WHERE user_id = ?").run(userId);
    // Actual server restart — page reload is not equivalent (the shared
    // reader must fold the legacy column in a fresh process, and the client
    // must re-login from scratch).
    await handles.app.close();
    handles.db.close();
    handles = await buildServer({ dataDir: join(dir, "data"), masterKeyPath: join(dir, "master.key"), host: "127.0.0.1", port: 0, logLevel: "silent" });
    await handles.app.listen({ host: "127.0.0.1", port: 0 });
    const address = handles.app.server.address();
    baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    cookie = "";
    const auth = await api("/api/v1/login", { method: "POST", body: JSON.stringify({ password: "correct horse battery staple" }) });
    expect(auth.status).toBe(200);
    cookie = auth.headers.get("set-cookie")?.split(";")[0] ?? "";
    const get = (await json(await api("/api/v1/settings"))) as { settings: Record<string, unknown> };
    expect(get.settings["defaultEffort"]).toBe("medium");
    const a = await makeConnection("restart-legacy");
    wireBodies.length = 0;
    await sendTurn(await newChat("restart-legacy-turn"), a.connectionId, a.modelRefId, randomUUID());
    // Destination identity: this test's own provider fixture is the only one
    // bound to these connections, so any wire hit is this dispatch.
    expect(wireBodies.length).toBe(1);
    const sent = JSON.parse(wireBodies[0]!) as { reasoning_effort?: string; model?: string };
    expect(sent.reasoning_effort).toBe("medium");
    expect(sent.model).toBe("shared-model");
  });

  it("cross-route clear: PUT /effort-preference {scope:'user',effort:null} clears what PUT /settings wrote", async () => {
    await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ defaultEffort: "high" }) });
    let get = (await json(await api("/api/v1/settings"))) as { settings: Record<string, unknown> };
    expect(get.settings["defaultEffort"]).toBe("high");
    const put = await api("/api/v1/effort-preference", { method: "PUT", body: JSON.stringify({ scope: "user", effort: null }) });
    expect(put.status).toBe(200);
    get = (await json(await api("/api/v1/settings"))) as { settings: Record<string, unknown> };
    expect(get.settings["defaultEffort"]).toBeNull();
    // And the reverse: a later PUT /settings set is visible via the same reader.
    await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ defaultEffort: "low" }) });
    get = (await json(await api("/api/v1/settings"))) as { settings: Record<string, unknown> };
    expect(get.settings["defaultEffort"]).toBe("low");
    await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ defaultEffort: null }) });
  });

  it("turn resolution order: override > chat > model > owner default > auto; Off is explicit", async () => {
    const a = await makeConnection("reasoning-A");
    const b = await makeConnection("reasoning-B");
    const chatId = await newChat("reasoning-order");
    // Owner default High.
    await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ defaultEffort: "high" }) });
    expect((await sendTurn(chatId, a.connectionId, a.modelRefId, "order-key-1")).reasoningEffort).toBe("high");
    // Model-scoped (exact connection+model) overrides owner default for A only.
    await api("/api/v1/effort-preference", { method: "PUT", body: JSON.stringify({ scope: "model", connectionId: a.connectionId, modelId: "shared-model", effort: "low" }) });
    expect((await sendTurn(chatId, a.connectionId, a.modelRefId, "order-key-2")).reasoningEffort).toBe("low");
    // Equal model name on connection B keeps the owner default (isolation).
    expect((await sendTurn(chatId, b.connectionId, b.modelRefId, "order-key-3")).reasoningEffort).toBe("high");
    // Chat-scoped overrides model scope.
    await api("/api/v1/effort-preference", { method: "PUT", body: JSON.stringify({ scope: "chat", chatId, effort: "medium" }) });
    expect((await sendTurn(chatId, a.connectionId, a.modelRefId, "order-key-4")).reasoningEffort).toBe("medium");
    // Explicit per-turn override beats everything. On an unverified model an
    // explicit Off sends NO reasoning parameter (never a fabricated wire
    // field) — distinct from the inherited 'high' turns above, and the
    // composer override (not the preference chain) drove it.
    expect((await sendTurn(chatId, a.connectionId, a.modelRefId, "order-key-5", { effort: "off" })).reasoningEffort).toBeNull();
    // Clearing chat falls back to model scope.
    await api("/api/v1/effort-preference", { method: "PUT", body: JSON.stringify({ scope: "chat", chatId, effort: null }) });
    expect((await sendTurn(chatId, a.connectionId, a.modelRefId, "order-key-6")).reasoningEffort).toBe("low");
  });

  it("compare normalizes both model fields against each side's own connection and dispatches the raw ids", async () => {
    const a = await makeConnection("cmp-wire-A");
    const b = await makeConnection("cmp-wire-B");
    const chatId = await newChat("compare wire");
    const t = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "compare wire seed", workScope: "chat", connectionId: a.connectionId, modelRefId: a.modelRefId, idempotencyKey: "cmp-wire-seed" }),
    });
    expect(t.status).toBe(202);
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const run = handles.db.prepare("SELECT state FROM runs WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1").get(chatId) as { state: string };
      if (run.state !== "queued" && run.state !== "running") break;
    }
    const msgs = handles.db.prepare("SELECT id, role FROM messages WHERE chat_id = ? ORDER BY created_at").all(chatId) as Array<{ id: string; role: string }>;
    const userMsg = msgs.find((m) => m.role === "user")!;
    const branchId = (handles.db.prepare("SELECT id FROM branches WHERE chat_id = ? LIMIT 1").get(chatId) as { id: string }).id;

    // Opaque catalog references: the provider must see the RAW model id from
    // each side's OWN catalog row — never the internal reference, and both
    // sides of a shared model name are distinct rows.
    wireBodies.length = 0;
    const out = await waitCompare(userMsg.id, { branchId, text: "compare refs", connectionAId: a.connectionId, modelAId: a.modelRefId, connectionBId: b.connectionId, modelBId: b.modelRefId });
    expect(out["runs"]).toBeTruthy();
    const models = wireBodies.map((h) => (JSON.parse(h) as { model?: string }).model);
    expect(models).toEqual(["shared-model", "shared-model"]);

    // A reference from the WRONG connection is rejected before dispatch.
    wireBodies.length = 0;
    const wrong = await waitCompare(userMsg.id, { branchId, text: "compare wrong", connectionAId: a.connectionId, modelAId: a.modelRefId, connectionBId: b.connectionId, modelBId: a.modelRefId });
    expect(wrong["runs"]).toBeUndefined();
    expect(wireBodies.length).toBe(0);

    // Duplicate model names across connections stay scoped: a model-scoped
    // preference on connection B's row must not leak to connection A's.
    await api("/api/v1/effort-preference", { method: "PUT", body: JSON.stringify({ scope: "model", connectionId: b.connectionId, modelId: "shared-model", effort: "low" }) });
    await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ defaultEffort: "high" }) });
    wireBodies.length = 0;
    await waitCompare(userMsg.id, { branchId, text: "compare dup", connectionAId: a.connectionId, modelAId: a.modelRefId, connectionBId: b.connectionId, modelBId: b.modelRefId });
    const perSide = wireBodies.filter((x) => x.includes("reasoning_effort")).map((h) => (JSON.parse(h) as { reasoning_effort?: string }).reasoning_effort);
    expect(perSide).toEqual(["high", "low"]);

    // Raw model ids are also accepted as identity (UI path parity).
    wireBodies.length = 0;
    const raw = await waitCompare(userMsg.id, { branchId, text: "compare raw", connectionAId: a.connectionId, modelAId: "shared-model", connectionBId: b.connectionId, modelBId: "shared-model" });
    expect(raw["runs"]).toBeTruthy();
    const rawModels = wireBodies.map((h) => (JSON.parse(h) as { model?: string }).model);
    expect(rawModels).toEqual(["shared-model", "shared-model"]);
  });

  it("compare: BOTH sides persist the SAME frozen behavioral snapshot (one resolution, real lifecycle)", async () => {
    // Review P2 (acceptance audit): the previous cross-path test asserted a
    // synthetic shared object. This drives the REAL /compare endpoint and
    // compares the PERSISTED snapshots of both runs — by construction they
    // must be identical (one resolution before the per-side loop), and
    // explicitlySelected must reflect a real per-turn pick.
    await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ behavioralProfile: "evidence_first" }) });
    const a = await makeConnection("cmp-policy-A");
    const b = await makeConnection("cmp-policy-B");
    const chatId = await newChat("compare policy");
    const t = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "compare policy seed", workScope: "chat", connectionId: a.connectionId, modelRefId: a.modelRefId, idempotencyKey: "cmp-policy-seed" }),
    });
    expect(t.status).toBe(202);
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const run = handles.db.prepare("SELECT state FROM runs WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1").get(chatId) as { state: string };
      if (run.state !== "queued" && run.state !== "running") break;
    }
    const msgs = handles.db.prepare("SELECT id, role FROM messages WHERE chat_id = ? ORDER BY created_at").all(chatId) as Array<{ id: string; role: string }>;
    const userMsg = msgs.find((m) => m.role === "user")!;
    const branchId = (handles.db.prepare("SELECT id FROM branches WHERE chat_id = ? LIMIT 1").get(chatId) as { id: string }).id;

    // Explicit per-turn pick travels into BOTH sides:
    const out = await waitCompare(userMsg.id, {
      branchId,
      text: "compare policy",
      behavioralProfile: "adversarial_review",
      connectionAId: a.connectionId,
      modelAId: a.modelRefId,
      connectionBId: b.connectionId,
      modelBId: b.modelRefId,
    });
    expect(out["runs"]).toBeTruthy();
    const runIds = (out["runs"] as Array<{ runId: string }>).map((r) => r.runId);
    expect(runIds.length).toBe(2);
    const frozen = runIds.map((id) => {
      const row = handles.db.prepare("SELECT frozen_input_json FROM runs WHERE id = ?").get(id) as { frozen_input_json: string };
      const parsed = JSON.parse(row.frozen_input_json) as { behavioralPolicy?: { profileId: string; explicitlySelected: boolean; policyText: string; contentDigest: string } };
      expect(parsed.behavioralPolicy).toBeTruthy();
      expect(parsed.behavioralPolicy!.profileId).toBe("adversarial_review");
      expect(parsed.behavioralPolicy!.explicitlySelected).toBe(true);
      return parsed.behavioralPolicy!;
    });
    // Same profile, same selection provenance, same frozen bytes:
    expect(frozen[0]!.policyText).toBe(frozen[1]!.policyText);
    expect(frozen[0]!.contentDigest).toBe(frozen[1]!.contentDigest);
    // And the digests match the frozen texts (integrity holds at rest):
    expect(frozen[0]!.contentDigest).toBe(createHash("sha256").update(frozen[0]!.policyText).digest("hex"));

    // Inheritance: a compare WITHOUT a per-turn pick inherits the owner
    // default on both sides (explicitlySelected false):
    const out2 = await waitCompare(userMsg.id, {
      branchId,
      text: "compare policy inherit",
      connectionAId: a.connectionId,
      modelAId: a.modelRefId,
      connectionBId: b.connectionId,
      modelBId: b.modelRefId,
    });
    expect(out2["runs"]).toBeTruthy();
    const runIds2 = (out2["runs"] as Array<{ runId: string }>).map((r) => r.runId);
    const inherited = runIds2.map((id) => {
      const row = handles.db.prepare("SELECT frozen_input_json FROM runs WHERE id = ?").get(id) as { frozen_input_json: string };
      const parsed = JSON.parse(row.frozen_input_json) as { behavioralPolicy?: { profileId: string; explicitlySelected: boolean } };
      return parsed.behavioralPolicy!;
    });
    expect(inherited[0]!.profileId).toBe("evidence_first");
    expect(inherited[0]!.explicitlySelected).toBe(false);
    expect(inherited[0]!.profileId).toBe(inherited[1]!.profileId);
    expect(inherited[0]!.explicitlySelected).toBe(inherited[1]!.explicitlySelected);
    // Clean up the owner default for later tests.
    await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ behavioralProfile: "default" }) });
  });

  it("inherited incompatible preference degrades to supported Auto behavior; explicit still 422s; preference preserved", async () => {
    const a = await makeConnection("low-only");
    // Restrict the model to low only.
    handles.db.prepare("UPDATE models SET reasoning_json=? WHERE id=?").run(JSON.stringify({ kind: "enum", levels: ["low"] }), a.modelRefId);
    await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ defaultEffort: "high" }) });
    const chatId = await newChat("incompatible default");
    const send = (extra: Record<string, unknown>) =>
      api(`/api/v1/chats/${chatId}/turns`, { method: "POST", body: JSON.stringify({ text: "hello", workScope: "chat", connectionId: a.connectionId, modelRefId: a.modelRefId, idempotencyKey: randomUUID(), ...extra }) });
    // Explicit High still fails before dispatch.
    const explicit = await send({ effort: "high" });
    expect(explicit.status).toBe(422);
    // Inherited High (owner default) proceeds with the model's supported Auto behavior.
    wireBodies.length = 0;
    const inherited = await send({});
    expect(inherited.status).toBe(202);
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const run = handles.db.prepare("SELECT state FROM runs WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1").get(chatId) as { state: string };
      if (run.state !== "queued" && run.state !== "running") break;
    }
    expect(wireBodies.length).toBe(1);
    const wireEffort = (JSON.parse(wireBodies[0]!) as { reasoning_effort?: string }).reasoning_effort;
    expect(wireEffort).not.toBe("high");
    // The saved preference is untouched.
    const get = (await json(await api("/api/v1/settings"))) as { settings: Record<string, unknown> };
    expect(get.settings["defaultEffort"]).toBe("high");
  });

  it("compare uses stored preferences per side when no explicit effort is sent", async () => {
    const a = await makeConnection("compare-A");
    const b = await makeConnection("compare-B");
    const chatId = await newChat("compare-pref");
    const t = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "compare seed", workScope: "chat", connectionId: a.connectionId, modelRefId: a.modelRefId, idempotencyKey: "cmp-seed-key" }),
    });
    expect(t.status).toBe(202);
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const run = handles.db.prepare("SELECT state FROM runs WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1").get(chatId) as { state: string };
      if (run.state !== "queued" && run.state !== "running") break;
    }
    const msgs = handles.db.prepare("SELECT id, role FROM messages WHERE chat_id = ? ORDER BY created_at").all(chatId) as Array<{ id: string; role: string }>;
    const userMsg = msgs.find((m) => m.role === "user")!;
    const branchId = (handles.db.prepare("SELECT id FROM branches WHERE chat_id = ? LIMIT 1").get(chatId) as { id: string }).id;
    // Owner default High applies to both sides.
    await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ defaultEffort: "high" }) });
    wireBodies.length = 0;
    const out = await waitCompare(userMsg.id, { branchId, text: "compare!", connectionAId: a.connectionId, modelAId: a.modelRefId, connectionBId: b.connectionId, modelBId: b.modelRefId });
    if (!out["runs"]) throw new Error(`compare failed: ${JSON.stringify(out)}`);
    expect(out["runs"]).toBeTruthy();
    const hits = wireBodies.filter((x) => x.includes("reasoning_effort"));
    expect(hits.length).toBe(2);
    for (const h of hits) expect((JSON.parse(h) as { reasoning_effort?: string }).reasoning_effort).toBe("high");
    // Model-scoped low on side A only → unequal capabilities honored.
    await api("/api/v1/effort-preference", { method: "PUT", body: JSON.stringify({ scope: "model", connectionId: a.connectionId, modelId: "shared-model", effort: "low" }) });
    wireBodies.length = 0;
    await waitCompare(userMsg.id, { branchId, text: "compare again", connectionAId: a.connectionId, modelAId: a.modelRefId, connectionBId: b.connectionId, modelBId: b.modelRefId });
    const perSide = wireBodies.filter((x) => x.includes("reasoning_effort")).map((h) => (JSON.parse(h) as { reasoning_effort?: string }).reasoning_effort);
    expect(perSide).toContain("low");
    expect(perSide).toContain("high");
  });
});
