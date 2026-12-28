import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, renameSync} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { buildServer, type ServerHandles } from "../../apps/server/src/main.js";
import { createBackup, stageRestore } from "../../apps/server/src/db/backup-service.js";
import { Repository } from "../../apps/server/src/db/repository.js";
import { waitForImageRun } from "../../apps/server/src/runs/execute-image.js";

const require = createRequire(import.meta.url);
const sharp = require("../../apps/server/node_modules/sharp") as typeof import("sharp");

async function makePng(hex: string, width = 200, height = 200): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 4, background: hex } }).png().toBuffer();
}

describe("f274464 hardening: fenced publication, revision CAS/state, branch scope, preview/send parity, temporary privacy", () => {
  let tmp: string;
  let mock: Server;
  let mockPort: number;
  let handles: ServerHandles;
  let cookie = "";
  let connectionId = "";
  let modelRefId = "";
  let genCalls = 0;
  let editCalls = 0;
  let holdProvider: Promise<void> | null = null;
  let redPng: Buffer;
  let bluePng: Buffer;

  async function req(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, payload?: unknown) {
    const res = await handles.app.inject({
      method,
      url: `/api/v1/${path}`,
      payload: payload as Record<string, unknown> | undefined,
      headers: cookie ? { cookie } : {},
    });
    if (res.cookies.length > 0) {
      cookie = res.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    }
    return { status: res.statusCode, json: res.body ? (res.json() as Record<string, unknown>) : {} };
  }

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "noesis-f274464-"));
    const keyPath = join(tmp, "master.key");
    writeFileSync(keyPath, randomUUID() + randomUUID(), { mode: 0o600 });
    redPng = await makePng("#ee1111", 200, 200);
    bluePng = await makePng("#1122ff", 200, 200);
    genCalls = 0;
    editCalls = 0;
    holdProvider = null;

    mock = createServer(async (q, s) => {
      const chunks: Buffer[] = [];
      for await (const chunk of q) chunks.push(Buffer.from(chunk));
      if (q.url?.endsWith("/images/generations") || q.url?.endsWith("/images/edits")) {
        const isEdit = q.url.endsWith("/edits");
        if (isEdit) editCalls += 1;
        else genCalls += 1;
        if (holdProvider) await holdProvider;
        s.writeHead(200, { "content-type": "application/json" });
        s.end(
          JSON.stringify({
            data: [{ b64_json: (isEdit ? bluePng : redPng).toString("base64") }],
            usage: { input_tokens: 10, output_tokens: 20 },
          }),
        );
        return;
      }
      s.writeHead(200, { "content-type": "text/event-stream" });
      s.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
    await new Promise<void>((r) => mock.listen(0, "127.0.0.1", r));
    mockPort = (mock.address() as { port: number }).port;

    handles = await buildServer({
      dataDir: join(tmp, "data"),
      masterKeyPath: keyPath,
      logLevel: "silent",
    });

    cookie = "";
    const setupSecret = readFileSync(join(tmp, "data", "setup-secret"), "utf8").trim();
    const boot = await req("POST", "bootstrap", { setupSecret, password: "correct-horse-battery-staple" });
    expect(boot.status).toBe(201);

    const conn = await req("POST", "connections", {
      name: "fixture",
      kind: "chat_completions",
      baseUrl: `http://127.0.0.1:${mockPort}`,
      apiKey: "synthetic",
      defaultModelId: "model-A",
      modelIds: ["model-A", "text-only"],
    });
    expect(conn.status).toBe(201);
    connectionId = String((conn.json["connection"] as { id: string }).id);

    const save = await req("POST", `connections/${connectionId}/models`, {
      modelIds: ["model-A", "text-only"],
      defaultModelId: "model-A",
      capabilities: [
        {
          modelId: "model-A",
          vision: true,
          imageCapabilities: {
            input: true,
            generate: true,
            edit: true,
            maskedEdit: true,
            allowedSizes: ["200x200", "1024x1024"],
            allowedFormats: ["png"],
          },
        },
        {
          modelId: "text-only",
          vision: false,
          imageCapabilities: { input: false, generate: false, edit: false, maskedEdit: false },
        },
      ],
    });
    expect(save.status).toBe(200);
    const models = (await req("GET", "models")).json["models"] as Array<{ id: string; model_id: string }>;
    modelRefId = models.find((m) => m.model_id === "model-A")!.id;
  });

  afterEach(async () => {
    await handles.worker.stopAndDrain();
    await handles.app.close();
    handles.db.close();
    mock.close();
    mock.closeAllConnections();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("§1: blocks stale worker from publishing generate or edit on lease transfer, preserves receipt, and rolls back writes", async () => {
    // 1. Lease transfer during generate
    let release!: () => void;
    holdProvider = new Promise<void>((r) => {
      release = r;
    });
    const pendingGen = req("POST", "images/generate", {
      modelRefId,
      size: "200x200",
      prompt: "lease transfer test",
      idempotencyKey: randomUUID(),
    });
    for (let i = 0; i < 200 && genCalls === 0; i++) await new Promise((r) => setTimeout(r, 15));
    expect(genCalls).toBe(1);

    // The only in-flight run: correlate as the single non-terminal run
    // (audit: no unordered global pick over terminal rows).
    const runRow = handles.db
      .prepare("SELECT id, fencing_generation FROM runs WHERE state IN ('queued','running') ORDER BY created_at LIMIT 1")
      .get() as {
      id: string;
      fencing_generation: number;
    };
    expect(runRow.id).toBeTruthy();
    handles.db
      .prepare("UPDATE runs SET lease_owner = 'replacement', lease_expires_at = ?, fencing_generation = fencing_generation + 1 WHERE id = ?")
      .run(Date.now() + 60_000, runRow.id);
    release();

    // Wait deterministically for the old worker to decode, settle receipt, and hit the fenced rollback.
    let counts = { assets: 0, revisions: 0, settled_attempts: 0, state: "running" };
    for (let i = 0; i < 150; i++) {
      counts = handles.db
        .prepare(
          "SELECT (SELECT COUNT(*) FROM image_assets) AS assets, (SELECT COUNT(*) FROM image_revisions) AS revisions, (SELECT COUNT(*) FROM attempts WHERE state = 'received') AS settled_attempts, (SELECT state FROM runs WHERE id = ?) AS state",
        )
        .get(runRow.id) as { assets: number; revisions: number; settled_attempts: number; state: string };
      if (counts.settled_attempts === 1) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(counts.assets).toBe(0);
    expect(counts.revisions).toBe(0);
    // Provider usage/receipt was truthfully retained even though publication was rolled back!
    expect(counts.settled_attempts).toBe(1);
    expect(counts.state).toBe("running");

    // Now have replacement fail the run cleanly so pendingGen settles with error, never 201.
    const repo = new Repository(handles.db);
    repo.runs.finalizeRunFenced({
      runId: runRow.id,
      state: "failed",
      error: "Replacement aborted",
      leaseOwner: "replacement",
      fencingGeneration: runRow.fencing_generation + 1,
    });
    const res = await pendingGen;
    expect(res.status).toBe(422);
    expect(res.json["assetId"]).toBeUndefined();

    // 2. Positive control: normal generate succeeds, then lease transfer on edit also rolls back!
    holdProvider = null;
    const good = await req("POST", "images/generate", {
      modelRefId,
      size: "200x200",
      prompt: "normal positive control",
      idempotencyKey: randomUUID(),
    });
    expect(good.status).toBe(201);
    const assetId = String(good.json["assetId"]);
    const revId = String(good.json["revisionId"]);

    let releaseEdit!: () => void;
    holdProvider = new Promise<void>((r) => {
      releaseEdit = r;
    });
    const pendingEdit = req("POST", `images/${assetId}/edit`, {
      modelRefId,
      size: "200x200",
      prompt: "edit lease transfer",
      sourceRevisionId: revId,
      expectedHeadRevisionId: revId,
      idempotencyKey: randomUUID(),
    });
    for (let i = 0; i < 200 && editCalls === 0; i++) await new Promise((r) => setTimeout(r, 15));
    expect(editCalls).toBe(1);

    // Correlate through the asset's owning chat (audit: never "the newest
    // row" globally).
    const editChatId = String((handles.db.prepare("SELECT chat_id FROM image_assets WHERE id = ?").get(assetId) as { chat_id: string } | undefined)?.chat_id ?? "");
    const editRun = handles.db.prepare("SELECT id, fencing_generation FROM runs WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1").get(editChatId) as {
      id: string;
      fencing_generation: number;
    };
    // Cancel the edit run BEFORE releasing provider response.
    const cancelRes = repo.runs.cancelRunAtomic(editRun.id, 2, "cancelled before publication");
    expect(cancelRes.ok).toBe(true);
    releaseEdit();

    const editOutcome = await pendingEdit;
    expect(editOutcome.status).toBe(409);
    const revCount = (handles.db.prepare("SELECT COUNT(*) AS n FROM image_revisions WHERE asset_id = ?").get(assetId) as { n: number }).n;
    expect(revCount).toBe(1); // Only original v1 exists; cancelled candidate was rolled back!
  });

  it("§1: expired image run recovers cleanly via recoverExpired and wakes durable waiter", async () => {
    let release!: () => void;
    holdProvider = new Promise<void>((r) => {
      release = r;
    });
    const key = randomUUID();
    const pending = req("POST", "images/generate", {
      modelRefId,
      size: "200x200",
      prompt: "expire lease test",
      idempotencyKey: key,
    });
    for (let i = 0; i < 200 && genCalls === 0; i++) await new Promise((r) => setTimeout(r, 15));
    const runRow = handles.db.prepare("SELECT id FROM runs LIMIT 1").get() as { id: string };
    // Force lease expiration in SQLite and invoke recoverExpired().
    handles.db.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?").run(Date.now() - 10_000, runRow.id);
    handles.worker.recoverExpired();

    const waiterRes = await waitForImageRun(runRow.id, handles.db, { timeoutMs: 2000 });
    expect(waiterRes.ok).toBe(false);
    expect(waiterRes.statusCode).toBe(422);
    const attempt = handles.db.prepare("SELECT state, outcome_unknown FROM attempts WHERE run_id = ?").get(runRow.id) as {
      state: string;
      outcome_unknown: number;
    };
    expect(attempt.state).toBe("uncertain");
    expect(attempt.outcome_unknown).toBe(1);

    release();
    const httpRes = await pending;
    expect(httpRes.status).toBe(422);
    const assets = (handles.db.prepare("SELECT COUNT(*) AS n FROM image_assets").get() as { n: number }).n;
    expect(assets).toBe(0);
  });

  it("§2 & §3: enforces idempotency replay, CAS head on edit/accept/restore, and immutable accepted history", async () => {
    const chatRes = await req("POST", "chats", { title: "History Test" });
    const chatId = String((chatRes.json["chat"] as { id: string }).id);
    const branchId = String((await req("GET", `chats/${chatId}`)).json["activeBranchId"]);

    // Overlapping same-key generate -> 1 provider call, identical IDs
    const sharedKey = randomUUID();
    const [g1, g2] = await Promise.all([
      req("POST", "images/generate", { modelRefId, size: "200x200", prompt: "same", chatId, branchId, idempotencyKey: sharedKey }),
      req("POST", "images/generate", { modelRefId, size: "200x200", prompt: "same", chatId, branchId, idempotencyKey: sharedKey }),
    ]);
    expect(g1.status).toBe(201);
    expect(g2.status).toBe(201);
    expect(g1.json["assetId"]).toBe(g2.json["assetId"]);
    expect(genCalls).toBe(1);

    // Reused key with different payload -> 409
    const diffKey = await req("POST", "images/generate", { modelRefId, size: "200x200", prompt: "different", chatId, branchId, idempotencyKey: sharedKey });
    expect(diffKey.status).toBe(409);

    const assetId = String(g1.json["assetId"]);
    const v1 = String(g1.json["revisionId"]);

    // Create candidate v2 and accept with explicit CAS head
    const editKey = randomUUID();
    const e1 = await req("POST", `images/${assetId}/edit`, {
      modelRefId,
      size: "200x200",
      prompt: "make blue",
      sourceRevisionId: v1,
      expectedHeadRevisionId: v1,
      idempotencyKey: editKey,
    });
    expect(e1.status).toBe(201);
    const v2 = String(e1.json["revisionId"]);

    // Missing expectedHeadRevisionId on accept -> 400
    const accNoHead = await req("POST", `images/${assetId}/revisions/${v2}/accept`, {});
    expect(accNoHead.status).toBe(400);

    // Competing accept: first succeeds, second gets 409 with actualHeadRevisionId
    const accOk = await req("POST", `images/${assetId}/revisions/${v2}/accept`, { expectedHeadRevisionId: v1 });
    expect(accOk.status).toBe(200);
    const accStale = await req("POST", `images/${assetId}/revisions/${v2}/accept`, { expectedHeadRevisionId: v1 });
    expect(accStale.status).toBe(409);

    // Replay of editKey AFTER head moved to v2 still returns original 201 without paying again!
    const editCallsBefore = editCalls;
    const replayEdit = await req("POST", `images/${assetId}/edit`, {
      modelRefId,
      size: "200x200",
      prompt: "make blue",
      sourceRevisionId: v1,
      expectedHeadRevisionId: v1,
      idempotencyKey: editKey,
    });
    expect(replayEdit.status).toBe(201);
    expect(replayEdit.json["revisionId"]).toBe(v2);
    expect(editCalls).toBe(editCallsBefore);

    // New edit with stale expectedHeadRevisionId=v1 -> 409 + 0 provider calls
    const staleEdit = await req("POST", `images/${assetId}/edit`, {
      modelRefId,
      size: "200x200",
      prompt: "stale edit",
      sourceRevisionId: v1,
      expectedHeadRevisionId: v1,
      idempotencyKey: randomUUID(),
    });
    expect(staleEdit.status).toBe(409);
    expect(editCalls).toBe(editCallsBefore);

    // Missing or stale expectedHeadRevisionId on restore -> 400 / 409
    expect((await req("POST", `images/${assetId}/revisions/${v1}/restore`, {})).status).toBe(400);
    expect((await req("POST", `images/${assetId}/revisions/${v1}/restore`, { expectedHeadRevisionId: v1 })).status).toBe(409);

    // Rejecting historical accepted v1 -> 409, and v1 remains restorable with correct head v2!
    expect((await req("POST", `images/${assetId}/revisions/${v1}/reject`, {})).status).toBe(409);
    expect((await req("POST", `images/${assetId}/revisions/${v1}/restore`, { expectedHeadRevisionId: v2 })).status).toBe(200);
    const detail = (await req("GET", `images/${assetId}`)).json as { asset: { head_revision_id: string } };
    expect(detail.asset.head_revision_id).toBe(v1);

    // Candidate v3 rejected -> cannot accept or restore
    const e3 = await req("POST", `images/${assetId}/edit`, {
      modelRefId,
      size: "200x200",
      prompt: "discard me",
      sourceRevisionId: v1,
      expectedHeadRevisionId: v1,
      idempotencyKey: randomUUID(),
    });
    expect(e3.status).toBe(201);
    const v3 = String(e3.json["revisionId"]);
    expect((await req("POST", `images/${assetId}/revisions/${v3}/reject`, {})).status).toBe(200);
    expect((await req("POST", `images/${assetId}/revisions/${v3}/accept`, { expectedHeadRevisionId: v1 })).status).toBe(409);
    expect((await req("POST", `images/${assetId}/revisions/${v3}/restore`, { expectedHeadRevisionId: v1 })).status).toBe(409);
  });

  it("§4 & §5: rejects mismatched chat/branch and enforces preview/send parity for scope, revision, and vision", async () => {
    const cA = String(((await req("POST", "chats", { title: "Chat A" })).json["chat"] as { id: string }).id);
    const bA = String((await req("GET", `chats/${cA}`)).json["activeBranchId"]);
    const cB = String(((await req("POST", "chats", { title: "Chat B" })).json["chat"] as { id: string }).id);
    const bB = String((await req("GET", `chats/${cB}`)).json["activeBranchId"]);

    // Mismatched chatId + branchId -> 409, zero calls
    const badScope = await req("POST", "images/generate", {
      modelRefId,
      size: "200x200",
      prompt: "bad scope",
      chatId: cA,
      branchId: bB,
      idempotencyKey: randomUUID(),
    });
    expect(badScope.status).toBe(409);
    expect(genCalls).toBe(0);

    // Orphan branch without chatId -> 422, zero calls
    const orphanBranch = await req("POST", "images/generate", {
      modelRefId,
      size: "200x200",
      prompt: "orphan branch",
      branchId: bA,
      idempotencyKey: randomUUID(),
    });
    expect(orphanBranch.status).toBe(422);
    expect(genCalls).toBe(0);

    // Generate image in Chat A and add a rect selection
    const genA = await req("POST", "images/generate", {
      modelRefId,
      size: "200x200",
      prompt: "in chat A",
      chatId: cA,
      branchId: bA,
      idempotencyKey: randomUUID(),
    });
    expect(genA.status).toBe(201);
    const revA = String(genA.json["revisionId"]);
    const selRes = await req("POST", `images/revisions/${revA}/selections`, {
      label: "Region 1",
      kind: "rect",
      bbox: { x: 10, y: 10, width: 50, height: 50 },
      chatId: cA,
      branchId: bA,
    });
    expect(selRes.status).toBe(201);
    const selId = String((selRes.json["selection"] as { id: string }).id);

    // Cross-chat preview AND send both return 404
    const pCross = await req("POST", `chats/${cB}/context/preview`, {
      branchId: bB,
      text: "check",
      connectionId,
      modelId: "model-A",
      imageSelections: [{ selectionId: selId, revisionId: revA, delivery: "crop" }],
    });
    const tCross = await req("POST", `chats/${cB}/turns`, {
      branchId: bB,
      text: "check",
      connectionId,
      modelId: "model-A",
      imageSelections: [{ selectionId: selId, revisionId: revA, delivery: "crop" }],
      idempotencyKey: randomUUID(),
    });
    expect(pCross.status).toBe(404);
    expect(tCross.status).toBe(404);

    // Text-only model (vision=0) preview AND send both return 422
    const pTextOnly = await req("POST", `chats/${cA}/context/preview`, {
      branchId: bA,
      text: "check",
      connectionId,
      modelId: "text-only",
      imageSelections: [{ selectionId: selId, revisionId: revA, delivery: "crop" }],
    });
    const tTextOnly = await req("POST", `chats/${cA}/turns`, {
      branchId: bA,
      text: "check",
      connectionId,
      modelId: "text-only",
      imageSelections: [{ selectionId: selId, revisionId: revA, delivery: "crop" }],
      idempotencyKey: randomUUID(),
    });
    expect(pTextOnly.status).toBe(422);
    expect(tTextOnly.status).toBe(422);

    // Same-chat preview with valid vision model succeeds (200) and suppresses parent image attachment
    const attA = String(genA.json["attachmentId"]);
    const pValid = await req("POST", `chats/${cA}/context/preview`, {
      branchId: bA,
      text: "describe region",
      connectionId,
      modelId: "model-A",
      attachmentIds: [attA],
      imageSelections: [{ selectionId: selId, revisionId: revA, delivery: "crop" }],
    });
    expect(pValid.status).toBe(200);
    const preview = pValid.json["preview"] as { imageSelectionsCount: number; effectiveAttachmentIds: string[] };
    expect(preview.imageSelectionsCount).toBe(1);
    expect(preview.effectiveAttachmentIds).toEqual([]);
  });

  it("§6: keeps temporary images out of global history, strips them from backup, and removes them on expiry purge", async () => {
    const permChat = String(((await req("POST", "chats", { title: "Permanent" })).json["chat"] as { id: string }).id);
    const permBranch = String((await req("GET", `chats/${permChat}`)).json["activeBranchId"]);
    const tempChat = String(((await req("POST", "chats", { title: "Ephemeral", temporary: true })).json["chat"] as { id: string }).id);
    const tempBranch = String((await req("GET", `chats/${tempChat}`)).json["activeBranchId"]);

    const permGen = await req("POST", "images/generate", {
      modelRefId,
      size: "200x200",
      prompt: "permanent art",
      chatId: permChat,
      branchId: permBranch,
      idempotencyKey: randomUUID(),
    });
    const tempGen = await req("POST", "images/generate", {
      modelRefId,
      size: "200x200",
      prompt: "temporary secret",
      chatId: tempChat,
      branchId: tempBranch,
      idempotencyKey: randomUUID(),
    });
    expect(permGen.status).toBe(201);
    expect(tempGen.status).toBe(201);

    // Unfiltered global GET /images excludes temporary asset while keeping permanent
    const globalList = ((await req("GET", "images")).json["images"] as Array<{ id: string }>).map((x) => x.id);
    expect(globalList).toContain(permGen.json["assetId"]);
    expect(globalList).not.toContain(tempGen.json["assetId"]);

    // Originating temporary chat CAN still access its own image while unexpired
    const tempList = ((await req("GET", `images?chatId=${tempChat}`)).json["images"] as Array<{ id: string }>).map((x) => x.id);
    expect(tempList).toContain(tempGen.json["assetId"]);

    // Backup strips temporary chat + temporary image_assets/revisions cleanly via FK cascade!
    const backupDir = join(tmp, "backup");
    const restoreDir = join(tmp, "restored");
    const bRes = await createBackup(handles.db, join(tmp, "data"), backupDir);
    expect(bRes.ok).toBe(true);
    const Database = require("better-sqlite3") as typeof import("better-sqlite3");
    mkdirSync(restoreDir, { recursive: true });
    const staged = await stageRestore(backupDir, restoreDir);
    expect(staged.ok).toBe(true);
    if (staged.ok) {
      rmSync(restoreDir, { recursive: true, force: true });
      renameSync(staged.staged, restoreDir);
    }
    try {
      const rDb = new Database(join(restoreDir, "noesis.db"), { readonly: true });
      const restoredAssetIds = (rDb.prepare("SELECT id FROM image_assets").all() as Array<{ id: string }>).map((x) => x.id);
      rDb.close();
      expect(restoredAssetIds).toContain(permGen.json["assetId"]);
      expect(restoredAssetIds).not.toContain(tempGen.json["assetId"]);
    } finally {
      // no server process owns the restored directory
    }

    // Expiry purge deletes temporary chat + cascaded image asset; direct fetch returns 404
    handles.db.prepare("UPDATE chats SET temporary_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(tempChat);
    const purged = new Repository(handles.db).conversations.purgeExpiredTemporaryChats(new Date().toISOString());
    expect(purged).toBe(1);
    expect((await req("GET", `images/${tempGen.json["assetId"]}`)).status).toBe(404);
    expect((await req("GET", `images/revisions/${tempGen.json["revisionId"]}/content`)).status).toBe(404);
  });
});
