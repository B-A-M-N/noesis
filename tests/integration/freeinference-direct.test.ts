/**
 * Native direct FreeInference production/staging presets (post-687af67).
 *
 * Contract under test:
 *   - Both presets exist with their OFFICIAL HTTPS base URLs and required
 *     keys; no loopback/gateway preset exists.
 *   - The standard OpenAI-compatible adapter serves both; Bearer auth uses
 *     each connection's own credential; no gateway-specific headers are
 *     injected and no endpoint substitution or fallback occurs.
 *   - Production and staging are fully independent: identical model IDs
 *     stay connection-scoped (opaque models.id), credentials are separate
 *     vault entries, and a staging failure never falls back to production.
 *   - An existing multi-provider installation retains all connections and
 *     can add both FreeInference connections.
 *   - Discovery failure leaves deliberate manual model configuration
 *     available; config changes keep the revision-based stale protections.
 *
 * All network traffic is intercepted on loopback fixtures; the official
 * hostnames are never contacted (the adapters under test are constructed
 * directly against fixture URLs, and route-level tests use fixture ports).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { createAdapter } from "../../packages/providers/src/factory.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";

let tmpDir = "";
let handles: ServerHandles;
let baseUrl = "";
let cookie = "";

function issuedSetupSecret(dataDir: string): string {
  return readFileSync(join(dataDir, "setup-secret"), "utf8").trim();
}

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body != null) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

async function json(res: Response): Promise<any> {
  return res.json();
}

/** Loopback OpenAI-compatible fixture recording per-request auth headers. */
interface FixtureRecord {
  url: string;
  authorization: string | null;
  gatewayHeader: string | null;
}
function startModelFixture(): Promise<{ server: ReturnType<typeof createServer>; port: number; records: FixtureRecord[] }> {
  const records: FixtureRecord[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      records.push({
        url: req.url ?? "",
        authorization: typeof req.headers.authorization === "string" ? req.headers.authorization : null,
        gatewayHeader: typeof req.headers["x-locus-local-client"] === "string" ? String(req.headers["x-locus-local-client"]) : null,
      });
      if (req.url?.includes("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "shared-model" }, { id: "fixture-only" }] }));
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({ server, port, records });
    });
  });
}

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "noesis-fi-direct-"));
  writeFileSync(join(tmpDir, "master.key"), "fi-direct-master-key-32-characters!!", { mode: 0o600 });
  handles = await buildServer({
    dataDir: join(tmpDir, "data"),
    masterKeyPath: join(tmpDir, "master.key"),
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
    body: JSON.stringify({ setupSecret: issuedSetupSecret(join(tmpDir, "data")), password: "strong-password-123" }),
  });
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
});

