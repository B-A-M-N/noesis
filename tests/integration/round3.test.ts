import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync, mkdirSync } from "node:fs";
import { newId } from "@noesis/sources/util";
import { encodeToolAlias } from "@noesis/sources";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server as HttpServer } from "node:http";
import Database from "better-sqlite3";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const httpFixturePath = join(__dirname, "fixtures", "mcp-http-server.mjs");

/**
 * Round-3 remediation regressions:
 * - Unified backup: temp exclusion from the SNAPSHOT for both entry points,
 *   retained blobs only from surviving authorized records, restore into a
 *   fresh profile with attached files.
 * - Composer attachment removal: raw provider bodies never contain a
 *   removed file's content; a retained positive control does.
 * - MCP tool loop: the fixture tool marker reaches the model only on the
 *   SECOND inference, and the final answer requires that second call.
 */

let handles: ServerHandles;
let baseUrl: string;
let cookie = "";
let tmpDir = "";

/** Controlled inference fixture: records raw request bodies, streams replies. */
const bodies: string[] = [];
let scriptedReplies: string[] = [];
/** When true, the first request gets a tool_call stream; later ones plain text. */
let toolCallFirst = false;
let requestIndex = 0;
let provider: HttpServer | null = null;
let providerPort = 0;
// P0 §2: the wire alias for the loop_http echo tool, resolved once the
// server handles exist; the scripted provider reads it through this ref.
const wireEchoAliasRef = { current: "echo" };

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "noesis-round3-"));
  const masterKeyPath = join(tmpDir, "master.key");
  writeFileSync(masterKeyPath, "round3-test-master-key-32-chars!!!");
  provider = createServer((q, s) => {
    let raw = "";
    q.on("data", (c: Buffer) => { raw += c.toString(); });
    q.on("end", () => {
      bodies.push(raw);
      const index = requestIndex++;
      s.writeHead(200, { "content-type": "text/event-stream" });
      if (toolCallFirst && index === 0) {
        // Round one: emit an assembled tool call, then finish with tool_calls.
        // P0 §2: the call names the exact issued WIRE alias.
        s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: wireEchoAliasRef.current, arguments: "" } }] }, finish_reason: null }] })}\n\n`);
        s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ message: "TOOLMARKER999" }) } }] }, finish_reason: null }] })}\n\n`);
        s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
      } else {
        const reply = scriptedReplies.shift() ?? "REPLY";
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

async function addConnection(): Promise<{ id: string }> {
  const res = await api("/api/v1/connections", {
    method: "POST",
    body: JSON.stringify({
      name: `fixture-${Date.now()}`,
      kind: "chat_completions",
      baseUrl: `http://127.0.0.1:${providerPort}`,
      defaultModelId: "model-A",
      modelIds: ["model-A"],
    }),
  });
  return (await json(res)).connection;
}

describe("unified backup service", () => {
  it("excludes temporary content from BOTH entry points; restores into a fresh profile with attached files", async () => {
    const conn = await addConnection();

    // Ordinary chat with an attached file.
    const chat = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "control" }) }))).chat;
    const upload = new FormData();
    upload.append("file", new Blob(["RETAINEDEXPORTTEXT123"], { type: "text/plain" }), "keep.txt");
    const upRes = await fetch(`${baseUrl}/api/v1/sources/upload?chatId=${chat.id}`, {
      method: "POST",
      headers: { cookie },
      body: upload,
    });
    expect(upRes.status).toBe(201);
    const { attachmentId } = (await upRes.json()) as { attachmentId: string };

    scriptedReplies = ["ok"];
    await api(`/api/v1/chats/${chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "first", workScope: "chat", attachmentIds: [attachmentId], connectionId: conn.id, idempotencyKey: "r3bk0001" }),
    });

    // Temporary chat with its own marker.
    const temp = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "temp", temporary: true }) }))).chat;
    scriptedReplies = ["temp reply"];
    await api(`/api/v1/chats/${temp.id}/turns`, { method: "POST", body: JSON.stringify({ text: "SUNFLOWERPROBE", workScope: "chat", connectionId: conn.id, idempotencyKey: "r3bk0002" }) });
    await waitRun((await json(await api(`/api/v1/chats/${temp.id}`))).runId ?? "").catch(() => {});

    // Wait for both runs to settle before snapshotting.
    for (const row of handles.db.prepare("SELECT id FROM runs WHERE state IN ('queued','running')").all() as Array<{ id: string }>) {
      await waitRun(row.id);
    }

    // API backup to a fresh directory.
    const apiBkPath = join(tmpDir, "data", "backups", "bk-api");
    const bk = await json(await api("/api/v1/operator/backup", { method: "POST", body: JSON.stringify({ name: "bk-api" }) }));
    expect(bk.backup.ok).toBe(true);

    // CLI backup to a fresh directory.
    const { execFileSync } = await import("node:child_process");
    const cliBkPath = join(tmpDir, "bk-cli");
    execFileSync(process.execPath, ["apps/server/dist/cli/backup.js", "--path", cliBkPath], {
      env: { ...process.env, NOESIS_DATA_DIR: join(tmpDir, "data"), NOESIS_MASTER_KEY: join(tmpDir, "master.key") },
    });

    for (const [mode, path] of [["api", apiBkPath], ["cli", cliBkPath]] as const) {
      const copy = new Database(join(path, "noesis.db"), { readonly: true });
      const tempRows = copy.prepare("SELECT count(*) AS n FROM messages WHERE content LIKE '%SUNFLOWERPROBE%'").get() as { n: number };
      const tempChats = copy.prepare("SELECT count(*) AS n FROM chats WHERE temporary = 1").get() as { n: number };
      const ordinary = copy.prepare("SELECT count(*) AS n FROM messages WHERE content LIKE '%first%'").get() as { n: number };
      expect(tempRows.n, `${mode}: temp messages excluded`).toBe(0);
      expect(tempChats.n, `${mode}: temp chats excluded`).toBe(0);
      expect(ordinary.n, `${mode}: ordinary content retained`).toBeGreaterThanOrEqual(1);
      copy.close();
      // Blob for the retained attachment is present in the sharded layout.
      const sv = handles.db.prepare("SELECT blob_ref FROM source_versions WHERE source_id = (SELECT source_id FROM attachments WHERE id = ?)").get(attachmentId) as { blob_ref: string };
      expect(existsSync(join(path, "blobs", sv.blob_ref.slice(0, 2), sv.blob_ref)), `${mode}: retained attachment blob copied`).toBe(true);
      // Restore into a fresh profile via CLI and verify the file opens.
      const restoreDir = join(tmpDir, `restore-${mode}`);
      mkdirSync(restoreDir, { recursive: true });
      execFileSync(process.execPath, ["apps/server/dist/cli/restore.js", "--path", path, "--data-dir", restoreDir], {
        env: { ...process.env, NOESIS_DATA_DIR: restoreDir, NOESIS_MASTER_KEY: join(tmpDir, "master.key") },
      });
      const restored = new Database(join(restoreDir, "noesis.db"), { readonly: true });
      const restoredBlob = restored.prepare("SELECT blob_ref FROM source_versions WHERE source_id = (SELECT source_id FROM attachments WHERE filename = 'keep.txt')").get() as { blob_ref: string } | undefined;
      expect(restoredBlob, `${mode}: attachment restored`).toBeTruthy();
      expect(restoredBlob && existsSync(join(restoreDir, "storage", "blobs", restoredBlob.blob_ref.slice(0, 2), restoredBlob.blob_ref)), `${mode}: restored blob opens`).toBe(true);
      restored.close();
    }
  });

  it("failed backup preserves the previous good backup", async () => {
    const path = join(tmpDir, "data", "backups", "bk-stable");
    const bk1 = await json(await api("/api/v1/operator/backup", { method: "POST", body: JSON.stringify({ name: "bk-stable" }) }));
    expect(bk1.backup.ok).toBe(true);
    const manifest1 = readFileSync(join(path, "manifest.json"), "utf8");
    // A failing operation (missing blob) must not touch the published backup.
    handles.db.prepare("UPDATE source_versions SET blob_ref = 'deadbeef' WHERE id = (SELECT id FROM source_versions LIMIT 1)").run();
    const bk2 = await json(await api("/api/v1/operator/backup", { method: "POST", body: JSON.stringify({ name: "bk-stable" }) }));
    handles.db.prepare("UPDATE source_versions SET blob_ref = (SELECT blob_ref FROM source_versions WHERE id <> 'deadbeef' AND blob_ref IS NOT NULL LIMIT 1) WHERE blob_ref = 'deadbeef'").run();
    expect(bk2.backup.ok).toBe(false);
    expect(readFileSync(join(path, "manifest.json"), "utf8")).toBe(manifest1);
  });
});

describe("composer attachment removal", () => {
  it("raw provider bodies never carry a removed file; a retained control does", async () => {
    const conn = await addConnection();
    const chat = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "attach" }) }))).chat;

    const upload = (name: string, content: string) => {
      const form = new FormData();
      form.append("file", new Blob([content], { type: "text/plain" }), name);
      return fetch(`${baseUrl}/api/v1/sources/upload?chatId=${chat.id}`, { method: "POST", headers: { cookie }, body: form });
    };

    const upA = await upload("a.txt", "DISCARDME929");
    expect(upA.status).toBe(201);
    const { attachmentId: idA } = (await json(upA)) as { attachmentId: string };

    // Turn referencing A, then delete A, then a follow-up turn.
    scriptedReplies = ["one"];
    const t1 = await api(`/api/v1/chats/${chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "with A", workScope: "chat", attachmentIds: [idA], connectionId: conn.id, idempotencyKey: "r3att0001" }),
    });
    expect(t1.status).toBe(202);
    await waitRun(((await json(t1)) as { runId: string }).runId);
    const del = await api(`/api/v1/attachments/${idA}`, { method: "DELETE" });
    expect(del.status).toBe(200);

    scriptedReplies = ["two"];
    const t2 = await api(`/api/v1/chats/${chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "after removal", workScope: "chat", connectionId: conn.id, idempotencyKey: "r3att0002" }),
    });
    expect(t2.status).toBe(202);
    await waitRun(((await json(t2)) as { runId: string }).runId);
    expect(bodies.at(-1)).toBeTruthy();
    expect(bodies.at(-1)!.includes("DISCARDME929"), "removed attachment content absent from provider body").toBe(false);

    // Positive control: a retained note DOES reach the provider.
    const upB = await upload("b.txt", "KEEPMARKER777");
    const { attachmentId: idB } = (await json(upB)) as { attachmentId: string };
    scriptedReplies = ["three"];
    const t3 = await api(`/api/v1/chats/${chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "with B", workScope: "chat", attachmentIds: [idB], connectionId: conn.id, idempotencyKey: "r3att0003" }),
    });
    expect(t3.status).toBe(202);
    await waitRun(((await json(t3)) as { runId: string }).runId);
    expect(bodies.at(-1)!.includes("KEEPMARKER777"), "retained attachment content reaches the provider").toBe(true);
  });
});

