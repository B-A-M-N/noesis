import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer, type ServerHandles } from "../../apps/server/src/main.js";
import { createBackup, restoreBackup } from "../../apps/server/src/db/backup-service.js";
import { decodeAndValidateImage, encodeRgbaPng } from "../../apps/server/src/storage/images.js";

describe("Stage 1: Image backup/restore, sharp decoding, EXIF orientation, and vision enforcement", () => {
  let dir: string;
  let fakePort: number;
  let fakeServer: ReturnType<typeof createServer>;
  let capturedBodies: Array<Record<string, unknown>> = [];
  let handles: ServerHandles;
  let baseUrl: string;
  let cookie: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "noesis-stage1-img-"));
    const masterKeyPath = join(dir, "master.key");
    writeFileSync(masterKeyPath, "stage1-img-test-master-key-32byte!");
    capturedBodies = [];
    fakeServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        capturedBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }] })}\n\n` +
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

  async function makeTestPng(r: number, g: number, b: number, w = 8, h = 6): Promise<Buffer> {
    const rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      rgba[i * 4] = r;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = b;
      rgba[i * 4 + 3] = 255;
    }
    return encodeRgbaPng(rgba, w, h);
  }

  it("standalone image attachment survives backup and restore into an isolated profile, while temp-only images are excluded", async () => {
    const permPng = await makeTestPng(20, 120, 220, 10, 8);
    const tempOnlyPng = await makeTestPng(240, 10, 10, 6, 6);

    const permChat = ((await (await fetch(`${baseUrl}/api/v1/chats`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ title: "Persistent Image Chat" }),
    })).json()) as { chat: { id: string } }).chat;

    const tempChat = ((await (await fetch(`${baseUrl}/api/v1/chats`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ title: "Temp Image Chat", temporary: true }),
    })).json()) as { chat: { id: string } }).chat;

    // Upload persistent image
    const f1 = new FormData();
    f1.append("file", new Blob([permPng], { type: "image/png" }), "perm.png");
    const up1 = await fetch(`${baseUrl}/api/v1/sources/upload?chatId=${permChat.id}`, {
      method: "POST",
      headers: { cookie },
      body: f1,
    });
    expect(up1.status).toBe(201);
    const up1Json = (await up1.json()) as { attachmentId: string; width: number; height: number; pixelHash: string };
    expect(up1Json.width).toBe(10);
    expect(up1Json.height).toBe(8);

    // Upload temp-only image
    const f2 = new FormData();
    f2.append("file", new Blob([tempOnlyPng], { type: "image/png" }), "temp.png");
    const up2 = await fetch(`${baseUrl}/api/v1/sources/upload?chatId=${tempChat.id}`, {
      method: "POST",
      headers: { cookie },
      body: f2,
    });
    expect(up2.status).toBe(201);

    // Run unified backup
    const backupDir = join(dir, "backup");
    const bRes = await createBackup(handles.db, join(dir, "data"), backupDir);
    expect(bRes.ok).toBe(true);
    expect((bRes.blobs ?? 0)).toBeGreaterThanOrEqual(1);

    // Restore into a completely fresh data dir with NO access to original blobs
    const restoredDataDir = join(dir, "restored-data");
    const preRestoreHandles = await buildServer({
      dataDir: restoredDataDir,
      masterKeyPath: join(dir, "master.key"),
      host: "127.0.0.1",
      port: 0,
      logLevel: "silent",
    });
    const rRes = await restoreBackup(preRestoreHandles.db, join(restoredDataDir, "noesis.db"), join(restoredDataDir, "storage"), backupDir);
    await preRestoreHandles.app.close();
    preRestoreHandles.db.close();
    expect(rRes.ok).toBe(true);

    // Boot a fresh server on restoredDataDir and fetch the authorized image bytes
    const restoredHandles = await buildServer({
      dataDir: restoredDataDir,
      masterKeyPath: join(dir, "master.key"),
      host: "127.0.0.1",
      port: 0,
      logLevel: "silent",
    });
    try {
      await restoredHandles.app.listen({ host: "127.0.0.1", port: 0 });
      const rAddr = restoredHandles.app.server.address();
      const rUrl = `http://127.0.0.1:${typeof rAddr === "object" && rAddr ? rAddr.port : 0}`;

      const login = await fetch(`${rUrl}/api/v1/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "correct horse battery staple" }),
      });
      expect(login.status).toBe(200);
      const rCookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;

      const imgRes = await fetch(`${rUrl}/api/v1/attachments/${up1Json.attachmentId}/content`, {
        headers: { cookie: rCookie },
      });
      expect(imgRes.status).toBe(200);
      const fetchedBytes = new Uint8Array(await imgRes.arrayBuffer());
      const decoded = await decodeAndValidateImage(fetchedBytes, "image/png", "perm.png");
      expect(decoded.kind).toBe("valid_image");
      if (decoded.kind === "valid_image") {
        expect(decoded.width).toBe(10);
        expect(decoded.height).toBe(8);
        expect(decoded.pixelHash).toBe(up1Json.pixelHash);
      }

      // Temp-only chat must not exist in restored DB
      const tempRow = restoredHandles.db.prepare("SELECT id FROM chats WHERE id = ?").get(tempChat.id);
      expect(tempRow).toBeUndefined();
      // Restored blobs dir must not contain temp-only blob
      const tempBlobHash = (await decodeAndValidateImage(new Uint8Array(tempOnlyPng), "image/png", "temp.png"));
      expect(tempBlobHash.kind).toBe("valid_image");
      const tempAttRow = handles.db.prepare("SELECT blob_ref FROM attachments WHERE chat_id = ?").get(tempChat.id) as { blob_ref: string };
      expect(existsSync(join(restoredDataDir, "blobs", tempAttRow.blob_ref.slice(0, 2), tempAttRow.blob_ref))).toBe(false);
    } finally {
      await restoredHandles.app.close();
      restoredHandles.db.close();
    }
  });

  it("rejects corrupt PNG compressed data, truncated JPEG, and enforces vision=false before dispatch", async () => {
    const validPng = await makeTestPng(50, 60, 70, 4, 4);
    // Corrupt the IDAT payload bytes while keeping valid PNG signature & IHDR
    const corruptPng = Buffer.from(validPng);
    const idatIdx = corruptPng.indexOf(Buffer.from("IDAT"));
    expect(idatIdx).toBeGreaterThan(0);
    corruptPng[idatIdx + 6] = corruptPng[idatIdx + 6]! ^ 0xff;
    corruptPng[idatIdx + 7] = corruptPng[idatIdx + 7]! ^ 0xff;

    const chat = ((await (await fetch(`${baseUrl}/api/v1/chats`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ title: "Decode & Vision test" }),
    })).json()) as { chat: { id: string } }).chat;

    const fCorrupt = new FormData();
    fCorrupt.append("file", new Blob([corruptPng], { type: "image/png" }), "corrupt.png");
    const rCorrupt = await fetch(`${baseUrl}/api/v1/sources/upload?chatId=${chat.id}`, {
      method: "POST",
      headers: { cookie },
      body: fCorrupt,
    });
    expect(rCorrupt.status).toBe(422);

    const truncJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
    const fJpeg = new FormData();
    fJpeg.append("file", new Blob([truncJpeg], { type: "image/jpeg" }), "trunc.jpg");
    const rJpeg = await fetch(`${baseUrl}/api/v1/sources/upload?chatId=${chat.id}`, {
      method: "POST",
      headers: { cookie },
      body: fJpeg,
    });
    expect(rJpeg.status).toBe(422);

    // Upload valid PNG, then try submitting against a model explicitly marked vision: false
    const fOk = new FormData();
    fOk.append("file", new Blob([validPng], { type: "image/png" }), "ok.png");
    const rOk = await fetch(`${baseUrl}/api/v1/sources/upload?chatId=${chat.id}`, {
      method: "POST",
      headers: { cookie },
      body: fOk,
    });
    expect(rOk.status).toBe(201);
    const { attachmentId } = (await rOk.json()) as { attachmentId: string };

    const connRes = await fetch(`${baseUrl}/api/v1/connections`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "TextOnly",
        kind: "chat_completions",
        baseUrl: `http://127.0.0.1:${fakePort}/v1`,
        apiKey: "k",
        modelIds: ["text-only"],
        defaultModelId: "text-only",
      }),
    });
    const connId = ((await connRes.json()) as { connection: { id: string } }).connection.id;
    await fetch(`${baseUrl}/api/v1/connections/${connId}/models`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        modelIds: ["text-only"],
        defaultModelId: "text-only",
        capabilities: [{ modelId: "text-only", vision: false }],
      }),
    });

    const badTurn = await fetch(`${baseUrl}/api/v1/chats/${chat.id}/turns`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        text: "Describe",
        attachmentIds: [attachmentId],
        connectionId: connId,
        modelId: "text-only",
        idempotencyKey: "k_vision_reject_1",
      }),
    });
    expect(badTurn.status).toBe(422);
    expect(capturedBodies).toHaveLength(0);
  });
});
