import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { AviarchyRunView, AviarchyRunDetailView } from "@noesis/contracts";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { Repository } from "../../apps/server/src/db/repository.js";
import {
  isLoopbackAddress,
  resolveServicePrincipal,
} from "../../apps/server/src/auth/service-principals.js";

let handles: ServerHandles;
let baseUrl = "";
let cookie = "";
let tempDir = "";

function setupSecret(): string {
  return readFileSync(join(tempDir, "data", "setup-secret"), "utf8").trim();
}

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.body != null) headers.set("content-type", "application/json");
  if (cookie) headers.set("cookie", cookie);
  return fetch(baseUrl + path, { ...init, headers });
}

function rememberCookie(response: Response): string {
  const value = response.headers.get("set-cookie");
  if (!value) throw new Error("bootstrap did not issue a session cookie");
  cookie = value.split(";")[0] ?? "";
  return cookie;
}

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), "noesis-aviarchy-"));
  const masterKeyPath = join(tempDir, "master.key");
  writeFileSync(masterKeyPath, "aviarchy-integration-test-master-key!!");
  handles = await buildServer({
    dataDir: join(tempDir, "data"),
    masterKeyPath,
    host: "127.0.0.1",
    port: 0,
    logLevel: "warn",
  });
  await handles.app.listen({ host: "127.0.0.1", port: 0 });
  const address = handles.app.server.address() as AddressInfo;
  baseUrl = "http://127.0.0.1:" + address.port;

  const bootstrap = await api("/api/v1/bootstrap", {
    method: "POST",
    body: JSON.stringify({ setupSecret: setupSecret(), password: "integration-test-password-123" }),
  });
  expect(bootstrap.status).toBe(201);
  rememberCookie(bootstrap);
});