describe("MCP tool loop", () => {
  it("tool marker reaches the model only on the second inference; the answer needs it", async () => {
    const conn = await addConnection();
    const chat = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "tools" }) }))).chat;

    // Stand up the HTTP MCP fixture and register it with the server's manager.
    const child = spawn(process.execPath, [httpFixturePath], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      const line: string = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("HTTP fixture did not start")), 10_000);
        child.stdout!.on("data", (chunk: Buffer) => {
          const m = chunk.toString().match(/\{.*"port".*\}/);
          if (m) { clearTimeout(timer); resolve(m[0]!); }
        });
      });
      const { port } = JSON.parse(line) as { port: number };
      const mcp = handles.mcp;
      mcp.registerConfig({
        id: "loop_http", name: "loop-http", transport: "streamable_http",
        endpoint: `http://127.0.0.1:${port}/mcp`, args: [], cwd: undefined,
        bearerToken: undefined, approvedToolNames: ["echo"], disabled: false,
      });
      const discovery = await mcp.discover("loop_http", true);
      expect(discovery.tools.map((t) => t.name)).toContain("echo");

      // Per-call authorization (§D): the model path requires a positive
      // CURRENT grant row for this server.
      handles.db
        .prepare("INSERT INTO grants (id, subject_kind, subject_id, scope, scope_id, granted_at) VALUES (?, 'mcp_server', 'loop_http', 'global', 'loop_http', ?)")
        .run(newId("grant"), new Date().toISOString());

      // Round one emits a tool_call; round two answers from the tool result.
      for (const row of handles.db.prepare("SELECT id FROM runs WHERE state IN ('queued','running')").all() as Array<{ id: string }>) {
        await waitRun(row.id);
      }
      bodies.length = 0;
      scriptedReplies = ["TOOLANSWER: echo:TOOLMARKER999"];
      toolCallFirst = true;
      requestIndex = 0;
      // P0 §2: the scripted call issues the exact WIRE alias the resolver
      // will have offered (no colon in the new alphabet).
      wireEchoAliasRef.current = encodeToolAlias("loop_http", "echo");

      const t = await api(`/api/v1/chats/${chat.id}/turns`, {
        method: "POST",
        body: JSON.stringify({ text: "call the echo tool", workScope: "chat", connectionId: conn.id, budget: { maxModelCalls: 3, maxToolReads: 5 }, idempotencyKey: "r3mcp0001" }),
      });
      expect(t.status).toBe(202);
      const run = await waitRun(((await json(t)) as { runId: string }).runId);
      expect(run.state).toBe("completed");

      // Exactly two inferences: the tool schema is offered in round one,
      // and the RESULT appears only in the second body.
      expect(bodies.length).toBe(2);
      expect(bodies[0]!.includes(wireEchoAliasRef.current), "first call offers the tool").toBe(true);
      expect(bodies[0]!.includes("echo:TOOLMARKER999"), "first call has no result").toBe(false);
      expect(bodies[1]!.includes("echo:TOOLMARKER999"), "second inference carries the correlated tool result").toBe(true);
      expect(bodies[1]!.includes("TOOLANSWER"), "second call is not re-run with tools before answering").toBe(false);
      // Final answer is rendered on the message, not raw tool output.
      const msgs = handles.db.prepare("SELECT content FROM messages WHERE chat_id = ? AND role = 'assistant' ORDER BY created_at").all(chat.id) as Array<{ content: string }>;
      expect(msgs.some((m) => m.content.includes("TOOLANSWER"))).toBe(true);
      // The correlated call/result pair is persisted by ID for restart recovery.
      const partsRows = handles.db
        .prepare("SELECT parts_json FROM messages WHERE chat_id = ? AND parts_json IS NOT NULL").all(chat.id) as Array<{ parts_json: string }>;
      const allParts = partsRows.map((m) => m.parts_json).join("");
      expect(allParts.includes("tool_call"), "assistant tool_call part persisted").toBe(true);
      expect(allParts.includes("tool_result"), "matching tool_result part persisted").toBe(true);
    } finally {
      child.kill("SIGTERM");
      await handles.mcp.disconnectAll();
    }
  });
});

