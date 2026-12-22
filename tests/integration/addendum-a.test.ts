import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The server issues a one-time setup secret into its data dir at startup. */
function issuedSetupSecret(dataDir: string): string {
  return readFileSync(join(dataDir, "setup-secret"), "utf8").trim();
}


let handles: ServerHandles;
let baseUrl: string;
let cookie = "";

beforeAll(async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "noesis-adda-"));
  const bootstrapDataDir = join(tmpDir, "data");
  const masterKeyPath = join(tmpDir, "master.key");
  writeFileSync(masterKeyPath, "addendum-a-master-key-32-characters!");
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
    body: JSON.stringify({ setupSecret: issuedSetupSecret(bootstrapDataDir), password: "strong-password-123" }),
  });
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
});

afterAll(async () => {
  await handles?.app.close();
  handles?.db.close();
});

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body != null) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

async function json(res: Response): Promise<any> {
  return res.json();
}

describe("A: provider presets and model catalog", () => {
  it("serves the provider preset catalog with local and hosted entries", async () => {
    const res = await api("/api/v1/provider-presets");
    expect(res.status).toBe(200);
    const body = await json(res);
    const ids = body.presets.map((p: { id: string }) => p.id);
    for (const expected of ["openai", "anthropic", "google", "openrouter", "ollama", "lmstudio", "vllm", "llamacpp", "custom"]) {
      expect(ids).toContain(expected);
    }
    // No gateway presets: every preset is a direct provider endpoint, and
    // both FreeInference destinations are first-class with their official
    // HTTPS base URLs and required keys.
    expect(ids.some((id: string) => id.includes("18769"))).toBe(false);
    expect(ids.slice(0, 6)).toEqual([
      "freeinference", "freeinference-staging", "opencode-go", "openrouter", "nvidia-nim", "longcat",
    ]);
    const fi = body.presets.find((p: { id: string }) => p.id === "freeinference");
    const fis = body.presets.find((p: { id: string }) => p.id === "freeinference-staging");
    expect(fi).toMatchObject({
      label: "FreeInference", kind: "chat_completions", baseUrl: "https://freeinference.org/v1", requiresKey: true, local: false,
    });
    expect(fis).toMatchObject({
      label: "FreeInference Staging", kind: "chat_completions", baseUrl: "https://staging.freeinference.org/v1", requiresKey: true, local: false,
    });
    expect(body.presets[5]).toMatchObject({
      label: "LongCat", kind: "responses", baseUrl: "https://api.longcat.chat/openai/v1", requiresKey: true, local: false,
    });
    expect(new Set(ids).size).toBe(ids.length);
    const ollama = body.presets.find((p: { id: string }) => p.id === "ollama");
    expect(ollama.local).toBe(true);
    expect(ollama.requiresKey).toBe(false);
  });

  it("persists a default model and catalog; turn without explicit model uses the default", async () => {
    const conn = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({ name: "cat-a", kind: "chat_completions", baseUrl: "http://127.0.0.1:9" }),
    });
    const id = (await json(conn)).connection.id;

    const save = await api(`/api/v1/connections/${id}/models`, {
      method: "POST",
      body: JSON.stringify({ modelIds: ["model-a", "model-b"], defaultModelId: "model-a" }),
    });
    expect(save.status).toBe(200);
    expect((await json(save)).defaultModelId).toBe("model-a");

    const connDetail = (await json(await api("/api/v1/connections"))).connections.find((c: { id: string }) => c.id === id);
    expect(connDetail.default_model_id).toBe("model-a");

    // Turn without connectionId/modelId resolves the default, not a literal.
    const chat = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({}) });
    const chatId = (await json(chat)).chat.id;
    const turn = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "hello", workScope: "chat", idempotencyKey: "adda-default-1" }),
    });
    expect(turn.status).toBe(202);
    const runId = (await json(turn)).runId;
    const run = (await json(await api(`/api/v1/runs/${runId}`))).run;
    expect((run.connection_id ?? run.connectionId)).toBe(id);
    expect((run.model_id ?? run.modelId)).toBe("model-a");
  });

  it("rejects a default model outside the catalog", async () => {
    const conn = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({ name: "cat-b", kind: "chat_completions", baseUrl: "http://127.0.0.1:9" }),
    });
    const id = (await json(conn)).connection.id;
    const save = await api(`/api/v1/connections/${id}/models`, {
      method: "POST",
      body: JSON.stringify({ modelIds: ["m1"], defaultModelId: "not-in-list" }),
    });
    expect(save.status).toBe(400);
  });

  it("connection test populates the model catalog from a live listing", async () => {
    // Use the controlled provider endpoint fixture pattern: spin one inline.
    const { createServer } = await import("node:http");
    const server = createServer((req, res) => {
      if (req.url?.includes("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "ctrl-model-1" }, { id: "ctrl-model-2" }] }));
      } else {
        res.writeHead(404); res.end();
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const conn = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({ name: "cat-c", kind: "chat_completions", baseUrl: `http://127.0.0.1:${port}` }),
    });
    const id = (await json(conn)).connection.id;
    const test = await api("/api/v1/connections/test", {
      method: "POST",
      body: JSON.stringify({ connectionId: id }),
    });
    const body = await json(test);
    expect(body.ok).toBe(true);
    expect(body.inferenceTested).toBe(false);
    expect(body.models).toEqual(["ctrl-model-1", "ctrl-model-2"]);

    const models = (await json(await api("/api/v1/models"))).models as Array<{ connection_id: string; model_id: string }>;
    const mine = models.filter((m) => m.connection_id === id).map((m) => m.model_id);
    expect(mine).toContain("ctrl-model-1");
    expect(mine).toContain("ctrl-model-2");
    server.close();
  });

  it("turn against a connection with no default and no explicit model is 422", async () => {
    const conn = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({ name: "cat-d", kind: "chat_completions", baseUrl: "http://127.0.0.1:9" }),
    });
    const id = (await json(conn)).connection.id;
    const chat = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({}) });
    const chatId = (await json(chat)).chat.id;
    const turn = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "hello", workScope: "chat", connectionId: id, idempotencyKey: "adda-nodefault-1" }),
    });
    expect(turn.status).toBe(422);
    const body = await json(turn);
    expect(body.error?.code).toBe("unprocessable");
    expect(Array.isArray(body.error?.details?.models)).toBe(true);
  });
});