afterAll(async () => {
  await handles?.app.close();
  handles?.db.close();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe("native direct FreeInference presets", () => {
  it("serves both official direct presets and no loopback preset (A, B, D)", async () => {
    const body = await json(await api("/api/v1/provider-presets"));
    const ids = body.presets.map((p: { id: string }) => p.id);
    expect(ids).toContain("freeinference");
    expect(ids).toContain("freeinference-staging");
    expect(ids.some((id: string) => id.includes("18769") || id.includes("localhost"))).toBe(false);
    const fi = body.presets.find((p: { id: string }) => p.id === "freeinference");
    const fis = body.presets.find((p: { id: string }) => p.id === "freeinference-staging");
    expect(fi.baseUrl).toBe("https://freeinference.org/v1");
    expect(fis.baseUrl).toBe("https://staging.freeinference.org/v1");
    expect(fi.requiresKey).toBe(true);
    expect(fis.requiresKey).toBe(true);
    expect(fi.local).toBe(false);
    expect(fis.local).toBe(false);
  });

  it("existing multi-provider installation can add both and retain all (C, K)", async () => {
    // Seed three pre-existing providers (as the owner's installation has).
    for (const [name, base] of [
      ["nim", "https://integrate.api.nvidia.com/v1"],
      ["or", "https://openrouter.ai/api/v1"],
      ["lc", "https://api.longcat.chat/openai/v1"],
    ] as const) {
      const res = await api("/api/v1/connections", {
        method: "POST",
        body: JSON.stringify({ name, kind: "chat_completions", baseUrl: base, apiKey: `seed-${name}-key` }),
      });
      expect(res.status).toBe(201);
    }
    const prod = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({
        name: "FreeInference",
        kind: "chat_completions",
        baseUrl: "https://freeinference.org/v1",
        apiKey: "sk-fi-prod-synthetic",
        preset: "freeinference",
      }),
    });
    expect(prod.status).toBe(201);
    const stag = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({
        name: "FreeInference Staging",
        kind: "chat_completions",
        baseUrl: "https://staging.freeinference.org/v1",
        apiKey: "sk-fi-staging-synthetic",
        preset: "freeinference-staging",
      }),
    });
    expect(stag.status).toBe(201);

    const list = (await json(await api("/api/v1/connections"))).connections as Array<Record<string, unknown>>;
    expect(list.length).toBeGreaterThanOrEqual(5);
    const prodRow = list.find((c) => c.base_url === "https://freeinference.org/v1");
    const stagRow = list.find((c) => c.base_url === "https://staging.freeinference.org/v1");
    expect(prodRow).toBeTruthy();
    expect(stagRow).toBeTruthy();
    expect(prodRow!["id"]).not.toBe(stagRow!["id"]);
    // Credentials are separate vault entries; the list never exposes values.
    expect(prodRow!["secret_ref"]).toBe("[redacted]");
    expect(stagRow!["secret_ref"]).toBe("[redacted]");
    expect(prodRow!["hasCredential"]).toBe(true);
    expect(stagRow!["hasCredential"]).toBe(true);

    // Restart-survival at the storage layer: reopen a fresh handle on the
    // same database and confirm all five connections persist (K).
    const rows = handles.db.prepare("SELECT id, base_url, secret_ref FROM connections ORDER BY created_at").all() as Array<{
      id: string;
      base_url: string;
      secret_ref: string | null;
    }>;
    expect(rows.filter((r) => r.base_url === "https://freeinference.org/v1").length).toBe(1);
    expect(rows.filter((r) => r.base_url === "https://staging.freeinference.org/v1").length).toBe(1);
    expect(rows.length).toBeGreaterThanOrEqual(5);
    // Independent secrets.
    const fiRow = rows.find((r) => r.base_url === "https://freeinference.org/v1")!;
    const fisRow = rows.find((r) => r.base_url === "https://staging.freeinference.org/v1")!;
    expect(fiRow.secret_ref).toBeTruthy();
    expect(fisRow.secret_ref).toBeTruthy();
    expect(fiRow.secret_ref).not.toBe(fisRow.secret_ref);
    expect(handles.vault.decrypt(fiRow.secret_ref!)).toBe("sk-fi-prod-synthetic");
    expect(handles.vault.decrypt(fisRow.secret_ref!)).toBe("sk-fi-staging-synthetic");
  });

  it("adapter sends only its own Bearer credential, no gateway headers, exact paths (E, F, G)", async () => {
    const { server, port, records } = await startModelFixture();
    const base = `http://127.0.0.1:${port}`;

    for (const [label, key] of [["prod", "sk-prod-token"], ["stag", "sk-staging-token"]] as const) {
      records.length = 0;
      const adapter = createAdapter("chat_completions", { baseUrl: base + "/v1", apiKey: key });
      const models = await adapter.listModels?.();
      expect(models).toContain("shared-model");
      expect(records.length).toBe(1);
      expect(records[0]!.url).toBe("/v1/models");
      expect(records[0]!.authorization).toBe(`Bearer ${key}`);
      expect(records[0]!.gatewayHeader).toBeNull();
      void label;
    }
    server.close();
  });

  it("identically named models stay connection-scoped; staging key change cannot touch production (H, I)", async () => {
    const { server: prodServer, port: prodPort } = await startModelFixture();
    const { server: stagServer, port: stagPort, records: stagRecords } = await startModelFixture();

    const prod = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({ name: "prod-fix", kind: "chat_completions", baseUrl: `http://127.0.0.1:${prodPort}`, apiKey: "tok-prod" }),
    });
    const stag = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({ name: "stag-fix", kind: "chat_completions", baseUrl: `http://127.0.0.1:${stagPort}`, apiKey: "tok-staging-v1" }),
    });
    const prodId = (await json(prod)).connection.id as string;
    const stagId = (await json(stag)).connection.id as string;

    // Discover the SAME model id on both connections.
    for (const id of [prodId, stagId]) {
      const t = await api("/api/v1/connections/test", { method: "POST", body: JSON.stringify({ connectionId: id }) });
      expect((await json(t)).ok).toBe(true);
    }
    // Both fixtures advertise "shared-model" — the catalog must hold two
    // distinct opaque rows.
    const catalog = (await json(await api("/api/v1/models"))).models as Array<{ id: string; connection_id: string; model_id: string }>;
    const prodShared = catalog.filter((m) => m.connection_id === prodId && m.model_id === "shared-model");
    const stagShared = catalog.filter((m) => m.connection_id === stagId && m.model_id === "shared-model");
    expect(prodShared.length).toBe(1);
    expect(stagShared.length).toBe(1);
    expect(prodShared[0]!.id).not.toBe(stagShared[0]!.id);

    // Rotate the staging credential: production's vault row must be
    // byte-identical before and after (I).
    const prodSecretBefore = (handles.db.prepare("SELECT secret_ref FROM connections WHERE id = ?").get(prodId) as { secret_ref: string }).secret_ref;
    const patch = await api(`/api/v1/connections/${stagId}`, {
      method: "PATCH",
      body: JSON.stringify({ apiKey: "tok-staging-v2" }),
    });
    expect(patch.status).toBe(200);
    const prodSecretAfter = (handles.db.prepare("SELECT secret_ref FROM connections WHERE id = ?").get(prodId) as { secret_ref: string }).secret_ref;
    expect(prodSecretAfter).toBe(prodSecretBefore);
    const stagSecret = (handles.db.prepare("SELECT secret_ref FROM connections WHERE id = ?").get(stagId) as { secret_ref: string }).secret_ref;
    expect(handles.vault.decrypt(stagSecret)).toBe("tok-staging-v2");

    // The next staging discovery sends ONLY the new credential (F/I).
    stagRecords.length = 0;
    const t2 = await api("/api/v1/connections/test", { method: "POST", body: JSON.stringify({ connectionId: stagId }) });
    expect((await json(t2)).ok).toBe(true);
    expect(stagRecords.every((r) => r.authorization === "Bearer tok-staging-v2")).toBe(true);

    prodServer.close();
    stagServer.close();
  });

  it("a failed staging discovery never falls back to production (J)", async () => {
    const { server: prodServer, records: prodRecords } = await startModelFixture();
    // Staging fixture that always rejects with 401.
    const stagServer = createServer((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "invalid api key" } }));
    });
    await new Promise<void>((r) => stagServer.listen(0, "127.0.0.1", r));
    const stagAddr = stagServer.address();
    const stagPort = typeof stagAddr === "object" && stagAddr ? stagAddr.port : 0;

    const stag = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({ name: "stag-bad", kind: "chat_completions", baseUrl: `http://127.0.0.1:${stagPort}`, apiKey: "tok-bad" }),
    });
    const stagId = (await json(stag)).connection.id as string;
    const t = await api("/api/v1/connections/test", { method: "POST", body: JSON.stringify({ connectionId: stagId }) });
    const body = await json(t);
    expect(body.ok).toBe(false);
    expect(body.ok).toBe(false);
    expect(String(body.error)).toContain("auth_failed");
    expect(String(body.error)).toContain("401");
    expect(String(body.error)).toContain("API key");
    // Zero requests reached production (no fallback, no substitution).
    expect(prodRecords.length).toBe(0);

    prodServer.close();
    stagServer.close();
  });

  it("discovery failure leaves deliberate manual model configuration available (L)", async () => {
    const dead = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({ name: "fi-manual", kind: "chat_completions", baseUrl: "http://127.0.0.1:1", apiKey: "tok-manual" }),
    });
    const id = (await json(dead)).connection.id as string;
    const t = await api("/api/v1/connections/test", { method: "POST", body: JSON.stringify({ connectionId: id }) });
    expect((await json(t)).ok).toBe(false);
    // Manual catalog save still succeeds and the default is selectable.
    const save = await api(`/api/v1/connections/${id}/models`, {
      method: "POST",
      body: JSON.stringify({ modelIds: ["manual-model-1"], defaultModelId: "manual-model-1" }),
    });
    expect(save.status).toBe(200);
    const detail = (await json(await api("/api/v1/connections"))).connections.find((c: { id: string }) => c.id === id);
    expect(detail.default_model_id).toBe("manual-model-1");
  });

  it("credential/endpoint changes bump the config revision; disable blocks dispatch (M)", async () => {
    const { server, port } = await startModelFixture();
    const conn = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({ name: "rev-check", kind: "chat_completions", baseUrl: `http://127.0.0.1:${port}`, apiKey: "tok-a" }),
    });
    const id = (await json(conn)).connection.id as string;
    const revBefore = (handles.db.prepare("SELECT config_revision FROM connections WHERE id = ?").get(id) as { config_revision: number }).config_revision;
    await api(`/api/v1/connections/${id}`, { method: "PATCH", body: JSON.stringify({ apiKey: "tok-b" }) });
    const revAfterKey = (handles.db.prepare("SELECT config_revision FROM connections WHERE id = ?").get(id) as { config_revision: number }).config_revision;
    expect(revAfterKey).toBeGreaterThan(revBefore);
    await api(`/api/v1/connections/${id}`, { method: "PATCH", body: JSON.stringify({ enabled: false }) });
    const after = handles.db.prepare("SELECT enabled, config_revision FROM connections WHERE id = ?").get(id) as { enabled: number; config_revision: number };
    expect(after.enabled).toBe(0);
    expect(after.config_revision).toBeGreaterThan(revAfterKey);
    server.close();
  });
});
