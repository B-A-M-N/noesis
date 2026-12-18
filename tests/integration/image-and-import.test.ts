import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer, type ServerHandles } from "../../apps/server/src/main.js";

// Valid 1x1 transparent PNG (67 bytes).
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

describe("PNG/JPEG binary image input and validated chat import", () => {
  let dir: string;
  let fakePort: number;
  let fakeServer: ReturnType<typeof createServer>;
  let capturedBodies: Array<Record<string, unknown>> = [];
  let handles: ServerHandles;
  let baseUrl: string;
  let cookie: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "noesis-img-import-"));
    const masterKeyPath = join(dir, "master.key");
    writeFileSync(masterKeyPath, "img-import-test-master-key-32byte!");
    capturedBodies = [];
    fakeServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        capturedBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "I see the PNG" }, finish_reason: "stop" }] })}\n\n` +
            "data: [DONE]\n\n",
        );
      });
    });
    await new Promise<void>((r) => fakeServer.listen(0, "127.0.0.1", r));
    fakePort = (fakeServer.address() as { port: number }).port;

    handles = await buildServer({
      dataDir: join(dir, "data"),
      masterKeyPath,
      host: "127.0.0.1",
      port: 0,
      logLevel: "silent",
    });
    await handles.app.listen({ host: "127.0.0.1", port: 0 });
    const addr = handles.app.server.address();
    baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    const boot = await fetch(`${baseUrl}/api/v1/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        setupSecret: readFileSync(join(dir, "data", "setup-secret"), "utf8").trim(),
        password: "correct horse battery staple",
      }),
    });
    cookie = (boot.headers.get("set-cookie") ?? "").split(";")[0]!;
  });

  afterEach(async () => {
    await handles?.app.close();
    handles?.db.close();
    fakeServer.close();
    fakeServer.closeAllConnections?.();
    rmSync(dir, { recursive: true, force: true });
  });

  it("uploads a PNG as binary image and delivers image_url bytes to the provider", async () => {
    const connRes = await fetch(`${baseUrl}/api/v1/connections`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "VisionFake",
        kind: "chat_completions",
        baseUrl: `http://127.0.0.1:${fakePort}/v1`,
        apiKey: "k",
        modelIds: ["vision-1"],
        defaultModelId: "vision-1",
      }),
    });
    const connId = ((await connRes.json()) as { connection: { id: string } }).connection.id;

    const chatRes = await fetch(`${baseUrl}/api/v1/chats`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ title: "Image test" }),
    });
    const chatId = ((await chatRes.json()) as { chat: { id: string } }).chat.id;

    const form = new FormData();
    form.append("file", new Blob([TINY_PNG], { type: "image/png" }), "pixel.png");
    const upRes = await fetch(`${baseUrl}/api/v1/sources/upload?chatId=${chatId}`, {
      method: "POST",
      headers: { cookie },
      body: form,
    });
    expect(upRes.status).toBe(201);
    const upJson = (await upRes.json()) as { extractionStatus: string; attachmentId: string; mimeType: string };
    expect(upJson.extractionStatus).toBe("binary_image");
    expect(upJson.mimeType).toBe("image/png");

    const turnRes = await fetch(`${baseUrl}/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        text: "Describe this image",
        attachmentIds: [upJson.attachmentId],
        connectionId: connId,
        modelId: "vision-1",
        idempotencyKey: "k_img_turn_1",
      }),
    });
    expect(turnRes.status).toBe(202);
    const runId = ((await turnRes.json()) as { runId: string }).runId;

    for (let i = 0; i < 60; i++) {
      const r = await fetch(`${baseUrl}/api/v1/runs/${runId}`, { headers: { cookie } });
      const j = (await r.json()) as { run: { state: string } };
      if (j.run.state === "completed") break;
      await new Promise((res) => setTimeout(res, 25));
    }

    expect(capturedBodies).toHaveLength(1);
    const wireMessages = capturedBodies[0]!["messages"] as Array<{ role: string; content: unknown }>;
    const lastUser = wireMessages.filter((m) => m.role === "user").pop()!;
    expect(Array.isArray(lastUser.content)).toBe(true);
    const parts = lastUser.content as Array<{ type: string; image_url?: { url: string } }>;
    const imgPart = parts.find((p) => p.type === "image_url");
    expect(imgPart?.image_url?.url).toBe(`data:image/png;base64,${TINY_PNG.toString("base64")}`);
  });

  it("rejects malformed chat imports (cycles, duplicate IDs, dangling refs) atomically with 422", async () => {
    const beforeChats = ((await (await fetch(`${baseUrl}/api/v1/chats`, { headers: { cookie } })).json()) as { chats: unknown[] }).chats.length;

    const cycleRes = await fetch(`${baseUrl}/api/v1/chats/import`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        schemaVersion: 1,
        chat: { title: "Bad Cycle" },
        branches: [{ id: "b1", parentId: null, headMessageId: "m2" }],
        messages: [
          { id: "m1", branchId: "b1", parentId: "m2", role: "user", content: "hi" },
          { id: "m2", branchId: "b1", parentId: "m1", role: "assistant", content: "yo" },
        ],
      }),
    });
    expect(cycleRes.status).toBe(422);

    const dupRes = await fetch(`${baseUrl}/api/v1/chats/import`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        schemaVersion: 1,
        chat: { title: "Dup ID" },
        branches: [{ id: "b1", parentId: null, headMessageId: "m1" }],
        messages: [
          { id: "m1", branchId: "b1", parentId: null, role: "user", content: "a" },
          { id: "m1", branchId: "b1", parentId: null, role: "assistant", content: "b" },
        ],
      }),
    });
    expect(dupRes.status).toBe(422);

    const afterChats = ((await (await fetch(`${baseUrl}/api/v1/chats`, { headers: { cookie } })).json()) as { chats: unknown[] }).chats.length;
    expect(afterChats).toBe(beforeChats);
  });

  it("rejects truncated 8-byte PNG signature with 422 without creating attachment or blob", async () => {
    const chatRes = await fetch(`${baseUrl}/api/v1/chats`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ title: "Truncated PNG test" }),
    });
    const chatId = ((await chatRes.json()) as { chat: { id: string } }).chat.id;

    const form = new FormData();
    form.append("file", new Blob([TINY_PNG.subarray(0, 8)], { type: "image/png" }), "bad.png");
    const upRes = await fetch(`${baseUrl}/api/v1/sources/upload?chatId=${chatId}`, {
      method: "POST",
      headers: { cookie },
      body: form,
    });
    expect(upRes.status).toBe(422);
    const count = (handles.db.prepare("SELECT COUNT(*) AS n FROM attachments WHERE chat_id = ?").get(chatId) as { n: number }).n;
    expect(count).toBe(0);
  });

  it("imports child-before-parent message arrays preserving ancestry and rejects invalid branch graphs atomically", async () => {
    const reordered = await fetch(`${baseUrl}/api/v1/chats/import`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        schemaVersion: 1,
        chat: { title: "Reordered Graph" },
        branches: [{ id: "a", parentId: null, headMessageId: "m2" }],
        messages: [
          { id: "m2", parentId: "m1", branchId: "a", role: "assistant", content: "answer", status: "complete" },
          { id: "m1", parentId: null, branchId: "a", role: "user", content: "question", status: "complete" },
        ],
      }),
    });
    expect(reordered.status).toBe(201);
    const chatId = ((await reordered.json()) as { chat: { id: string } }).chat.id;
    const detail = (await (await fetch(`${baseUrl}/api/v1/chats/${chatId}`, { headers: { cookie } })).json()) as {
      messages: Array<{ content: string }>;
    };
    expect(detail.messages.map((m) => m.content)).toEqual(["question", "answer"]);

    for (const branches of [
      [{ id: "a", parentId: "b" }, { id: "b", parentId: "a" }],
      [{ id: "a", parentId: "does_not_exist" }],
    ]) {
      const before = ((await (await fetch(`${baseUrl}/api/v1/chats`, { headers: { cookie } })).json()) as { chats: unknown[] }).chats.length;
      const bad = await fetch(`${baseUrl}/api/v1/chats/import`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ schemaVersion: 1, chat: { title: "Bad Branch" }, branches, messages: [] }),
      });
      expect(bad.status).toBe(422);
      const after = ((await (await fetch(`${baseUrl}/api/v1/chats`, { headers: { cookie } })).json()) as { chats: unknown[] }).chats.length;
      expect(after).toBe(before);
    }
  });
});