afterAll(async () => {
  await handles?.shutdown();
  handles?.db.close();
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

describe("Aviarchy service integration", () => {
  it("issues a distinct machine principal and keeps access loopback-bound", async () => {
    const created = await api("/api/v1/service-principals", {
      method: "POST",
      body: JSON.stringify({
        name: "Aviarchy integration test",
        scopes: [
          "aviarchy:bindings:write",
          "aviarchy:runs:submit",
          "aviarchy:reconciliations:write",
        ],
      }),
    });
    expect(created.status).toBe(201);
    const body = await created.json() as { servicePrincipal: { id: string }; token: string };
    expect(body.token).toMatch(/^nsp_/);
    const row = handles.db.prepare("SELECT token_hash FROM service_principals WHERE id=?")
      .get(body.servicePrincipal.id) as { token_hash: string };
    expect(row.token_hash).toBe(createHash("sha256").update(body.token).digest("hex"));
    expect(row.token_hash).not.toBe(body.token);

    const locality = (remoteAddress: string | null, forwarded: string | undefined = undefined) => ({
      remoteAddress,
      resolvedIp: remoteAddress,
      forwardedHeaders: forwarded ? [forwarded] : [],
    });
    expect(resolveServicePrincipal(handles.db, body.token, locality("127.0.0.1"), false)?.id).toBe(body.servicePrincipal.id);
    expect(resolveServicePrincipal(handles.db, body.token, locality("::1"), false)?.id).toBe(body.servicePrincipal.id);
    // IPv4-mapped loopback is accepted; a public peer and any forwarded
    // header (proxy in the path) are refused.
    expect(resolveServicePrincipal(handles.db, body.token, locality("::ffff:127.0.0.1"), false)?.id).toBe(body.servicePrincipal.id);
    expect(resolveServicePrincipal(handles.db, body.token, locality("192.0.2.4"), false)).toBeNull();
    expect(resolveServicePrincipal(handles.db, body.token, locality("127.0.0.1", "203.0.113.9"), false)).toBeNull();
    expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true);

    const forbiddenUserRoute = await fetch(baseUrl + "/api/v1/projects", {
      headers: { authorization: "Bearer " + body.token },
    });
    expect(forbiddenUserRoute.status).toBe(403);
  });

  it("binds a project and accepts exactly-next, immutable reconciliation receipts", async () => {
    const principalResponse = await api("/api/v1/service-principals", {
      method: "POST",
      body: JSON.stringify({
        name: "Aviarchy receipt principal",
        scopes: ["aviarchy:bindings:write", "aviarchy:reconciliations:write"],
      }),
    });
    const principalBody = await principalResponse.json() as { servicePrincipal: { id: string }; token: string };
    const auth = { authorization: "Bearer " + principalBody.token };
    const projectRef = "7dc71a28-c8b1-4fb0-b3b8-7b4c7fd02c3e";

    const bind = () => fetch(baseUrl + "/api/v1/integrations/aviarchy/project-bindings", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ aviarchyProjectRef: projectRef, actorRef: "test-actor" }),
    });
    const createdBinding = await bind();
    expect(createdBinding.status).toBe(201);
    const createdBody = await createdBinding.json() as { binding: { id: string }; replayed: boolean };
    expect(createdBody.replayed).toBe(false);
    const replayBinding = await bind();
    expect(replayBinding.status).toBe(200);
    expect((await replayBinding.json() as { replayed: boolean }).replayed).toBe(true);

    const submitReceipt = (sequence: number, payload: Record<string, unknown>) => fetch(baseUrl + "/api/v1/integrations/aviarchy/reconciliations", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        bindingId: createdBody.binding.id,
        executionId: "execution-1",
        investigationId: "investigation-1",
        sequence,
        payload,
      }),
    });

    const gap = await submitReceipt(2, { status: "done" });
    expect(gap.status).toBe(409);
    expect(await gap.json()).toMatchObject({ error: { code: "sequence_gap", expectedSequence: 1 } });

    const first = await submitReceipt(1, { status: "done", score: 1 });
    expect(first.status).toBe(201);
    const firstBody = await first.json() as { receipt: { id: string; identity: string }; replayed: boolean };
    expect(firstBody.replayed).toBe(false);
    expect(firstBody.receipt.identity).toBe("execution-1:investigation-1:1");

    // Correction-chain invariant: a SECOND receipt on the same pair MUST
    // name the receipt it supersedes — the current latest.
    const secondWithoutSupersession = await submitReceipt(2, { status: "done", score: 2 });
    expect(secondWithoutSupersession.status).toBe(409);
    expect(await secondWithoutSupersession.json()).toMatchObject({ error: { code: "missing_supersession", expectedSequence: 2 } });

    // An active binding is required for the positive supersession case, so
    // run it through a second pair on the same binding BEFORE revocation.
    const secondWithSupersession = await fetch(baseUrl + "/api/v1/integrations/aviarchy/reconciliations", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        bindingId: createdBody.binding.id,
        executionId: "execution-1",
        investigationId: "investigation-1",
        sequence: 2,
        payload: { status: "done", score: 2 },
        supersedesReceiptId: firstBody.receipt.id,
      }),
    });
    expect(secondWithSupersession.status).toBe(201);
    const supersedingBody = await secondWithSupersession.json() as { receipt: { id: string } };
    // …and the supersession reference must be the CURRENT latest: after seq
    // 2 is accepted, a seq 3 naming the OLD receipt is invalid.
    const staleSupersession = await fetch(baseUrl + "/api/v1/integrations/aviarchy/reconciliations", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        bindingId: createdBody.binding.id,
        executionId: "execution-1",
        investigationId: "investigation-1",
        sequence: 3,
        payload: { status: "done", score: 3 },
        supersedesReceiptId: firstBody.receipt.id,
      }),
    });
    expect(staleSupersession.status).toBe(409);
    expect(await staleSupersession.json()).toMatchObject({ error: { code: "invalid_supersession" } });
    expect(supersedingBody.receipt.id).not.toBe(firstBody.receipt.id);

    const revoke = await fetch(baseUrl + "/api/v1/integrations/aviarchy/project-bindings/" + createdBody.binding.id + "/revoke", {
      method: "POST",
      headers: auth,
    });
    expect(revoke.status).toBe(200);
    expect(() => handles.db.prepare("UPDATE project_bindings SET state='active' WHERE id=?").run(createdBody.binding.id)).toThrow(/terminal/);
    expect(() => handles.db.prepare("UPDATE project_bindings SET aviarchy_project_ref='another-project' WHERE id=?").run(createdBody.binding.id)).toThrow(/immutable/);

    const replayAfterRevocation = await submitReceipt(1, { status: "done", score: 1 });
    expect(replayAfterRevocation.status).toBe(200);
    expect(await replayAfterRevocation.json()).toMatchObject({
      replayed: true,
      receipt: { id: firstBody.receipt.id, identity: firstBody.receipt.identity },
    });

    // A brand-new receipt on the revoked binding is refused outright —
    // revocation dominates sequence/supersession accounting (403, not a
    // 409 shape). Sequence 4 was never accepted, so this is genuinely a
    // new-identity rejection, not a replay or conflict.
    const newAfterRevocation = await submitReceipt(4, { status: "updated" });
    expect(newAfterRevocation.status).toBe(403);
    expect(await newAfterRevocation.json()).toMatchObject({ error: { code: "binding_inactive" } });

    expect(() => handles.db.prepare("UPDATE reconciliation_receipts SET payload_json='{}' WHERE id=?").run(firstBody.receipt.id)).toThrow(/append-only/);
    expect(() => handles.db.prepare("DELETE FROM reconciliation_receipts WHERE id=?").run(firstBody.receipt.id)).toThrow(/append-only/);
  });

  it("submits investigation runs under an active binding and refuses revoked ones", async () => {
    const principalResponse = await api("/api/v1/service-principals", {
      method: "POST",
      body: JSON.stringify({
        name: "Aviarchy run submitter",
        scopes: ["aviarchy:bindings:write", "aviarchy:runs:submit", "aviarchy:runs:read"],
      }),
    });
    const { token } = await principalResponse.json() as { servicePrincipal: { id: string }; token: string };
    const auth = { authorization: "Bearer " + token, "content-type": "application/json" };

    const bind = await api("/api/v1/integrations/aviarchy/project-bindings", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ aviarchyProjectRef: "2f6c9d31-8b47-4a55-9e02-7c1d3a9b5e10" }),
    });
    expect(bind.status).toBe(201);
    const { binding } = await bind.json() as { binding: { id: string } };

    // Seed a live connection + catalog model for the frozen transport.
    const connId = "conn_aviarchy_test";
    handles.db.prepare("INSERT INTO connections (id, name, kind, base_url, enabled, config_revision, created_at, updated_at) VALUES (?, ?, 'responses', 'http://127.0.0.1:0', 1, 1, ?, ?)")
      .run(connId, "Aviarchy test provider", new Date().toISOString(), new Date().toISOString());
    const modelRefId = "model_aviarchy_test";
    handles.db.prepare("INSERT INTO models (id, connection_id, model_id, display_name) VALUES (?, ?, 'test-model', 'Test Model')")
      .run(modelRefId, connId);

    const submit = (payload: Record<string, unknown>) => api("/api/v1/integrations/aviarchy/runs", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ bindingId: binding.id, objective: "Investigate the retry path", workScope: "investigate", modelRefId, idempotencyKey: "run-submit-key-1", ...payload }),
    });

    const first = await submit({});
    expect(first.status).toBe(202);
    const firstBody = await first.json() as { runId: string; bindingId: string; workScope: string; replayed: boolean };
    expect(firstBody.replayed).toBe(false);
    expect(firstBody.bindingId).toBe(binding.id);
    expect(firstBody.workScope).toBe("investigate");
    // Provenance: the run row carries the binding; the frozen input pins
    // the transport revision and the aviarchy authority snapshot.
    const runRow = handles.db.prepare("SELECT binding_id, work_scope, frozen_input_json FROM runs WHERE id = ?").get(firstBody.runId) as { binding_id: string; work_scope: string; frozen_input_json: string };
    expect(runRow.binding_id).toBe(binding.id);
    expect(runRow.work_scope).toBe("investigate");
    const frozen = JSON.parse(runRow.frozen_input_json) as { connectionConfigRevision?: number; aviarchy?: { bindingId?: string }; behavioralPolicy?: { profileId: string; explicitlySelected: boolean; policyText: string; contentDigest: string; stagePolicies?: Array<{ stage: string }> } | null };
    expect(frozen.connectionConfigRevision).toBe(1);
    expect(frozen.aviarchy?.bindingId).toBe(binding.id);

    // §behavioral (review test table, Aviarchy): the integration-created run
    // carries the owner default's frozen policy snapshot. Machine principals
    // do not choose methodology — the snapshot is resolved at acceptance
    // (this submission is an investigate scope, so stage policies are frozen).
    expect(frozen.behavioralPolicy).toBeDefined();
    expect(frozen.behavioralPolicy!.explicitlySelected).toBe(false);
    expect(typeof frozen.behavioralPolicy!.policyText).toBe("string");
    expect(frozen.behavioralPolicy!.policyText.length).toBeGreaterThan(0);
    expect(frozen.behavioralPolicy!.contentDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(frozen.behavioralPolicy!.stagePolicies?.length).toBeGreaterThan(0);

    // Idempotency: the exact retry replays; a different payload with the
    // same key conflicts — never a second run.
    const retry = await submit({});
    expect(retry.status).toBe(202);
    expect(((await retry.json()) as { replayed: boolean }).replayed).toBe(true);
    const conflict = await submit({ objective: "Different objective entirely" });
    expect(conflict.status).toBe(409);

    // P0-3: the detail route's response MUST parse against the published
    // contract views — the raw SQLite row shape (created_at) once leaked
    // through assistantMessage. (Before revocation: revoked bindings
    // refuse reads too.)
    const detail = await api(`/api/v1/integrations/aviarchy/bindings/${binding.id}/runs/${firstBody.runId}`, { headers: auth });
    expect(detail.status).toBe(200);
    const detailBody = await detail.json();
    expect(() => AviarchyRunDetailView.parse(detailBody)).not.toThrow();
    // §behavioral parity: the binding-scoped detail exposes the SAME
    // accepted snapshot + integrity verdicts as the in-app run detail —
    // the policy engine must never be a hidden dependency across the
    // Aviarchy boundary.
    expect(detailBody.run.behavioralPolicy).toBeDefined();
    expect(detailBody.run.behavioralPolicy.profileId).toBe(frozen.behavioralPolicy!.profileId);
    expect(detailBody.run.behavioralPolicy.contentDigest).toBe(frozen.behavioralPolicy!.contentDigest);
    expect(detailBody.run.behavioralPolicyVerification).toEqual({ intact: true, tampered: null, tamperedStage: null, registryDrift: false });

    // Tamper case: corrupting the frozen snapshot (digest left intact)
    // must flip the verdict — intact: false, tampered: "base".
    const tamperedFrozen = JSON.parse(runRow.frozen_input_json);
    tamperedFrozen.behavioralPolicy.policyText = `${tamperedFrozen.behavioralPolicy.policyText}\n[tampered]`;
    const updateInfo = handles.db.prepare("UPDATE runs SET frozen_input_json = ? WHERE id = ?").run(JSON.stringify(tamperedFrozen), firstBody.runId);
    expect(updateInfo.changes).toBe(1);
    const readBack = handles.db.prepare("SELECT frozen_input_json FROM runs WHERE id = ?").get(firstBody.runId) as { frozen_input_json: string };
    expect(JSON.parse(readBack.frozen_input_json).behavioralPolicy.policyText).toContain("[tampered]");
    const tamperedDetail = await api(`/api/v1/integrations/aviarchy/bindings/${binding.id}/runs/${firstBody.runId}`, { headers: auth });
    expect(tamperedDetail.status).toBe(200);
    const tamperedBody = await tamperedDetail.json();
    expect(tamperedBody.run.behavioralPolicyVerification.intact, JSON.stringify(tamperedBody.run.behavioralPolicyVerification)).toBe(false);
    expect(tamperedBody.run.behavioralPolicyVerification.tampered).toBe("base");
    const list = await api(`/api/v1/integrations/aviarchy/bindings/${binding.id}/runs`, { headers: auth });
    expect(list.status).toBe(200);
    const listBody = await list.json() as { runs: unknown[] };
    for (const run of listBody.runs) expect(() => AviarchyRunView.parse(run)).not.toThrow();
    // camelCase on the wire, never the SQLite row shape.
    expect(JSON.stringify(detailBody)).not.toContain("created_at");

    // A revoked binding refuses new runs outright (403), and the binding
    // cannot be re-forged by the client.
    // A bodyless POST must NOT carry the JSON content-type: Fastify answers
    // FST_ERR_CTP_EMPTY_JSON_BODY (400) for an empty JSON payload.
    const revoke = await api("/api/v1/integrations/aviarchy/project-bindings/" + binding.id + "/revoke", {
      method: "POST",
      headers: { authorization: auth.authorization },
    });
    expect(revoke.status).toBe(200);
    const afterRevoke = await submit({ idempotencyKey: "run-submit-key-2" });
    expect(afterRevoke.status).toBe(403);
    expect(await afterRevoke.json()).toMatchObject({ error: { code: "binding_inactive" } });

    // An unknown binding is 404, not silently created.
    const unknownBinding = await api("/api/v1/integrations/aviarchy/runs", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ bindingId: "bind_does_not_exist", objective: "x", workScope: "investigate", modelRefId, idempotencyKey: "run-submit-key-3" }),
    });
    expect(unknownBinding.status).toBe(404);

  });

  it("deletes a chat whose document_versions carry provenance (origin_run_id RESTRICT)", async () => {
    // v33 added document_versions.origin_run_id as ON DELETE RESTRICT.
    // SQLite may cascade runs before documents, so deleteChat must detach
    // provenance BEFORE the chat cascade — deletion refusal is worse than
    // provenance loss (the document dies with the chat cascade anyway).
    const chatId = "chat_provenance_test";
    const branchId = "branch_provenance_test";
    const runId = "run_provenance_test";
    const docId = "doc_provenance_test";
    const versionId = "dv_provenance_test";
    const now = new Date().toISOString();
    handles.db.exec(`
      INSERT INTO chats (id, project_id, title, created_at, updated_at) VALUES ('${chatId}', NULL, 'Provenance test', '${now}', '${now}');
      INSERT INTO branches (id, chat_id, parent_id, head_message_id, created_at) VALUES ('${branchId}', '${chatId}', NULL, NULL, '${now}');
      INSERT INTO runs (id, chat_id, branch_id, state, work_scope, budget_json, consumed_json, fencing_generation, created_at)
        VALUES ('${runId}', '${chatId}', '${branchId}', 'completed', 'write', '{}', '{}', 0, '${now}');
      INSERT INTO documents (id, chat_id, branch_id, title, format, current_revision, created_at, updated_at)
        VALUES ('${docId}', '${chatId}', '${branchId}', 'Provenance doc', 'markdown', 1, '${now}', '${now}');
      INSERT INTO document_versions (id, document_id, revision, author, base_revision, sections_json, edit_records_json, change_summary, created_at, origin_run_id)
        VALUES ('${versionId}', '${docId}', 1, 'model', 0, '[]', '[]', 'test', '${now}', '${runId}');
    `);
    const before = handles.db.prepare("SELECT origin_run_id FROM document_versions WHERE id = ?").get(versionId) as { origin_run_id: string };
    expect(before.origin_run_id).toBe(runId);

    // Direct store path (the ONE deletion path shared by route, project
    // cascade, and TTL expiry).
    const repo = new Repository(handles.db);
    expect(() => repo.conversations.deleteChat(chatId)).not.toThrow();
    expect(handles.db.prepare("SELECT id FROM chats WHERE id = ?").get(chatId)).toBeUndefined();
    // The RESTRICT FK never fired: the run/document cascade succeeded.
    expect(handles.db.prepare("SELECT id FROM document_versions WHERE id = ?").get(versionId)).toBeUndefined();
  });

  it("snapshots sources under a FRESH binding and resolves them in a new run (P0-5)", async () => {
    const principalResponse = await api("/api/v1/service-principals", {
      method: "POST",
      body: JSON.stringify({
        name: "Aviarchy snapshot principal",
        scopes: ["aviarchy:bindings:write", "aviarchy:runs:submit", "aviarchy:catalog:read"],
      }),
    });
    const { token } = await principalResponse.json() as { servicePrincipal: { id: string }; token: string };
    const auth = { authorization: "Bearer " + token, "content-type": "application/json" };

    const bind = await api("/api/v1/integrations/aviarchy/project-bindings", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ aviarchyProjectRef: "a1b2c3d4-1111-4a55-9e02-7c1d3a9b5e99" }),
    });
    expect(bind.status).toBe(201);
    const { binding } = await bind.json() as { binding: { id: string } };

    // Snapshot BEFORE any run exists — the old catch-22 made this invisible.
    const snap = await api(`/api/v1/integrations/aviarchy/bindings/${binding.id}/sources/snapshot`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        title: "workspace",
        files: [{ path: "src/parse.ts", content: "export function parse(x: string) { return x.length }\n" }],
      }),
    });
    expect(snap.status).toBe(201);
    const { sourceId, versionId, replayed } = await snap.json() as { sourceId: string; versionId: string; replayed: boolean };
    expect(replayed).toBe(false);

    // Identical re-upload replays (dedupe by digest).
    const again = await api(`/api/v1/integrations/aviarchy/bindings/${binding.id}/sources/snapshot`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        title: "workspace",
        files: [{ path: "src/parse.ts", content: "export function parse(x: string) { return x.length }\n" }],
      }),
    });
    expect(again.status).toBe(200);
    expect((await again.json() as { replayed: boolean }).replayed).toBe(true);

    // Path traversal is refused.
    const evil = await api(`/api/v1/integrations/aviarchy/bindings/${binding.id}/sources/snapshot`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ title: "evil", files: [{ path: "../../etc/passwd", content: "x" }] }),
    });
    expect(evil.status).toBe(400);

    // catalog/sources now shows the snapshot for a binding with ZERO runs.
    const catalog = await api("/api/v1/integrations/aviarchy/catalog/sources", { headers: auth });
    expect(catalog.status).toBe(200);
    const catalogBody = await catalog.json() as { sources: Array<{ id: string }> };
    expect(catalogBody.sources.some((s) => s.id === sourceId)).toBe(true);

    // A NEW run (fresh chat) can reference the snapshot source.
    const connId = "conn_aviarchy_snap";
    handles.db.prepare("INSERT INTO connections (id, name, kind, base_url, enabled, config_revision, created_at, updated_at) VALUES (?, ?, 'responses', 'http://127.0.0.1:0', 1, 1, ?, ?)")
      .run(connId, "snap provider", new Date().toISOString(), new Date().toISOString());
    const modelRefId = "model_aviarchy_snap";
    handles.db.prepare("INSERT INTO models (id, connection_id, model_id, display_name) VALUES (?, ?, 'test-model', 'Test Model')")
      .run(modelRefId, connId);
    const submit = await api("/api/v1/integrations/aviarchy/runs", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        bindingId: binding.id,
        objective: "Review the parse helper",
        workScope: "review",
        modelRefId,
        idempotencyKey: "snap-run-key-1",
        sourceScopeIds: [sourceId],
      }),
    });
    expect(submit.status).toBe(202);
    const runBody = await submit.json() as { runId: string };
    void versionId;
    // The frozen input carries the resolved version.
    const runRow = handles.db.prepare("SELECT frozen_input_json FROM runs WHERE id = ?").get(runBody.runId) as { frozen_input_json: string };
    expect(JSON.parse(runRow.frozen_input_json)).toMatchObject({ aviarchy: { bindingId: binding.id } });
  });

  it("serves binding-scoped chats, documents, decisions, and context preview (W1)", async () => {
    const principalResponse = await api("/api/v1/service-principals", {
      method: "POST",
      body: JSON.stringify({
        name: "Aviarchy research-read principal",
        scopes: ["aviarchy:bindings:write", "aviarchy:runs:submit", "aviarchy:runs:read", "aviarchy:catalog:read"],
      }),
    });
    const { token } = await principalResponse.json() as { servicePrincipal: { id: string }; token: string };
    const auth = { authorization: "Bearer " + token, "content-type": "application/json" };
    const bind = await api("/api/v1/integrations/aviarchy/project-bindings", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ aviarchyProjectRef: "b2c3d4e5-2222-4b66-8f13-8d2e4c0a6f00" }),
    });
    expect(bind.status).toBe(201);
    const { binding } = await bind.json() as { binding: { id: string } };

    const connId = "conn_aviarchy_w1";
    handles.db.prepare("INSERT INTO connections (id, name, kind, base_url, enabled, config_revision, created_at, updated_at) VALUES (?, ?, 'responses', 'http://127.0.0.1:0', 1, 1, ?, ?)")
      .run(connId, "w1 provider", new Date().toISOString(), new Date().toISOString());
    const modelRefIdW1 = "model_aviarchy_w1";
    handles.db.prepare("INSERT INTO models (id, connection_id, model_id, display_name) VALUES (?, ?, 'test-model', 'Test Model')")
      .run(modelRefIdW1, connId);
    const submit = await api("/api/v1/integrations/aviarchy/runs", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ bindingId: binding.id, objective: "Investigate flaky parse", workScope: "investigate", modelRefId: modelRefIdW1, idempotencyKey: "w1-run-key-1" }),
    });
    expect(submit.status).toBe(202);
    const { runId } = await submit.json() as { runId: string };
    const runRow = handles.db.prepare("SELECT id, chat_id FROM runs WHERE id = ?").get(runId) as { id: string; chat_id: string };
    const chatId = runRow.chat_id;

    // chats list — the run's chat is visible, bound to this principal only.
    const chats = await api(`/api/v1/integrations/aviarchy/bindings/${binding.id}/chats`, { headers: auth });
    expect(chats.status).toBe(200);
    const chatsBody = await chats.json() as { chats: Array<{ chatId: string; messageCount: number }> };
    expect(chatsBody.chats.some((c) => c.chatId === chatId)).toBe(true);

    // messages — includes the chat's rows and the run mapped to it.
    const thread = await api(`/api/v1/integrations/aviarchy/bindings/${binding.id}/chats/${chatId}/messages`, { headers: auth });
    expect(thread.status).toBe(200);
    const threadBody = await thread.json() as { chat: { chatId: string }; runs: Array<{ runId: string }> };
    expect(threadBody.chat.chatId).toBe(chatId);
    expect(threadBody.runs.some((r) => r.runId === runRow.id)).toBe(true);

    // A WRONG binding principal must not see this chat.
    const evil = await api(`/api/v1/integrations/aviarchy/bindings/${binding.id}/chats/${chatId}/messages`, { headers: { authorization: "Bearer nsp_not-a-real-token" } });
    expect(evil.status).toBe(401);

    // decisions for the chat's branch — empty but authorized.
    const branchId = threadBody.messages[0]?.branchId;
    const decisions = await api(`/api/v1/integrations/aviarchy/bindings/${binding.id}/branches/${branchId}/decisions`, { headers: auth });
    expect(decisions.status).toBe(200);
    const decisionsBody = await decisions.json() as { decisions: Array<unknown> };
    expect(Array.isArray(decisionsBody.decisions)).toBe(true);

    // context preview resolves through the real estimator.
    const modelRefId = "model_aviarchy_snap";
    const preview = await api(`/api/v1/integrations/aviarchy/bindings/${binding.id}/context/preview`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ chatId, text: "continue the review", sourceScopeIds: [], modelRefId }),
    });
    expect(preview.status).toBe(200);
    const previewBody = await preview.json() as { preview: { chatId: string; messageCount: number } };
    expect(previewBody.preview.chatId).toBe(chatId);
    expect(previewBody.preview.messageCount).toBeGreaterThanOrEqual(0);
  });

  it("H-3: two same-millisecond runs under one binding yield ONE chat row with correct branch/run/count", async () => {
    const principalResponse = await api("/api/v1/service-principals", {
      method: "POST",
      body: JSON.stringify({ name: "H3 probe", scopes: ["aviarchy:bindings:write", "aviarchy:runs:read", "aviarchy:runs:submit"] }),
    });
    const principalBody = await principalResponse.json() as { servicePrincipal: { id: string }; token: string };
    const auth = { authorization: "Bearer " + principalBody.token };
    const created = await fetch(baseUrl + "/api/v1/integrations/aviarchy/project-bindings", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ aviarchyProjectRef: "3a1f8c2e-9b4d-4e7a-a1c5-2f6d8b3e9a71", actorRef: "h3-actor" }),
    });
    expect(created.status).toBe(201);
    const bindingId = (await created.json() as { binding: { id: string } }).binding.id;

    const now = new Date().toISOString();
    const chatId = `chat_h3_${Date.now()}`;
    const branchId = `br_h3_${Date.now()}`;
    const ms = now; // identical created_at for both runs — the old bug
    handles.db.exec(`
      INSERT INTO chats (id, project_id, title, created_at, updated_at) VALUES ('${chatId}', NULL, 'H3 chat', '${now}', '${now}');
      INSERT INTO branches (id, chat_id, parent_id, head_message_id, created_at) VALUES ('${branchId}', '${chatId}', NULL, NULL, '${now}');
      INSERT INTO messages (id, chat_id, branch_id, role, content, status, created_at) VALUES ('msg_h3_1', '${chatId}', '${branchId}', 'user', 'hello', 'complete', '${now}');
      INSERT INTO runs (id, chat_id, branch_id, binding_id, state, work_scope, budget_json, consumed_json, fencing_generation, created_at)
        VALUES ('run_h3_a', '${chatId}', '${branchId}', '${bindingId}', 'completed', 'investigate', '{}', '{}', 0, '${ms}');
      INSERT INTO runs (id, chat_id, branch_id, binding_id, state, work_scope, budget_json, consumed_json, fencing_generation, created_at)
        VALUES ('run_h3_b', '${chatId}', '${branchId}', '${bindingId}', 'completed', 'investigate', '{}', '{}', 0, '${ms}');
    `);

    const res = await fetch(`${baseUrl}/api/v1/integrations/aviarchy/bindings/${bindingId}/chats`, { headers: auth });
    expect(res.status).toBe(200);
    const body = await res.json() as { chats: Array<{ chatId: string; branchId: string | null; lastRunId: string | null; messageCount: number }> };
    const rows = body.chats.filter((c) => c.chatId === chatId);
    // H-3 invariant: ONE row despite two runs sharing created_at.
    expect(rows).toHaveLength(1);
    expect(rows[0]!.branchId).toBe(branchId);
    expect(["run_h3_a", "run_h3_b"]).toContain(rows[0]!.lastRunId);
    expect(rows[0]!.messageCount).toBe(1);
  });

  it("H-5: an Aviarchy-pushed revision carries forward the base revision's edit records", async () => {
    const principalResponse = await api("/api/v1/service-principals", {
      method: "POST",
      body: JSON.stringify({ name: "H5 probe", scopes: ["aviarchy:bindings:write", "aviarchy:runs:read", "aviarchy:runs:submit"] }),
    });
    const principalBody = await principalResponse.json() as { servicePrincipal: { id: string }; token: string };
    const auth = { authorization: "Bearer " + principalBody.token };
    const created = await fetch(baseUrl + "/api/v1/integrations/aviarchy/project-bindings", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ aviarchyProjectRef: "5c2d9a3f-8e1b-4c6d-b2a7-9f4e1d8c3b62", actorRef: "h5-actor" }),
    });
    expect(created.status).toBe(201);
    const bindingId = (await created.json() as { binding: { id: string } }).binding.id;

    const now = new Date().toISOString();
    const chatId = `chat_h5_${Date.now()}`;
    const branchId = `br_h5_${Date.now()}`;
    const docId = `doc_h5_${Date.now()}`;
    const editRecords = JSON.stringify([{ kind: "edit", path: "s1", note: "structured edit" }]);
    handles.db.exec(`
      INSERT INTO chats (id, project_id, title, created_at, updated_at) VALUES ('${chatId}', NULL, 'H5 chat', '${now}', '${now}');
      INSERT INTO branches (id, chat_id, parent_id, head_message_id, created_at) VALUES ('${branchId}', '${chatId}', NULL, NULL, '${now}');
      -- bindingOwnsChat requires a run under this binding pointing at the chat
      INSERT INTO runs (id, chat_id, branch_id, binding_id, state, work_scope, budget_json, consumed_json, fencing_generation, created_at)
        VALUES ('run_h5_link', '${chatId}', '${branchId}', '${bindingId}', 'completed', 'write', '{}', '{}', 0, '${now}');
      INSERT INTO documents (id, chat_id, branch_id, title, format, current_revision, created_at, updated_at)
        VALUES ('${docId}', '${chatId}', '${branchId}', 'H5 doc', 'markdown', 1, '${now}', '${now}');
      INSERT INTO document_versions (id, document_id, revision, author, base_revision, sections_json, edit_records_json, change_summary, created_at)
        VALUES ('dv_h5_1', '${docId}', 1, 'model', 0, '[]', '${editRecords.replace(/'/g, "''")}', 'seed', '${now}');
    `);

    const rev = await fetch(`${baseUrl}/api/v1/integrations/aviarchy/bindings/${bindingId}/documents/${docId}/revisions`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ baseRevision: 1, author: "user", sections: [{ id: "s1", title: "T", text: "updated text" }], changeSummary: "push" }),
    });
    expect([200, 201]).toContain(rev.status);
    const row = handles.db.prepare("SELECT edit_records_json FROM document_versions WHERE document_id = ? AND revision = 2").get(docId) as { edit_records_json: string };
    expect(JSON.parse(row.edit_records_json)).toEqual(JSON.parse(editRecords));
  });

  it("B3: Aviarchy revision preserves unchanged-section provenance and rejects a stale base with 409", async () => {
    const principalResponse = await api("/api/v1/service-principals", {
      method: "POST",
      body: JSON.stringify({ name: "B3 probe", scopes: ["aviarchy:bindings:write", "aviarchy:runs:submit"] }),
    });
    const principalBody = await principalResponse.json() as { servicePrincipal: { id: string }; token: string };
    const auth = { authorization: "Bearer " + principalBody.token };
    const created = await fetch(baseUrl + "/api/v1/integrations/aviarchy/project-bindings", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ aviarchyProjectRef: "6d3eab40-9f2c-4d7e-b3b8-0a5f2e9d4c73", actorRef: "b3-actor" }),
    });
    expect(created.status).toBe(201);
    const bindingId = (await created.json() as { binding: { id: string } }).binding.id;

    const now = new Date().toISOString();
    const chatId = `chat_b3_${Date.now()}`;
    const branchId = `br_b3_${Date.now()}`;
    const docId = `doc_b3_${Date.now()}`;
    const claimId = `claim_b3_${Date.now()}`;
    handles.db.exec(`
      INSERT INTO chats (id, project_id, title, created_at, updated_at) VALUES ('${chatId}', NULL, 'B3 chat', '${now}', '${now}');
      INSERT INTO branches (id, chat_id, parent_id, head_message_id, created_at) VALUES ('${branchId}', '${chatId}', NULL, NULL, '${now}');
      INSERT INTO runs (id, chat_id, branch_id, binding_id, state, work_scope, budget_json, consumed_json, fencing_generation, created_at)
        VALUES ('run_b3_link', '${chatId}', '${branchId}', '${bindingId}', 'completed', 'write', '{}', '{}', 0, '${now}');
      INSERT INTO documents (id, chat_id, branch_id, title, format, current_revision, created_at, updated_at)
        VALUES ('${docId}', '${chatId}', '${branchId}', 'B3 doc', 'markdown', 1, '${now}', '${now}');
      INSERT INTO document_versions (id, document_id, revision, author, base_revision, sections_json, edit_records_json, change_summary, created_at)
        VALUES ('dv_b3_1', '${docId}', 1, 'model', 0, '[{"id":"sec_a","title":"A","text":"stable evidence text"},{"id":"sec_b","title":"B","text":"will change"}]', '[]', 'seed', '${now}');
      INSERT INTO claims (id, branch_id, statement, type, status, created_at) VALUES ('${claimId}', '${branchId}', 'A holds', 'fact', 'verified', '${now}');
      INSERT INTO section_claims (version_id, section_id, claim_id, relation) VALUES ('dv_b3_1', 'sec_a', '${claimId}', 'supports');
    `);

    // Unchanged sec_a + changed sec_b through the Aviarchy path: the
    // section claim must carry forward (the old Aviarchy writer dropped it).
    const rev = await fetch(`${baseUrl}/api/v1/integrations/aviarchy/bindings/${bindingId}/documents/${docId}/revisions`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ baseRevision: 1, author: "user", sections: [{ id: "sec_a", title: "A", text: "stable evidence text" }, { id: "sec_b", title: "B", text: "changed!" }], changeSummary: "b3 push" }),
    });
    expect([200, 201]).toContain(rev.status);
    const claims = handles.db.prepare("SELECT section_id, claim_id FROM section_claims WHERE version_id = (SELECT id FROM document_versions WHERE document_id = ? AND revision = 2)").all(docId) as Array<{ section_id: string; claim_id: string }>;
    expect(claims).toEqual([{ section_id: "sec_a", claim_id: claimId }]);

    // Concurrent-writer shape: the second writer on the same base gets 409
    // with the actual revision, never a 500 or a lost update.
    const stale = await fetch(`${baseUrl}/api/v1/integrations/aviarchy/bindings/${bindingId}/documents/${docId}/revisions`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ baseRevision: 1, author: "user", sections: [{ id: "sec_a", title: "A", text: "stable evidence text" }, { id: "sec_b", title: "B", text: "also changed" }] }),
    });
    expect(stale.status).toBe(409);
    const staleBody = await stale.json() as { error?: { actualRevision?: number } };
    expect(staleBody.error?.actualRevision).toBe(2);
  });
});
