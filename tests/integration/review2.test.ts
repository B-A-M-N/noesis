import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { buildServer, type ServerHandles } from "../../apps/server/src/main.js";
import { Repository } from "../../apps/server/src/db/repository.js";

/**
 * Second-review regression suite: temporary-chat privacy, canonical streaming
 * IDs, transactional submit, budget boundary, Write output persistence.
 * Each test corresponds to a finding reproduced against 443a0f4.
 */

const tmp = mkdtempSync(join(tmpdir(), "review2-"));
writeFileSync(tmp + "/key", "review2-master-key-32-characters-long!");

let providerCalls: unknown[][] = [];
const providerStagePayloads: string[] = [];

const provider = http.createServer((q, s) => {
  let body = "";
  q.on("data", (c) => (body += c));
  q.on("end", () => {
    try {
      const parsed = JSON.parse(body) as { messages?: unknown[] };
      providerCalls.push(parsed.messages ?? []);
    } catch {
      providerCalls.push([]);
    }
    s.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
    const stagePayload = providerStagePayloads.length > 0 ? providerStagePayloads.shift()! : "REPLY";
    s.write(chunk({ choices: [{ index: 0, delta: { content: stagePayload } }] }));
    s.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    s.end("data: [DONE]\n\n");
  });
});

let handles: ServerHandles;
let baseUrl = "";
let cookie = "";

beforeAll(async () => {
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const addr = provider.address();
const providerPort = typeof addr === "object" && addr ? addr.port : 0;
  handles = await buildServer({
    dataDir: join(tmp, "data"),
    masterKeyPath: join(tmp, "key"),
    host: "127.0.0.1",
    port: 0,
    logLevel: "silent",
  });
  await handles.app.listen({ host: "127.0.0.1", port: 0 });
  const address = handles.app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
  const secret = readFileSync(join(tmp, "data", "setup-secret"), "utf8").trim();
  const boot = await api("bootstrap", { setupSecret: secret, password: "password-12345" }, "POST");
  expect(boot.status).toBe(201);
  await api("connections", { name: "rev2", kind: "chat_completions", baseUrl: `http://127.0.0.1:${providerPort}/v1`, modelIds: ["model-A", "local:8b"], defaultModelId: "model-A" }, "POST");
});

afterAll(async () => {
  await handles?.app.close();
  handles?.db.close();
  provider.close();
  provider.closeAllConnections?.();
  rmSync(tmp, { recursive: true, force: true });
});

function bodyOf<T>(raw: string = resBody): T {
  return JSON.parse(raw) as T;
}
let resBody = "";

async function api(path: string, payload?: unknown, method?: "POST" | "GET" | "PUT" | "DELETE"): Promise<Response> {
  const headers: Record<string, string> = {};
  if (payload != null) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  const res = await fetch(`${baseUrl}/api/v1/${path}`, {
    method: method ?? (payload != null ? "POST" : "GET"),
    headers,
    body: payload != null ? JSON.stringify(payload) : undefined,
  });
  const sc = res.headers.get("set-cookie");
  if (sc) cookie = sc.split(";")[0]!;
  resBody = await res.text();
  return res;
}

interface RunView {
  state: string;
  consumed_json: string;
  assistant_message_id?: string | null;
  error?: string | null;
}

async function waitRun(runId: string, maxMs = 8000): Promise<RunView> {
  const deadline = Date.now() + maxMs;
  for (;;) {
    await api(`runs/${runId}`);
    const run = bodyOf<{ run: RunView }>(resBody).run;
    if (!run || !["queued", "running"].includes(run.state)) return run;
    if (Date.now() > deadline) return run;
    await new Promise((r) => setTimeout(r, 100));
  }
}

interface ChatView {
  id: string;
  temporary?: number;
  temporary_expires_at?: string | null;
  title?: string;
}

