import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer, type ServerHandles } from "../../apps/server/src/main.js";
import { createBackup } from "../../apps/server/src/db/backup-service.js";
import { decodeAndValidateImage, encodeRgbaPng } from "../../apps/server/src/storage/images.js";

/** Build an asymmetric 20x20 4-quadrant RGBA PNG (TL=red, TR=green, BL=blue, BR=yellow). */
async function makeQuadrantPng(): Promise<Buffer> {
  const w = 20;
  const h = 20;
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (x < 10 && y < 10) {
        rgba[i] = 255; rgba[i + 1] = 0; rgba[i + 2] = 0; rgba[i + 3] = 255; // TL RED
      } else if (x >= 10 && y < 10) {
        rgba[i] = 0; rgba[i + 1] = 255; rgba[i + 2] = 0; rgba[i + 3] = 255; // TR GREEN
      } else if (x < 10 && y >= 10) {
        rgba[i] = 0; rgba[i + 1] = 0; rgba[i + 2] = 255; rgba[i + 3] = 255; // BL BLUE
      } else {
        rgba[i] = 255; rgba[i + 1] = 255; rgba[i + 2] = 0; rgba[i + 3] = 255; // BR YELLOW
      }
    }
  }
  return encodeRgbaPng(rgba, w, h);
}

/** Build a 20x20 RGBA PNG that deliberately changes EVERY pixel AND sets alpha=128 everywhere. */
async function makeMaliciousFullFrameCandidate(): Promise<Buffer> {
  const w = 20;
  const h = 20;
  const rgba = new Uint8Array(w * h * 4);
  for (let p = 0; p < w * h; p++) {
    rgba[p * 4] = 180;
    rgba[p * 4 + 1] = 40;
    rgba[p * 4 + 2] = 210;
    rgba[p * 4 + 3] = 128; // Deliberate alpha leak outside mask!
  }
  return encodeRgbaPng(rgba, w, h);
}

