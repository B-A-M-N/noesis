import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server as HttpServer } from "node:http";
import { randomUUID, randomBytes } from "node:crypto";

/**
 * G · P1 — Stop blank successful answers.
 *
 * An empty Chat Completions stop, a refusal-only delta and a content-filter
 * finish must NOT produce a completed run with an empty complete assistant
 * row. A clean early EOF with partial text keeps its positive control:
 * partial status with the text preserved.
 */

let handles: ServerHandles;
let baseUrl: string;
let cookie = "";
let dir = "";
let prov: HttpServer;
let provPort = 0;
/** Scenario for the next request; reset per case. */
let scenario: "empty_stop" | "refusal_only" | "eof_partial" | "content_filter" = "empty_stop";

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body != null) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

async function json(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

async function waitRun(runId: string): Promise<{ state: string; error: string | null }> {
  for (let i = 0; i < 400; i++) {
    await new Promise((r) => setTimeout(r, 50));
    const row = handles.db.prepare("SELECT state, error FROM runs WHERE id = ?").get(runId) as
      | { state: string; error: string | null }
      | undefined;
    if (row && row.state !== "queued" && row.state !== "running") return row;
  }
  throw new Error("run did not settle");
}

function sse(frames: string[]): string {
  return `${frames.map((f) => `data: ${f}`).join("\n\n")}\n\ndata: [DONE]\n\n`;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "noesis-blank-guard-"));
  writeFileSync(join(dir, "master.key"), randomBytes(32).toString("hex"), { mode: 0o600 });
  prov = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const delta = (content: unknown, finish: string | null) =>
        JSON.stringify({ choices: [{ index: 0, delta: content, finish_reason: finish }] });
      switch (scenario) {
        case "empty_stop":
          res.end(sse([delta({}, null), delta({}, "stop")]));
          break;
        case "refusal_only":
          res.end(sse([delta({ refusal: "I cannot help with that." }, null), delta({}, "stop")]));
          break;
        case "content_filter":
          res.end(sse([delta({}, null), delta({}, "content_filter")]));
          break;
        case "eof_partial":
          // Clean early EOF with usable text: the transport closes before a
          // terminal frame arrives. Headers were already written above.
          res.end(`data: ${delta({ content: "Some partial text" }, null)}\n\n`);
          return;
      }
    });
  });
  await new Promise<void>((r) => prov.listen(0, "127.0.0.1", () => r()));
  provPort = (prov.address() as { port: number }).port;
  handles = await buildServer({
    dataDir: join(dir, "data"),
    masterKeyPath: join(dir, "master.key"),
    host: "127.0.0.1",
    port: 0,
    logLevel: "silent",
  });
  baseUrl = await handles.app.listen({ host: "127.0.0.1", port: 0 });
  const secret = readFileSync(join(dir, "data", "setup-secret"), "utf8").trim();
  const boot = await api("/api/v1/bootstrap", {
    method: "POST",
    body: JSON.stringify({ setupSecret: secret, password: "correct horse battery staple" }),
  });
  cookie = boot.headers.get("set-cookie")?.split(";")[0] ?? "";
});

afterAll(async () => {
  await handles?.app.close();
  handles?.db.close();
  prov.close();
  prov.closeAllConnections?.();
  rmSync(dir, { recursive: true, force: true });
});

async function sendAndSettle(text: string): Promise<{ state: string; error: string | null; content: string; status: string }> {
  const conn = (await json(await api("/api/v1/connections", {
    method: "POST",
    body: JSON.stringify({ name: `g-${randomUUID().slice(0, 6)}`, kind: "chat_completions", baseUrl: `http://127.0.0.1:${provPort}/v1`, modelIds: ["g-model"], defaultModelId: "g-model" }),
  }))) as { connection: { id: string } };
  const saved = (await json(await api(`/api/v1/connections/${conn.connection.id}/models`, {
    method: "POST",
    body: JSON.stringify({ modelIds: ["g-model"], defaultModelId: "g-model" }),
  }))) as { models: Array<{ id: string }> };
  const chat = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "g" }) }))) as { chat: { id: string } };
  const sent = await api(`/api/v1/chats/${chat.chat.id}/turns`, {
    method: "POST",
    body: JSON.stringify({ text, workScope: "chat", connectionId: conn.connection.id, modelRefId: saved.models[0]!.id, idempotencyKey: randomUUID() }),
  });
  expect(sent.status).toBe(202);
  const { runId } = (await sent.json()) as { runId: string };
  const state = await waitRun(runId);
  const row = handles.db
    .prepare("SELECT m.status, m.content FROM messages m JOIN runs r ON r.assistant_message_id = m.id WHERE r.id = ?")
    .get(runId) as { status: string; content: string };
  return { ...state, content: row.content, status: row.status };
}

describe("P1 blank answers are honest failures", () => {
  it("empty stop → partial with explanation, never complete/empty", async () => {
    scenario = "empty_stop";
    const r = await sendAndSettle("empty");
    expect(r.state).toBe("partial");
    expect(r.status).not.toBe("complete");
    expect(r.error ?? "").toMatch(/no usable output/i);
  });

  it("refusal-only → partial with explanation, refusal not rendered as success", async () => {
    scenario = "refusal_only";
    const r = await sendAndSettle("refusal");
    expect(r.state).toBe("partial");
    expect(r.status).not.toBe("complete");
    expect(r.error ?? "").toMatch(/no usable output/i);
  });

  it("content_filter finish → partial naming the filter", async () => {
    scenario = "content_filter";
    const r = await sendAndSettle("filtered");
    expect(r.state).toBe("partial");
    expect(r.error ?? "").toMatch(/content filter/i);
  });

  it("positive control: clean early EOF with partial text keeps partial + text", async () => {
    scenario = "eof_partial";
    const r = await sendAndSettle("eof");
    expect(r.state).toBe("partial");
    expect(r.content).toBe("Some partial text");
  });
});