describe("temporary chat privacy", () => {
  it("server assigns expiry even when the client sends only temporary=true", async () => {
    await api("chats", { temporary: true }, "POST");
    const chat = bodyOf<{ chat: ChatView }>(resBody).chat;
    expect(chat.temporary).toBe(1);
    expect(chat.temporary_expires_at).not.toBeNull();
  });

  it("clamps an excessive client TTL to the server maximum", async () => {
    await api("chats", { temporary: true, temporaryTtlMinutes: 24 * 365 }, "POST");
    const chat = bodyOf<{ chat: ChatView }>(resBody).chat;
    expect(chat.temporary_expires_at).not.toBeNull();
    const max = Date.now() + 24 * 60 * 60 * 1000;
    expect(Date.parse(chat.temporary_expires_at ?? "")).toBeLessThanOrEqual(max + 5000);
  });

  it("temporary markers are excluded from ordinary search; permanent control chat is found", async () => {
    await api("chats", { temporary: true, temporaryTtlMinutes: 60 }, "POST");
    const temp = bodyOf<{ chat: ChatView }>().chat;
    await api(`chats/${temp.id}/turns`, { text: "ORCHIDTEMPMARKER unique", workScope: "chat", idempotencyKey: "tempkey-0001" }, "POST");
    await api("chats", { title: "control" }, "POST");
    const ctl = bodyOf<{ chat: ChatView }>().chat;
    await api(`chats/${ctl.id}/turns`, { text: "DAFFODILCONTROL unique", workScope: "chat", idempotencyKey: "ctlkey-0001" }, "POST");
    await new Promise((r) => setTimeout(r, 600));
    await api("search?q=ORCHIDTEMPMARKER");
    expect(resBody).not.toContain("ORCHIDTEMPMARKER");
    await api("search?q=DAFFODILCONTROL");
    expect(resBody).toContain("DAFFODILCONTROL");
  });

  it("purges expired temporary chats including dependents and FTS rows without listing", async () => {
    await api("chats", { temporary: true, temporaryTtlMinutes: 60 }, "POST");
    const temp = bodyOf<{ chat: ChatView }>().chat;
    const chatId = temp.id;
    await api(`chats/${chatId}/turns`, { text: "expiring marker text", workScope: "chat", idempotencyKey: "tempkey-0002" }, "POST");
    // Do NOT call listChats: purge must happen independently.
    handles.db.prepare("UPDATE chats SET temporary_expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), chatId);
    const repo = new Repository(handles.db);
    const purged = repo.conversations.purgeExpiredTemporaryChats(new Date().toISOString());
    expect(purged).toBeGreaterThanOrEqual(1);
    const row = handles.db.prepare("SELECT id FROM chats WHERE id = ?").get(chatId);
    expect(row).toBeUndefined();
    const msgs = handles.db.prepare("SELECT id FROM messages WHERE chat_id = ?").all(chatId);
    expect(msgs.length).toBe(0);
    const fts = handles.db.prepare("SELECT count(*) AS n FROM message_fts WHERE message_id NOT IN (SELECT id FROM messages)").get() as { n: number };
    expect(fts.n).toBe(0);
  });

  it("backup excludes temporary chat rows and their FTS entries", async () => {
    const backupDir = join(tmp, "data", "backups", "backup");
    await api("operator/backup", { name: "backup" }, "POST");
    const backupResult = bodyOf<{ backup: { ok: boolean; message: string } }>();
    if (!backupResult.backup.ok) throw new Error("backup failed: " + backupResult.backup.message);
    expect(backupResult.backup.ok).toBe(true);
    const Database = (await import("better-sqlite3")).default;
    const backupDb = new Database(join(backupDir, "noesis.db"), { readonly: true });
    const tempCount = backupDb.prepare("SELECT count(*) AS n FROM chats WHERE temporary = 1").get() as { n: number };
    const tempFts = backupDb.prepare("SELECT count(*) AS n FROM message_fts WHERE message_id NOT IN (SELECT id FROM messages)").get() as { n: number };
    const hasMarkers = backupDb.prepare("SELECT count(*) AS n FROM messages WHERE content LIKE '%ORCHIDTEMPMARKER%'").get() as { n: number };
    expect(tempCount.n).toBe(0);
    expect(tempFts.n).toBe(0);
    expect(hasMarkers.n).toBe(0);
    const ctl = backupDb.prepare("SELECT count(*) AS n FROM messages WHERE content LIKE '%DAFFODILCONTROL%'").get() as { n: number };
    expect(ctl.n).toBeGreaterThanOrEqual(1);
    backupDb.close();
  });
});

describe("bootstrap requires the locally issued secret", () => {
  it("rejects a wrong secret on an unbootstrapped instance and accepts the issued one", async () => {
    const t2 = mkdtempSync(join(tmpdir(), "rev2b-"));
    writeFileSync(t2 + "/key", "review2b-master-key-32-characters!");
    const { buildServer } = await import("../../apps/server/src/main.js");
    const h2 = await buildServer({ dataDir: join(t2, "data"), masterKeyPath: join(t2, "key"), host: "127.0.0.1", port: 0, logLevel: "silent" });
    await h2.app.listen({ host: "127.0.0.1", port: 0 });
    const base2 = `http://127.0.0.1:${h2.app.server.address().port}`;
    const bad = await fetch(base2 + "/api/v1/bootstrap", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ setupSecret: "wrong-secret-value", password: "password-12345" }) });
    expect(bad.status).toBe(403);
    const issued = readFileSync(join(t2, "data", "setup-secret"), "utf8").trim();
    expect(issued.startsWith("noesis-setup-")).toBe(true);
    const good = await fetch(base2 + "/api/v1/bootstrap", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ setupSecret: issued, password: "password-12345" }) });
    expect(good.status).toBe(201);
    h2.worker.stop();
    await h2.app.close();
    h2.db.close();
    rmSync(t2, { recursive: true, force: true });
  });
});

