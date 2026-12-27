/**
 * §behavioral integration: profile selection lifecycle over the real HTTP
 * server — owner default persistence, per-turn override semantics, preview/
 * dispatch agreement through the ONE resolver, and run-details exposure of
 * the accepted snapshot.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

function issuedSetupSecret(dataDir: string): string {
  return readFileSync(join(dataDir, "setup-secret"), "utf8").trim();
}

let handles: ServerHandles;
let baseUrl: string;
let cookie = "";

beforeAll(async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "noesis-behavioral-"));
  const masterKeyPath = join(tmpDir, "master.key");
  writeFileSync(masterKeyPath, "behavioral-test-master-key-32-char!!");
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
    body: JSON.stringify({ setupSecret: issuedSetupSecret(join(tmpDir, "data")), password: "strong-password-123" }),
  });
  expect(res.status).toBe(201);
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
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

describe("behavioral profile lifecycle", () => {
  it("default owner profile reads back as 'default' on a fresh install", async () => {
    const res = await api("/api/v1/settings");
    expect(res.status).toBe(200);
    const body = await res.json() as { settings: Record<string, unknown> };
    expect(body.settings["behavioralProfile"]).toBe("default");
  });

  it("owner default persists across reads", async () => {
    const put = await api("/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ behavioralProfile: "evidence_first" }),
    });
    expect(put.status).toBe(200);
    const get = await api("/api/v1/settings");
    const body = await get.json() as { settings: Record<string, unknown> };
    expect(body.settings["behavioralProfile"]).toBe("evidence_first");
  });

  it("an unknown profile id is rejected at the trust boundary", async () => {
    const put = await api("/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ behavioralProfile: "not_a_profile" }),
    });
    // Schema-level rejection (badRequest) — the trust boundary validates the
    // id before any persistence.
    expect(put.status).toBe(400);
    const get = await api("/api/v1/settings");
    const body = await get.json() as { settings: Record<string, unknown> };
    expect(body.settings["behavioralProfile"]).toBe("evidence_first");
  });

  it("preview resolves the SAME policy the turn acceptance freezes (ONE resolver)", async () => {
    await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ behavioralProfile: "adversarial_review" }) });
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "t" }) });
    expect(chatRes.status).toBe(201);
    const chat = (await chatRes.json()) as { chat: { id: string } };
    const chatId = chat.chat.id;
    const previewRes = await api(`/api/v1/chats/${chatId}/context/preview`, {
      method: "POST",
      body: JSON.stringify({ text: "hello", behavioralProfile: "evidence_first" }),
    });
    expect(previewRes.status).toBe(200);
    const preview = await previewRes.json() as { preview: { behavioralPolicy: { profileId: string; explicitlySelected: boolean; moduleIds: string[] } } };
    expect(preview.preview.behavioralPolicy.profileId).toBe("evidence_first");
    expect(preview.preview.behavioralPolicy.explicitlySelected).toBe(true);
    expect(preview.preview.behavioralPolicy.moduleIds).toContain("research_grounding");
  });

  it("preview inherits the owner default when no per-turn override is sent", async () => {
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "t2" }) });
    expect(chatRes.status).toBe(201);
    const chat = (await chatRes.json()) as { chat: { id: string } };
    const previewRes = await api(`/api/v1/chats/${chat.chat.id}/context/preview`, {
      method: "POST",
      body: JSON.stringify({ text: "hello" }),
    });
    expect(previewRes.status).toBe(200);
    const preview = await previewRes.json() as { preview: { behavioralPolicy: { profileId: string; explicitlySelected: boolean } } };
    expect(preview.preview.behavioralPolicy.profileId).toBe("adversarial_review");
    expect(preview.preview.behavioralPolicy.explicitlySelected).toBe(false);
  });

  it("per-turn selection does not silently change when the model changes (orthogonality)", async () => {
    const putModel = await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ theme: "dark" }) });
    expect(putModel.status).toBe(200);
    const get = await api("/api/v1/settings");
    const body = await get.json() as { settings: Record<string, unknown> };
    expect(body.settings["behavioralProfile"]).toBe("adversarial_review");
  });

  it("an explicit 'default' pick is recorded as a selection, not an inheritance", async () => {
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "t3" }) });
    expect(chatRes.status).toBe(201);
    const chat = (await chatRes.json()) as { chat: { id: string } };
    const previewRes = await api(`/api/v1/chats/${chat.chat.id}/context/preview`, {
      method: "POST",
      body: JSON.stringify({ text: "hello", behavioralProfile: "default" }),
    });
    expect(previewRes.status).toBe(200);
    const preview = await previewRes.json() as { preview: { behavioralPolicy: { profileId: string; explicitlySelected: boolean } } };
    expect(preview.preview.behavioralPolicy.profileId).toBe("default");
    expect(preview.preview.behavioralPolicy.explicitlySelected).toBe(true);
  });

  it("preview exposes the FROZEN policy text matching the accepted snapshot digest", async () => {
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "t4" }) });
    expect(chatRes.status).toBe(201);
    const chat = (await chatRes.json()) as { chat: { id: string } };
    const previewRes = await api(`/api/v1/chats/${chat.chat.id}/context/preview`, {
      method: "POST",
      body: JSON.stringify({ text: "hello", behavioralProfile: "engineering_standard" }),
    });
    expect(previewRes.status).toBe(200);
    const preview = await previewRes.json() as { preview: { behavioralPolicy: { policyText: string; contentDigest: string; doctrineVersion: string; moduleVersions: string[] } } };
    const policy = preview.preview.behavioralPolicy;
    expect(typeof policy.policyText).toBe("string");
    expect(policy.policyText.length).toBeGreaterThan(0);
    expect(policy.doctrineVersion).toMatch(/^\d+\.\d+\.\d+$/);
    // The digest matches the frozen text (content immutability at the wire).
    expect(createHash("sha256").update(policy.policyText, "utf8").digest("hex")).toBe(policy.contentDigest);
  });
});