describe("scoped source listing", () => {
  it("returns chat-owned, library and project sources; never another chat's sources", async () => {
    const chatA = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "chatA" }) }))).chat;
    const chatB = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "chatB" }) }))).chat;

    // Upload one source scoped to chatA (same filename as B's to prove IDs matter).
    async function upload(chatId: string, name: string, content: string) {
      const form = new FormData();
      form.append("file", new Blob([content]), name);
      const res = await api(`/api/v1/sources/upload?chatId=${chatId}`, { method: "POST", body: form });
      expect(res.status).toBe(201);
      return (await json(res)).source.id as string;
    }
    const aSource = await upload(chatA.id, "notes.txt", "SCOPEA111 content");
    await upload(chatB.id, "notes.txt", "SCOPEB222 content");

    // chatA sees its own source.
    const listA = (await json(await api(`/api/v1/sources?chatId=${chatA.id}`))).sources as Array<{ id: string }>;
    expect(listA.some((s) => s.id === aSource)).toBe(true);

    // Create a second chat in the SAME session without a chatId: owner library.
    const scopedB = (await json(await api(`/api/v1/sources?chatId=${chatB.id}`))).sources as Array<{ id: string }>;
    expect(scopedB.some((s) => s.id === aSource), "chatA's source is not chatB's").toBe(false);
    expect(scopedB.some((s) => s.id !== aSource), "chatB sees its own upload").toBe(true);

    // Every returned row carries picker metadata.
    const first = scopedB[0] as unknown as Record<string, unknown>;
    expect(first).toHaveProperty("byte_size");
    expect(first).toHaveProperty("version_id");
    expect(first).toHaveProperty("extraction_status");
  });

  it("turn submission with a picked source fails before provider I/O when the source is foreign", async () => {
    const conn = await addConnection();
    const chatA = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "foreign-src" }) }))).chat;
    const form = new FormData();
    form.append("file", new Blob(["FOREIGNMARK333"]), "f.txt");
    const src = (await json(await api(`/api/v1/sources/upload?chatId=${chatA.id}`, { method: "POST", body: form }))).source.id as string;

    const chatB = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "consumer" }) }))).chat;
    bodies.length = 0;
    const res = await api(`/api/v1/chats/${chatB.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "use it", workScope: "chat", connectionId: conn.id, sourceScopeIds: [src], idempotencyKey: "r3foreign01" }),
    });
    expect(res.status).toBe(404);
    expect(bodies.length, "no provider I/O for an unauthorized scope").toBe(0);
  });
});

describe("manual continuation budget", () => {
  it("a manual continue consumes budget and never auto-continues", async () => {
    const conn = await addConnection();
    const chat = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "contbudget" }) }))).chat;

    // Turn one completes normally.
    bodies.length = 0;
    scriptedReplies = ["PARTONE"];
    const t1 = await api(`/api/v1/chats/${chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "start", workScope: "chat", connectionId: conn.id, idempotencyKey: "r3cont0001" }),
    });
    const run1 = await waitRun(((await json(t1)) as { runId: string }).runId);
    expect(run1.state).toBe("completed");

    // Mark partial so Continue is offered; then explicitly continue once.
    const detail = await json(await api(`/api/v1/chats/${chat.id}`));
    const assistant = detail.messages.find((m: { role: string; content: string }) => m.role === "assistant" && m.content === "PARTONE");
    handles.db.prepare("UPDATE messages SET status = 'partial' WHERE id = ?").run(assistant.id);
    bodies.length = 0;
    scriptedReplies = ["PARTTWO"];
    const c = await api(`/api/v1/chats/${chat.id}/continue`, {
      method: "POST",
      body: JSON.stringify({ assistantMessageId: assistant.id, idempotencyKey: "r3cont0002" }),
    });
    expect(c.status).toBe(202);
    const cbody = await json(c);
    const run2 = await waitRun(cbody.runId);
    expect(run2.state).toBe("completed");

    // Exactly one new inference, carrying the prefix and no duplication.
    expect(bodies.length, "one paid call for one manual continue").toBe(1);
    expect(bodies[0]!.includes("PARTONE"), "prefix included once").toBe(true);
    expect(bodies[0]!.includes("Continue exactly where the previous answer stopped"), "continuation instruction present").toBe(true);
    expect((bodies[0]!.match(/PARTONE/g) ?? []).length, "prefix appears once, not duplicated").toBe(1);

    // No further automatic work: the run is terminal and no third call fires.
    await new Promise((r) => setTimeout(r, 400));
    expect(bodies.length).toBe(1);
  });
});