describe("streaming and transactional submit", () => {
  it("returns server IDs and persists a canonical assistant row", async () => {
    await api("chats", { title: "ids" }, "POST");
    const chat = bodyOf<{ chat: ChatView }>(resBody).chat;
    const t = await api(`chats/${chat.id}/turns`, { text: "ids check", workScope: "chat", idempotencyKey: "idskey-0001" }, "POST");
    expect(t.status).toBe(202);
    const turn = bodyOf<{ userMessageId: string; messageId: string; runId: string; stateVersion: number }>(resBody);
    expect(turn.userMessageId).toBeTruthy();
    expect(turn.messageId).toBeTruthy();
    expect(turn.stateVersion).toBeGreaterThanOrEqual(1);
    const runRow = handles.db.prepare("SELECT assistant_message_id FROM runs WHERE id = ?").get(turn.runId) as { assistant_message_id: string };
    expect(runRow.assistant_message_id).toBe(turn.messageId);
    await waitRun(turn.runId);
    const msg = handles.db.prepare("SELECT content, status FROM messages WHERE id = ?").get(turn.messageId) as { content: string; status: string };
    expect(msg.content).toBe("REPLY");
    expect(msg.status).toBe("complete");
  });

  it("a failed selection (no model resolvable) leaves title, head and messages untouched", async () => {
    await api("connections", { name: "nomodel", kind: "chat_completions", baseUrl: `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1`, modelIds: [] }, "POST");
    const nomodelId = bodyOf<{ connection: { id: string } }>(resBody).connection.id;
    await api("chats", { title: "pristine" }, "POST");
    const chatId = bodyOf<{ chat: ChatView }>(resBody).chat.id;
    const r = await api(`chats/${chatId}/turns`, { text: "should not persist", workScope: "chat", connectionId: nomodelId, idempotencyKey: "failkey-0001" }, "POST");
    expect(r.status).toBe(422);
    const detail = await api(`chats/${chatId}`);
    const after = bodyOf<{ chat: ChatView }>(resBody);
    expect(after.chat.title).toBe("pristine");
    const msgs = handles.db.prepare("SELECT id FROM messages WHERE chat_id = ?").all(chatId);
    expect(msgs.length).toBe(0);
    void detail;
    // Idempotent retry: same rejection, still no mutation.
    const r2 = await api(`chats/${chatId}/turns`, { text: "should not persist", workScope: "chat", connectionId: nomodelId, idempotencyKey: "failkey-0001" }, "POST");
    expect(r2.status).toBe(422);
    const msgs2 = handles.db.prepare("SELECT id FROM messages WHERE chat_id = ?").all(chatId);
    expect(msgs2.length).toBe(0);
  });

  it("stale head 409 does not mutate", async () => {
    await api("chats", { title: "stalehead" }, "POST");
    const chatId = bodyOf<{ chat: ChatView }>(resBody).chat.id;
    const t1 = await api(`chats/${chatId}/turns`, { text: "first", workScope: "chat", idempotencyKey: "stalekey-0001" }, "POST");
    expect(t1.status).toBe(202);
    await waitRun(bodyOf<{ runId: string }>(resBody).runId);
    const stale = await api(`chats/${chatId}/turns`, { text: "stale submit", workScope: "chat", expectedHeadMessageId: "msg_does_not_exist", idempotencyKey: "stalekey-0002" }, "POST");
    expect(stale.status).toBe(409);
    const msgs = handles.db.prepare("SELECT content FROM messages WHERE chat_id = ? AND role = 'user'").all(chatId) as Array<{ content: string }>;
    expect(msgs.map((m) => m.content)).not.toContain("stale submit");
  });

  it("GET chat returns exactly one ordered ancestor path after branching", async () => {
    await api("chats", { title: "branchy" }, "POST");
    const chatId = bodyOf<{ chat: ChatView }>(resBody).chat.id;
    await api(`chats/${chatId}/turns`, { text: "base message", workScope: "chat", idempotencyKey: "brkey-0001" }, "POST");
    await new Promise((r) => setTimeout(r, 400));
    await api(`chats/${chatId}`);
    const detail1 = bodyOf<{ activeBranchId: string; messages: Array<{ id: string; role: string }> }>(resBody);
    const assistant = detail1.messages.find((m) => m.role === "assistant");
    expect(assistant).toBeDefined();
    await api(`chats/${chatId}/branches`, { fromMessageId: assistant!.id, mode: "branch", idempotencyKey: "brkey-0002" }, "POST");
    await api(`chats/${chatId}`);
    const detail2 = bodyOf<{ activeBranchId: string; messages: Array<{ id: string }>; branches: unknown[] }>(resBody);
    expect(detail2.messages.length).toBe(detail1.messages.length);
    expect(detail2.activeBranchId).not.toBe(detail1.activeBranchId);
  });
});