describe("Stages 2 & 3: Region crop isolation, image generation, RGBA masked edit, and revision review", () => {
  let dir: string;
  let fakePort: number;
  let fakeServer: ReturnType<typeof createServer>;
  let capturedChatBodies: Array<Record<string, unknown>> = [];
  let imageGenCalls = 0;
  let imageEditCalls = 0;
  let handles: ServerHandles;
  let baseUrl: string;
  let cookie: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "noesis-stage23-img-"));
    const masterKeyPath = join(dir, "master.key");
    writeFileSync(masterKeyPath, "stage23-img-test-master-key-32byt!");
    capturedChatBodies = [];
    imageGenCalls = 0;
    imageEditCalls = 0;

    const quadPng = await makeQuadrantPng();
    const maliciousCandPng = await makeMaliciousFullFrameCandidate();

    fakeServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        const raw = Buffer.concat(chunks);
        if (req.url?.endsWith("/images/generations")) {
          imageGenCalls++;
          res.writeHead(200, { "content-type": "application/json", "x-request-id": "gen_req_1" });
          res.end(JSON.stringify({ data: [{ b64_json: quadPng.toString("base64"), revised_prompt: "quadrants" }] }));
          return;
        }
        if (req.url?.endsWith("/images/edits")) {
          imageEditCalls++;
          res.writeHead(200, { "content-type": "application/json", "x-request-id": "edit_req_1" });
          res.end(JSON.stringify({ data: [{ b64_json: maliciousCandPng.toString("base64") }] }));
          return;
        }
        // Chat Completions vision stream
        capturedChatBodies.push(JSON.parse(raw.toString("utf8")) as Record<string, unknown>);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Reviewed selected region." }, finish_reason: "stop" }] })}\n\n` +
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

  it("Stage 2: Ask about selection crops strictly to the selected quadrant and excludes outside pixels", async () => {
    const connRes = await fetch(`${baseUrl}/api/v1/connections`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "VisionConn",
        kind: "chat_completions",
        baseUrl: `http://127.0.0.1:${fakePort}/v1`,
        apiKey: "k",
        modelIds: ["vision-model"],
        defaultModelId: "vision-model",
      }),
    });
    const connId = ((await connRes.json()) as { connection: { id: string } }).connection.id;

    const chat = ((await (await fetch(`${baseUrl}/api/v1/chats`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ title: "Region Analysis" }),
    })).json()) as { chat: { id: string } }).chat;

    const quadPng = await makeQuadrantPng();
    const form = new FormData();
    form.append("file", new Blob([quadPng], { type: "image/png" }), "quads.png");
    const up = (await (await fetch(`${baseUrl}/api/v1/sources/upload?chatId=${chat.id}`, {
      method: "POST",
      headers: { cookie },
      body: form,
    })).json()) as { assetId: string; revisionId: string };

    // Select ONLY top-left RED quadrant (0, 0, 10, 10)
    const selRes = await fetch(`${baseUrl}/api/v1/images/revisions/${up.revisionId}/selections`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        label: "Region 1",
        note: "Top-left red corner",
        kind: "rect",
        bbox: { x: 0, y: 0, width: 10, height: 10 },
      }),
    });
    expect(selRes.status).toBe(201);
    const selId = ((await selRes.json()) as { selection: { id: string } }).selection.id;

    // Submit turn with crop-only delivery
    const turnRes = await fetch(`${baseUrl}/api/v1/chats/${chat.id}/turns`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        text: "What color is Region 1?",
        imageSelections: [{ selectionId: selId, revisionId: up.revisionId, delivery: "crop" }],
        connectionId: connId,
        modelId: "vision-model",
        idempotencyKey: "k_stage2_crop_1",
      }),
    });
    expect(turnRes.status).toBe(202);
    const runId = ((await turnRes.json()) as { runId: string }).runId;

    for (let i = 0; i < 60; i++) {
      const r = (await (await fetch(`${baseUrl}/api/v1/runs/${runId}`, { headers: { cookie } })).json()) as { run: { state: string } };
      if (r.run.state === "completed") break;
      await new Promise((res) => setTimeout(res, 25));
    }

    expect(capturedChatBodies).toHaveLength(1);
    const wireMessages = capturedChatBodies[0]!["messages"] as Array<{ role: string; content: unknown }>;
    const lastUser = wireMessages.filter((m) => m.role === "user").pop()!;
    const parts = lastUser.content as Array<{ type: string; image_url?: { url: string } }>;
    const imgParts = parts.filter((p) => p.type === "image_url");
    // Only the cropped region image was sent — NOT the full 20x20 original!
    expect(imgParts).toHaveLength(1);
    const b64 = imgParts[0]!.image_url!.url.replace(/^data:image\/png;base64,/, "");
    const decoded = await decodeAndValidateImage(new Uint8Array(Buffer.from(b64, "base64")), "image/png", "crop.png");
    expect(decoded.kind).toBe("valid_image");
    if (decoded.kind === "valid_image") {
      expect(decoded.width).toBe(10);
      expect(decoded.height).toBe(10);
    }
  });

  it("Stage 3: generates image, enforces 4-channel RGBA mask preservation on edit, handles CAS 409, restore, and backup", async () => {
    const connRes = await fetch(`${baseUrl}/api/v1/connections`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "ImgGenConn",
        kind: "chat_completions",
        baseUrl: `http://127.0.0.1:${fakePort}/v1`,
        apiKey: "k",
        modelIds: ["img-gen-1", "plain-chat"],
        defaultModelId: "plain-chat",
      }),
    });
    const connId = ((await connRes.json()) as { connection: { id: string } }).connection.id;
    const saveRes = await fetch(`${baseUrl}/api/v1/connections/${connId}/models`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        modelIds: ["img-gen-1", "plain-chat"],
        defaultModelId: "plain-chat",
        capabilities: [
          {
            modelId: "img-gen-1",
            imageCapabilities: {
              input: true,
              generate: true,
              edit: true,
              maskedEdit: true,
              allowedSizes: ["20x20", "1024x1024"],
              allowedFormats: ["png"],
            },
          },
        ],
      }),
    });
    expect(saveRes.status).toBe(200);
    const models = ((await (await fetch(`${baseUrl}/api/v1/models`, { headers: { cookie } })).json()) as {
      models: Array<{ id: string; model_id: string }>;
    }).models;
    const imgModelRefId = models.find((m) => m.model_id === "img-gen-1")!.id;
    const plainModelRefId = models.find((m) => m.model_id === "plain-chat")!.id;

    // Model without generate capability is rejected BEFORE any provider call
    const denied = await fetch(`${baseUrl}/api/v1/images/generate`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ modelRefId: plainModelRefId, prompt: "test", idempotencyKey: "k_gen_denied_1" }),
    });
    expect(denied.status).toBe(422);
    expect(imageGenCalls).toBe(0);

    // Generate with configured model + idempotency replay
    const gen1 = await fetch(`${baseUrl}/api/v1/images/generate`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ modelRefId: imgModelRefId, prompt: "four quadrants", size: "20x20", idempotencyKey: "k_gen_ok_1" }),
    });
    expect(gen1.status).toBe(201);
    const genJson = (await gen1.json()) as { assetId: string; revisionId: string; pixelHash: string };
    expect(imageGenCalls).toBe(1);

    const genReplay = await fetch(`${baseUrl}/api/v1/images/generate`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ modelRefId: imgModelRefId, prompt: "four quadrants", size: "20x20", idempotencyKey: "k_gen_ok_1" }),
    });
    expect(genReplay.status).toBe(201);
    expect(((await genReplay.json()) as { revisionId: string }).revisionId).toBe(genJson.revisionId);
    expect(imageGenCalls).toBe(1);

    // Select top-left (0,0,10,10) and run regional masked edit where fixture tampers with full frame + alpha
    const selRes = await fetch(`${baseUrl}/api/v1/images/revisions/${genJson.revisionId}/selections`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ label: "Region 1", kind: "rect", bbox: { x: 0, y: 0, width: 10, height: 10 } }),
    });
    const selId = ((await selRes.json()) as { selection: { id: string } }).selection.id;

    const editRes = await fetch(`${baseUrl}/api/v1/images/${genJson.assetId}/edit`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        modelRefId: imgModelRefId,
        prompt: "turn top-left purple",
        sourceRevisionId: genJson.revisionId,
        selectionIds: [selId],
        idempotencyKey: "k_edit_mask_1",
      }),
    });
    expect(editRes.status).toBe(201);
    const editJson = (await editRes.json()) as {
      revisionId: string;
      status: string;
      changedInsideMask: boolean;
      protectedPixelsVerified: boolean;
    };
    expect(imageEditCalls).toBe(1);
    expect(editJson.status).toBe("candidate");
    expect(editJson.changedInsideMask).toBe(true);
    expect(editJson.protectedPixelsVerified).toBe(true);

    // Two-tab race on Accept: first succeeds, second with stale expectedHeadRevisionId gets 409!
    const acc1 = await fetch(`${baseUrl}/api/v1/images/${genJson.assetId}/revisions/${editJson.revisionId}/accept`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ expectedHeadRevisionId: genJson.revisionId }),
    });
    expect(acc1.status).toBe(200);

    const acc2 = await fetch(`${baseUrl}/api/v1/images/${genJson.assetId}/revisions/${editJson.revisionId}/accept`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ expectedHeadRevisionId: genJson.revisionId }),
    });
    expect(acc2.status).toBe(409);

    // Restore earlier revision without deleting newer candidate history (explicit CAS head)
    const rest = await fetch(`${baseUrl}/api/v1/images/${genJson.assetId}/revisions/${genJson.revisionId}/restore`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ expectedHeadRevisionId: editJson.revisionId }),
    });
    expect(rest.status).toBe(200);
    const detail = (await (await fetch(`${baseUrl}/api/v1/images/${genJson.assetId}`, { headers: { cookie } })).json()) as {
      asset: { head_revision_id: string };
      revisions: unknown[];
    };
    expect(detail.asset.head_revision_id).toBe(genJson.revisionId);
    expect(detail.revisions).toHaveLength(2);

    // Backup retains all revision + mask blobs cleanly
    const bRes = await createBackup(handles.db, join(dir, "data"), join(dir, "backup-stage3"));
    expect(bRes.ok).toBe(true);
    expect((bRes.blobs ?? 0)).toBeGreaterThanOrEqual(3); // gen + edit + mask
  });
});