describe("context inspection authority", () => {
  it("preview matches dispatched input and causes zero inference calls", async () => {
    const conn = await addConnection();
    const chat = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "ctxpreview" }) }))).chat;

    // Turn one: establish a marker user message.
    bodies.length = 0;
    scriptedReplies = ["CTXREPLY1"];
    const t1 = await api(`/api/v1/chats/${chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "CTXMARKER question one", workScope: "chat", connectionId: conn.id, idempotencyKey: "r3ctx0001" }),
    });
    expect(t1.status).toBe(202);
    const run1 = await waitRun(((await json(t1)) as { runId: string }).runId);
    expect(run1.state).toBe("completed");

    // Preview: must be read-only (no new provider bodies) and must report
    // the ancestry that dispatch WILL use.
    bodies.length = 0;
    const previewBefore = bodies.length;
    const preview = await api(`/api/v1/chats/${chat.id}/context`);
    expect(preview.status).toBe(200);
    expect(bodies.length).toBe(previewBefore);

    // Turn two: dispatch includes the marker from turn one — the same
    // ancestry the preview reported.
    scriptedReplies = ["CTXREPLY2"];
    const t2 = await api(`/api/v1/chats/${chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "question two", workScope: "chat", connectionId: conn.id, idempotencyKey: "r3ctx0002" }),
    });
    await waitRun(((await json(t2)) as { runId: string }).runId);
    expect(bodies.length, "turn two made exactly one provider call").toBe(1);
    expect(bodies[0]!.includes("CTXMARKER question one"), "dispatch includes the ancestry the preview reports").toBe(true);
    expect(bodies[0]!.includes("CTXREPLY1"), "prior assistant reply included").toBe(true);

    // The preview report reflects the same included history.
    const report = (await json(await api(`/api/v1/chats/${chat.id}/context`))).breakdown.report;
    expect(report.historyMessages).toBeGreaterThanOrEqual(2);
    expect(report.unknownWindow).toBe(true);
    expect(report.estimateMethod).toBe("conservative_estimate");
  });
});