describe("budget boundary and attempt journaling", () => {
  it("respects maxModelCalls=1 with one outbound request and one received attempt", async () => {
    await api("chats", { title: "budget" }, "POST");
    const chatId = bodyOf<{ chat: ChatView }>(resBody).chat.id;
    // Drain any runs still in flight from earlier tests so the count is exact.
    const pending = handles.db.prepare("SELECT id, state FROM runs WHERE state IN ('queued','running')").all() as Array<{ id: string; state: string }>;
    for (const p of pending) await waitRun(p.id, 10_000);
    const before = providerCalls.length;
    const t = await api(`chats/${chatId}/turns`, { text: "budget check", workScope: "chat", budget: { maxModelCalls: 1 }, idempotencyKey: "budkey-0001" }, "POST");
    expect(t.status).toBe(202);
    const runId = bodyOf<{ runId: string }>(resBody).runId;
    const run = await waitRun(runId);
    expect(providerCalls.length - before).toBe(1);
    // The RunView mapper exposes parsed consumption (F).
    const consumed = (typeof run.consumed_json === "string" ? JSON.parse(run.consumed_json) : run.consumed) as { modelCalls: number };
    expect(consumed.modelCalls).toBe(1);
    const attempts = handles.db.prepare("SELECT state, outcome_unknown FROM attempts WHERE run_id = ?").all(runId) as Array<{ state: string; outcome_unknown: number }>;
    expect(attempts.length).toBe(1);
    expect(attempts[0]!.state).toBe("received");
    expect(attempts[0]!.outcome_unknown).toBe(0);
  });

  it("malformed first Write stage burns the budget; later stages cannot dispatch", async () => {
    await api("chats", { title: "malformed" }, "POST");
    const chatId = bodyOf<{ chat: ChatView }>(resBody).chat.id;
    providerCalls.length = 0;
    providerStagePayloads.length = 0;
    providerStagePayloads.push("not json at all {");
    const t = await api(`chats/${chatId}/turns`, { text: "write malformed", workScope: "write", budget: { maxModelCalls: 1 }, idempotencyKey: "malkey-0001" }, "POST");
    expect(t.status).toBe(202);
    const runId = bodyOf<{ runId: string }>(resBody).runId;
    const run = await waitRun(runId, 10_000);
    expect(providerCalls.length).toBe(1);
    expect(run.state).toBe("partial");
    const attempts = handles.db.prepare("SELECT state, outcome_unknown FROM attempts WHERE run_id = ?").all(runId) as Array<{ state: string; outcome_unknown: number }>;
    expect(attempts.every((a) => a.state !== "dispatched")).toBe(true);
    expect(attempts.every((a) => a.outcome_unknown === 0 || a.state === "uncertain")).toBe(true);
  });
});