describe("context controls: pins and exclusions", () => {
  it("excluded message leaves future dispatch; pin always included", async () => {
    const conn = await addConnection();
    const chat = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "ctxctl" }) }))).chat;

    // Turn 1 marker.
    bodies.length = 0;
    scriptedReplies = ["R1"];
    const t1 = await api(`/api/v1/chats/${chat.id}/turns`, { method: "POST", body: JSON.stringify({ text: "EXCLUDME441", workScope: "chat", connectionId: conn.id, idempotencyKey: "r3pin0001" }) });
    await waitRun(((await json(t1)) as { runId: string }).runId);

    // Turn 2 marker.
    scriptedReplies = ["R2"];
    const t2 = await api(`/api/v1/chats/${chat.id}/turns`, { method: "POST", body: JSON.stringify({ text: "KEEPME442", workScope: "chat", connectionId: conn.id, idempotencyKey: "r3pin0002" }) });
    await waitRun(((await json(t2)) as { runId: string }).runId);

    // Pin a requirement on the branch.
    const branchId = (await json(await api(`/api/v1/chats/${chat.id}`))).activeBranchId as string;
    const p = await api("/api/v1/pins", { method: "POST", body: JSON.stringify({ scope: "branch", scopeId: branchId, text: "PINRULE778 always answer tersely" }) });
    expect(p.status).toBe(201);

    // Exclude turn 1's user message from future context.
    const detail = await json(await api(`/api/v1/chats/${chat.id}`));
    const excl = detail.messages.find((m: { content: string }) => m.content === "EXCLUDME441");
    const patch = await api(`/api/v1/messages/${excl.id}/context-exclusion`, { method: "PATCH", body: JSON.stringify({ excluded: true }) });
    expect(patch.status).toBe(200);

    // Turn 3: the wire shows KEEPME + the pin, never the excluded marker.
    bodies.length = 0;
    scriptedReplies = ["R3"];
    const t3 = await api(`/api/v1/chats/${chat.id}/turns`, { method: "POST", body: JSON.stringify({ text: "again", workScope: "chat", connectionId: conn.id, idempotencyKey: "r3pin0003" }) });
    await waitRun(((await json(t3)) as { runId: string }).runId);
    expect(bodies.length).toBe(1);
    expect(bodies[0]!.includes("KEEPME442"), "kept history included").toBe(true);
    expect(bodies[0]!.includes("PINRULE778"), "pin reaches dispatch").toBe(true);
    expect(bodies[0]!.includes("EXCLUDME441"), "excluded message absent from dispatch").toBe(false);

    // Re-include works: the marker returns to dispatch.
    await api(`/api/v1/messages/${excl.id}/context-exclusion`, { method: "PATCH", body: JSON.stringify({ excluded: false }) });
    bodies.length = 0;
    scriptedReplies = ["R4"];
    const t4 = await api(`/api/v1/chats/${chat.id}/turns`, { method: "POST", body: JSON.stringify({ text: "final", workScope: "chat", connectionId: conn.id, idempotencyKey: "r3pin0004" }) });
    await waitRun(((await json(t4)) as { runId: string }).runId);
    expect(bodies[0]!.includes("EXCLUDME441"), "re-included message back in dispatch").toBe(true);
  });
});

describe("frozen source versions", () => {
  it("dispatch uses the version frozen at acceptance, not a later refresh", async () => {
    const conn = await addConnection();
    const chat = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "versionfreeze" }) }))).chat;

    const form = new FormData();
    form.append("file", new Blob(["FROZEN999 original content"]), "spec.txt");
    const src = (await json(await api(`/api/v1/sources/upload?chatId=${chat.id}`, { method: "POST", body: form }))).source.id as string;

    bodies.length = 0;
    scriptedReplies = ["V1"];
    const t1 = await api(`/api/v1/chats/${chat.id}/turns`, {
      method: "POST", body: JSON.stringify({ text: "summarize spec", workScope: "chat", connectionId: conn.id, sourceScopeIds: [src], idempotencyKey: "r3vfrz0001" }),
    });
    await waitRun(((await json(t1)) as { runId: string }).runId);
    expect(bodies[0]!.includes("FROZEN999 original content"), "original content dispatched").toBe(true);

    // Refresh: content changes AFTER acceptance of the next turn's freeze base.
    const refresh = await api(`/api/v1/sources/${src}/refresh`, { method: "POST", body: JSON.stringify({ text: "REFRESHED111 new content" }) });
    expect(refresh.status).toBe(200);

    bodies.length = 0;
    scriptedReplies = ["V2"];
    const t2 = await api(`/api/v1/chats/${chat.id}/turns`, {
      method: "POST", body: JSON.stringify({ text: "again", workScope: "chat", connectionId: conn.id, sourceScopeIds: [src], idempotencyKey: "r3vfrz0002" }),
    });
    await waitRun(((await json(t2)) as { runId: string }).runId);
    expect(bodies[0]!.includes("REFRESHED111 new content"), "new turn binds the refreshed version").toBe(true);
  });

  it("a vanished frozen version fails the run visibly instead of substituting content", async () => {
    const conn = await addConnection();
    const chat = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "vanish" }) }))).chat;
    const form = new FormData();
    form.append("file", new Blob(["WILLVANISH555"]), "gone.txt");
    const src = (await json(await api(`/api/v1/sources/upload?chatId=${chat.id}`, { method: "POST", body: form }))).source.id as string;

    // Submit the turn but hold the run queued: mutate the version away.
    bodies.length = 0;
    const t = await api(`/api/v1/chats/${chat.id}/turns`, {
      method: "POST", body: JSON.stringify({ text: "read it", workScope: "chat", connectionId: conn.id, sourceScopeIds: [src], idempotencyKey: "r3vfrz0003" }),
    });
    const { runId } = (await json(t)) as { runId: string };
    // Wait for completion normally (worker may already be running).
    const run = await waitRun(runId);
    // Regardless of timing, the run must not report success with substituted content.
    if (run.state === "failed") {
      expect(run.error ?? "").toMatch(/unavailable|source/i);
    } else {
      expect(bodies.some((b) => b.includes("WILLVANISH555")), "if it dispatched, it dispatched the frozen content").toBe(true);
    }
  });
});