describe("Write output persistence", () => {
  it("valid Write run renders edits, persists a document revision, markers reach the user", async () => {
    await api("chats", { title: "writedoc" }, "POST");
    const chatId = bodyOf<{ chat: ChatView }>(resBody).chat.id;
    providerCalls.length = 0;
    providerStagePayloads.length = 0;
    providerStagePayloads.push(
      JSON.stringify({ question: "q", intendedDecision: null, scope: [], explicitConstraints: [], userStatements: [], workingAssumptions: [], hypotheticals: [], requestedOutput: null, focusedQuestion: null }),
      JSON.stringify({ evidence: [], inaccessibleSources: [], coverageLimits: [] }),
      JSON.stringify({ alternatives: [], recommendation: "COMPAREMARK", rationale: "why" }),
      JSON.stringify({ answer: "SYNTHMARK", strongestSupport: "none", consequentialUncertainties: [], conditions: [], coverageSummary: "full", reviewStatus: "omitted", observedFacts: [], hypotheses: [], userSelections: [], recommendations: [] }),
      JSON.stringify({ edits: [{ id: "E1", requires: [], targetPath: "new.ts", targetKind: "proposed", symbol: null, anchor: null, currentBehavior: "none", requiredChange: "EDITMARK", rationale: "test", affectedCallers: [], unchangedInvariants: [], expectedFailureHandling: "stop", evidence: [], blockedBy: [], tests: [] }] }),
    );
    const t = await api(`chats/${chatId}/turns`, { text: "write valid", workScope: "write", idempotencyKey: "wrkey-0001" }, "POST");
    expect(t.status).toBe(202);
    const runId = bodyOf<{ runId: string }>(resBody).runId;
    const run = await waitRun(runId, 12_000);
    expect(run.state).toBe("completed");
    const msg = handles.db.prepare("SELECT content FROM messages WHERE id = ?").get(run.assistant_message_id ?? run.assistantMessageId) as { content: string };
    expect(msg.content).toContain("EDITMARK");
    expect(msg.content).toContain("SYNTHMARK");
    expect(msg.content).not.toContain("COMPAREMARK");
    // Correlate by the run's published document version (audit: never
    // "the newest row" across the whole table).
    const runDocVersion = handles.db.prepare("SELECT generated_document_version_id FROM runs WHERE id = ?").get(runId) as { generated_document_version_id: string | null };
    expect(runDocVersion.generated_document_version_id).toBeTruthy();
    const version = handles.db.prepare("SELECT sections_json FROM document_versions WHERE id = ?").get(runDocVersion.generated_document_version_id) as { sections_json: string };
    expect(version.sections_json).toContain("EDITMARK");
    const docRow = handles.db.prepare("SELECT document_id AS id FROM document_versions WHERE id = ?").get(runDocVersion.generated_document_version_id) as { id: string };
    await api(`documents/${docRow.id}`);
    expect(JSON.parse(resBody) as { revisions: unknown[] }).toHaveProperty("revisions");
    expect(resBody).toContain("EDITMARK");
  });
});



describe("per-section evidence carry-forward (§F explicit mapping)", () => {
  it("the synthesis supportedByEvidence binds the claim to the Synthesis section; an appended editorial note keeps the original evidence and inherits none", async () => {
    const marker = "SECTIONCARRYMARK741";
    // Dedicated fixture routed by CONTENT (connection tests also reach it):
    // the synthesis stage is recognized by its system prompt.
    const frameReply = JSON.stringify({ question: "q", intendedDecision: null, scope: [], explicitConstraints: [], userStatements: [], workingAssumptions: [], hypotheticals: [], requestedOutput: null, focusedQuestion: null });
    const evidenceReply = JSON.stringify({ evidence: [{ sourceLocator: "upload", excerpt: marker + " confirmed", claim: "The marker was confirmed by the source", claimType: "observation", supportsOrConflicts: "supports" }], inaccessibleSources: [], coverageLimits: [] });
    const comparisonReply = JSON.stringify({ alternatives: [], recommendation: "rec", rationale: "why" });
    const editsReply = JSON.stringify({ edits: [] });
    let capturedSynthesisCited: string[] | null = null;
    const seen: string[] = [];
    const sse = (res: import("node:http").ServerResponse, reply: string) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: { content: reply } }] }) + "\n\n");
      res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "\n\n");
      res.end("data: [DONE]\n\n");
    };
    const fixture = http.createServer((q, s) => {
      let body = "";
      q.on("data", (c) => (body += c));
      q.on("end", () => {
        seen.push(body.slice(0, 4000));
        if (body.includes("You synthesize a final answer")) {
          const m = body.match(/\[ev_[a-z0-9_]+\]/);
          capturedSynthesisCited = m ? [m[0].slice(1, -1)] : [];
          sse(s, JSON.stringify({ answer: "SYNTHCARRY", supportedByEvidence: capturedSynthesisCited, strongestSupport: "the marker", consequentialUncertainties: [], conditions: [], coverageSummary: "full", reviewStatus: "completed", observedFacts: [], hypotheses: [], userSelections: [], recommendations: [] }));
          return;
        }
        if (body.includes("You frame engineering questions")) { sse(s, frameReply); return; }
        if (body.includes("You extract evidence")) { sse(s, evidenceReply); return; }
        if (body.includes("You produce exact edit notes")) { sse(s, editsReply); return; }
        if (body.includes("You compare")) { sse(s, comparisonReply); return; }
        sse(s, editsReply);
      });
    });
    await new Promise<void>((r) => fixture.listen(0, "127.0.0.1", r));
    const fport = (fixture.address() as { port: number }).port;
    await api("connections", { name: "carry-" + Date.now(), kind: "chat_completions", baseUrl: "http://127.0.0.1:" + fport + "/v1", modelIds: ["carry-model"], defaultModelId: "carry-model" }, "POST");
    const conn = JSON.parse(resBody) as { connection: { id: string } };
    await api("chats", { title: "sectioncarry" }, "POST");
    const chatId = bodyOf<{ chat: ChatView }>(resBody).chat.id;
    await api("sources", { kind: "text", chatId, title: "carry-source.txt", text: "policy line one. " + marker + " confirmed." }, "POST");
    const srcId = (JSON.parse(resBody) as { source: { id: string } }).source.id;
    const t = await api("chats/" + chatId + "/turns", { text: "write with evidence", workScope: "write", connectionId: conn.connection.id, modelId: "carry-model", sourceScopeIds: [srcId], idempotencyKey: "carrykey-" + Date.now(), budget: { maxModelCalls: 8, maxToolReads: 2, maxWallClockMs: 120000 } }, "POST");
    expect(t.status).toBe(202);
    const runId = bodyOf<{ runId: string }>(resBody).runId;
    const run = await waitRun(runId, 12_000);
    expect(run.state, JSON.stringify({ e: run.error, cited: capturedSynthesisCited, seen })).toBe("completed");
    expect(capturedSynthesisCited).not.toBeNull();
    expect(capturedSynthesisCited!.length).toBe(1);
    const docRow = handles.db.prepare("SELECT id FROM documents ORDER BY created_at DESC LIMIT 1").get() as { id: string };
    expect(docRow).toBeDefined();
    const rev1 = handles.db.prepare("SELECT id FROM document_versions WHERE document_id = ? AND revision = 1").get(docRow.id) as { id: string };
    const edges = handles.db.prepare("SELECT section_id, claim_id, relation FROM section_claims WHERE version_id = ?").all(rev1.id) as Array<{ section_id: string; claim_id: string; relation: string }>;
    expect(edges.length).toBe(1);
    const sectionsJson = handles.db.prepare("SELECT sections_json FROM document_versions WHERE id = ?").get(rev1.id) as { sections_json: string };
    const sections = JSON.parse(sectionsJson.sections_json) as Array<{ id: string; title: string; text: string }>;
    const synthesis = sections.find((sec) => sec.title === "Synthesis")!;
    expect(synthesis).toBeDefined();
    expect(edges[0]!.section_id).toBe(synthesis.id);
    // Editorial append: only a new section; the Synthesis section unchanged.
    const next = sections.map((sec) => ({ id: sec.id, title: sec.title, text: sec.text }));
    next.push({ id: "note-new", title: "Note", text: "An unrelated editorial note." });
    const put = await api("documents/" + docRow.id + "/revisions", { baseRevision: 1, author: "user", sections: next, editRecords: [], changeSummary: "append note" }, "POST");
    expect(put.status).toBe(200);
    const rev2 = handles.db.prepare("SELECT id FROM document_versions WHERE document_id = ? AND revision = 2").get(docRow.id) as { id: string };
    const edges2 = handles.db.prepare("SELECT section_id, claim_id, relation FROM section_claims WHERE version_id = ?").all(rev2.id) as Array<{ section_id: string; claim_id: string; relation: string }>;
    expect(edges2.length).toBe(1);
    expect(edges2[0]!.section_id).toBe(synthesis.id);
    fixture.closeAllConnections?.();
    await new Promise<void>((r) => fixture.close(() => r()));
  });
});
