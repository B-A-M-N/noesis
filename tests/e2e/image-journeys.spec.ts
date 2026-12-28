import { selectSettingsSection } from "./helpers";
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import http from "node:http";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const sharp = require("../../apps/server/node_modules/sharp") as typeof import("sharp");

let cachedSecret: string | null = null;
function issuedSetupSecret(): string {
  if (cachedSecret) return cachedSecret;
  const info = test.info();
  const dir = (info.project.use as { e2eDataDir?: string }).e2eDataDir;
  if (!dir) throw new Error("use.e2eDataDir is not configured");
  cachedSecret = readFileSync(join(dir, "setup-secret"), "utf8").trim();
  return cachedSecret;
}

async function bootstrapIfNeeded(page: import("@playwright/test").Page): Promise<void> {
  await page.goto("/");
  await page
    .locator("#setup-secret, h1:has-text('Sign in'), h1:has-text('Connect a model'), h1:has-text('What are you working on?'), textarea[aria-label='Message input']")
    .first()
    .waitFor({ state: "visible", timeout: 15_000 });
  const setupVisible = await page.locator("#setup-secret").isVisible().catch(() => false);
  if (setupVisible) {
    await page.fill("#setup-secret", issuedSetupSecret());
    await page.fill("#password", "e2e-password-123");
    await page.fill("#confirm", "e2e-password-123");
    const resp = page.waitForResponse((r) => r.url().endsWith("/bootstrap") && r.request().method() === "POST");
    await page.click("button[type=submit]");
    expect((await resp).status()).toBe(201);
    await page
      .locator("h1:has-text('Connect a model'), textarea[aria-label='Message input']")
      .first()
      .waitFor({ state: "visible", timeout: 10_000 });
    const skip = page.getByRole("button", { name: "Skip for now" });
    if (await skip.isVisible().catch(() => false)) {
      await skip.click();
      await page.locator("textarea[aria-label='Message input']").waitFor({ state: "visible", timeout: 10_000 });
    }
    return;
  }
  const signInVisible = await page.locator("h1:has-text('Sign in')").isVisible().catch(() => false);
  if (signInVisible) {
    await page.fill("#password", "e2e-password-123");
    const resp = page.waitForResponse((r) => r.url().endsWith("/login") && r.request().method() === "POST");
    await page.click("button[type=submit]");
    expect((await resp).status()).toBe(200);
    await page
      .locator("h1:has-text('Connect a model'), textarea[aria-label='Message input']")
      .first()
      .waitFor({ state: "visible", timeout: 10_000 });
  }
  const skip = page.getByRole("button", { name: "Skip for now" });
  if (await skip.isVisible().catch(() => false)) {
    await skip.click();
    await page.locator("textarea[aria-label='Message input']").waitFor({ state: "visible", timeout: 10_000 });
  }
}

async function openSidebarIfNeeded(page: import("@playwright/test").Page): Promise<void> {
  const sidebarOpen = await page.locator("aside.sidebar.open").isVisible().catch(() => false);
  if (sidebarOpen) return;
  const toggle = page.getByRole("button", { name: /Toggle sidebar/i });
  if (await toggle.isVisible().catch(() => false)) {
    await toggle.click();
  }
}

test.describe("Outcome-driven image, retry, and multi-model settings journeys", () => {
  test("Complete image journey: Create from empty chat, download, lasso, Ask vision with pixel check, edit/reject/accept/restore, and My images reopen", async ({ page }) => {
    const consoleErrors: string[] = [];
    page.on("pageerror", (e) => consoleErrors.push(e.message));

    const redPng = await sharp({ create: { width: 256, height: 256, channels: 4, background: "#ee1111" } }).png().toBuffer();
    const bluePng = await sharp({ create: { width: 256, height: 256, channels: 4, background: "#1122ff" } }).png().toBuffer();

    const genPayloads: Array<Record<string, unknown>> = [];
    const editPayloads: Buffer[] = [];
    const visionPayloads: Array<Record<string, unknown>> = [];

    const mock = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const raw = Buffer.concat(chunks);
      if (req.url?.endsWith("/images/generations")) {
        const body = JSON.parse(raw.toString()) as Record<string, unknown>;
        genPayloads.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ b64_json: redPng.toString("base64") }] }));
        return;
      }
      if (req.url?.endsWith("/images/edits")) {
        editPayloads.push(raw);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ b64_json: bluePng.toString("base64") }] }));
        return;
      }
      const chatBody = JSON.parse(raw.toString()) as Record<string, unknown>;
      visionPayloads.push(chatBody);
      // Input-dependent response: validate that image_url was actually sent!
      const serialized = JSON.stringify(chatBody);
      const hasImage = serialized.includes("image_url");
      const replyText = hasImage ? "VISION_VERIFIED_RED_TRIANGLE" : "NO_IMAGE_RECEIVED";
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: replyText }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      );
    });
    await new Promise<void>((r) => mock.listen(0, "127.0.0.1", r));
    const port = (mock.address() as { port: number }).port;

    try {
      await bootstrapIfNeeded(page);
      const modelName = `journey-img-${Date.now()}`;
      const connRes = await page.request.post("/api/v1/connections", {
        data: {
          name: `Journey Conn ${Date.now()}`,
          kind: "chat_completions",
          baseUrl: `http://127.0.0.1:${port}`,
          apiKey: "synthetic",
          defaultModelId: modelName,
          modelIds: [modelName],
        },
      });
      expect(connRes.ok()).toBe(true);
      expect(connRes.status(), "POST /connections status").toBe(201);
    const { connection } = (await connRes.json()) as { connection: { id: string } };
      await page.request.post(`/api/v1/connections/${connection.id}/models`, {
        data: {
          modelIds: [modelName],
          defaultModelId: modelName,
          capabilities: [
            {
              modelId: modelName,
              vision: true,
              imageCapabilities: {
                input: true,
                generate: true,
                edit: true,
                maskedEdit: true,
                allowedSizes: ["1024x1024", "256x256"],
                allowedFormats: ["png"],
              },
            },
          ],
        },
      });

      await page.reload();
      await page.waitForLoadState("networkidle");
      // Select our configured model in the header picker by its persisted catalog id
      const modelsList = ((await (await page.request.get("/api/v1/models")).json()) as { models: Array<{ id: string; model_id: string }> }).models;
      const targetModelRefId = modelsList.find((m) => m.model_id === modelName)!.id;
      const headerPicker = page.getByLabel("Model", { exact: true });
      await headerPicker.selectOption(targetModelRefId);

      // Start from empty state -> Create image
      await page.getByRole("button", { name: "Create image", exact: true }).click();
      const ws = page.getByLabel("Image workspace", { exact: true });
      await expect(ws).toBeVisible();
      await page.getByLabel("Image model", { exact: true }).selectOption({ label: modelName });
      await page.getByLabel("Image generation prompt").fill("Solid crimson square");
      const genRespP = page.waitForResponse((r) => r.url().endsWith("/images/generate") && r.request().method() === "POST");
      await page.getByRole("button", { name: "Generate image", exact: true }).click();
      const genResp = await genRespP;
      expect(genResp.status()).toBe(201);
      const created = (await genResp.json()) as { assetId: string; revisionId: string; chatId: string };
      expect(genPayloads.length).toBe(1);
      expect(genPayloads[0]?.["model"]).toBe(modelName);
      expect(genPayloads[0]?.["prompt"]).toBe("Solid crimson square");

      // Download via UI and verify exact generated pixel RGB
      const picture = ws.locator("img").first();
      await expect(picture).toBeVisible();
      const dlP = page.waitForEvent("download");
      await ws.locator("a[download]").first().click();
      const dl = await dlP;
      const dlBytes = readFileSync((await dl.path())!);
      const dlRaw = await sharp(dlBytes).raw().toBuffer();
      expect([dlRaw[0], dlRaw[1], dlRaw[2]]).toEqual([238, 17, 17]);

      // Draw diagonal Lasso triangle and verify persisted mask_blob_ref
      await page.getByRole("button", { name: "Lasso", exact: true }).click();
      const box = (await picture.boundingBox())!;
      const at = (x: number, y: number) => page.mouse.move(box.x + x * box.width, box.y + y * box.height, { steps: 5 });
      const selP = page.waitForResponse((r) => r.url().endsWith("/selections") && r.request().method() === "POST");
      await at(0.2, 0.2);
      await page.mouse.down();
      await at(0.8, 0.2);
      await at(0.2, 0.8);
      await at(0.2, 0.2);
      await page.mouse.up();
      const selJson = (await (await selP).json()) as { selection: { mask_blob_ref: string | null } };
      expect(selJson.selection.mask_blob_ref).toBeTruthy();

      // Generate edit candidate #1 -> verify multipart contains both image and mask -> Reject candidate
      await page.getByLabel("Image edit prompt").fill("Turn triangle blue first");
      const edit1P = page.waitForResponse((r) => r.url().endsWith("/edit") && r.request().method() === "POST");
      await page.getByRole("button", { name: "Generate edit candidate", exact: true }).click();
      const edit1Resp = await edit1P;
      expect(edit1Resp.status()).toBe(201);
      expect(editPayloads.length).toBe(1);
      expect(editPayloads[0]!.toString("latin1")).toContain('name="image"');
      expect(editPayloads[0]!.toString("latin1")).toContain('name="mask"');

      // Candidate review controls appear -> Reject candidate #1
      const rejBtn = ws.getByRole("button", { name: "Reject", exact: true });
      await expect(rejBtn).toBeVisible();
      const rejP = page.waitForResponse((r) => r.url().endsWith("/reject") && r.request().method() === "POST");
      await rejBtn.click();
      expect((await rejP).status()).toBe(200);

      // Generate edit candidate #2 -> Accept candidate -> Restore v1!
      await page.getByLabel("Image edit prompt").fill("Turn triangle blue second");
      const edit2P = page.waitForResponse((r) => r.url().endsWith("/edit") && r.request().method() === "POST");
      await page.getByRole("button", { name: "Generate edit candidate", exact: true }).click();
      expect((await edit2P).status()).toBe(201);

      const accBtn = ws.getByRole("button", { name: "Accept", exact: true });
      await expect(accBtn).toBeVisible();
      const accP = page.waitForResponse((r) => r.url().endsWith("/accept") && r.request().method() === "POST");
      await accBtn.click();
      expect((await accP).status()).toBe(200);

      // Restore v1 via UI button (which sends expectedHeadRevisionId)
      const restoreBtn = ws.getByRole("button", { name: "Restore", exact: true }).first();
      await expect(restoreBtn).toBeVisible();
      const restP = page.waitForResponse((r) => r.url().endsWith("/restore") && r.request().method() === "POST");
      await restoreBtn.click();
      expect((await restP).status()).toBe(200);

      // Now on v1 (which has our Lasso selection): click Ask about selection and actually SEND!
      await ws.getByRole("button", { name: "Ask about selection", exact: true }).click();
      const input = page.getByLabel("Message input", { exact: true });
      await input.fill("What color is inside the lasso?");
      const turnP = page.waitForResponse((r) => r.url().endsWith("/turns") && r.request().method() === "POST");
      await input.press("Enter");
      const turnResp = await turnP;
      expect(turnResp.status()).toBe(202);
      await expect(page.getByText("VISION_VERIFIED_RED_TRIANGLE")).toBeVisible({ timeout: 10_000 });
      expect(visionPayloads.length).toBe(1);

      // Reload page, open My images, click our saved asset, and verify the restored v1 revision reopens!
      await page.reload();
      await page.waitForLoadState("networkidle");
      await page.getByRole("button", { name: /My images/i }).click();
      const myDialog = page.getByRole("dialog", { name: "My images", exact: true });
      await expect(myDialog).toBeVisible();
      await myDialog.locator("button").first().click();
      await expect(ws).toBeVisible();
      await expect(ws.locator("img").first()).toHaveAttribute("src", new RegExp(created.revisionId));

      expect(consoleErrors).toEqual([]);
    } finally {
      mock.close();
      mock.closeAllConnections();
    }
  });

  test("Lost-reply safe retry in browser for both Generate and Edit (1 key, 1 provider call each)", async ({ page }) => {
    const redPng = await sharp({ create: { width: 200, height: 200, channels: 4, background: "#ee1111" } }).png().toBuffer();
    const bluePng = await sharp({ create: { width: 200, height: 200, channels: 4, background: "#1122ff" } }).png().toBuffer();
    let genCalls = 0;
    let editCalls = 0;

    const mock = http.createServer(async (req, res) => {
      for await (const _ of req) {
        // drain
      }
      if (req.url?.endsWith("/images/generations")) {
        genCalls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ b64_json: redPng.toString("base64") }] }));
        return;
      }
      if (req.url?.endsWith("/images/edits")) {
        editCalls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ b64_json: bluePng.toString("base64") }] }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end("data: [DONE]\n\n");
    });
    await new Promise<void>((r) => mock.listen(0, "127.0.0.1", r));
    const port = (mock.address() as { port: number }).port;

    try {
      await bootstrapIfNeeded(page);
      const modelName = `retry-img-${Date.now()}`;
      const connRes = await page.request.post("/api/v1/connections", {
        data: {
          name: `Retry Conn ${Date.now()}`,
          kind: "chat_completions",
          baseUrl: `http://127.0.0.1:${port}`,
          apiKey: "synthetic",
          defaultModelId: modelName,
          modelIds: [modelName],
        },
      });
      expect(connRes.status(), "POST /connections status").toBe(201);
    const { connection } = (await connRes.json()) as { connection: { id: string } };
      await page.request.post(`/api/v1/connections/${connection.id}/models`, {
        data: {
          modelIds: [modelName],
          defaultModelId: modelName,
          capabilities: [
            {
              modelId: modelName,
              vision: true,
              imageCapabilities: { input: true, generate: true, edit: true, maskedEdit: true, allowedSizes: ["1024x1024"], allowedFormats: ["png"] },
            },
          ],
        },
      });

      await page.reload();
      await page.waitForLoadState("networkidle");
      await page.getByRole("button", { name: "Create image", exact: true }).click();
      const ws = page.getByLabel("Image workspace", { exact: true });
      await page.getByLabel("Image model", { exact: true }).selectOption({ label: modelName });
      await page.getByLabel("Image generation prompt").fill("Retry once only");

      const genKeys: string[] = [];
      await page.route("**/api/v1/images/generate", async (route) => {
        genKeys.push((route.request().postDataJSON() as { idempotencyKey: string }).idempotencyKey);
        if (genKeys.length === 1) {
          const serverRes = await route.fetch();
          expect(serverRes.status()).toBe(201);
          await route.abort("failed");
          return;
        }
        await route.continue();
      });

      const failedGen = page.waitForEvent("requestfailed", (r) => r.url().endsWith("/images/generate"));
      await page.getByRole("button", { name: "Generate image", exact: true }).click();
      await failedGen;
      expect(genCalls).toBe(1);

      const retryBtn = ws.getByRole("button", { name: "Retry", exact: true });
      await expect(retryBtn).toBeVisible();
      await retryBtn.click();
      await expect(ws.locator("img").first()).toBeVisible();
      expect(genKeys.length).toBe(2);
      expect(new Set(genKeys).size).toBe(1);
      expect(genCalls).toBe(1);

      // Now repeat lost-reply drop on Edit!
      const editKeys: string[] = [];
      await page.route("**/api/v1/images/*/edit", async (route) => {
        editKeys.push((route.request().postDataJSON() as { idempotencyKey: string }).idempotencyKey);
        if (editKeys.length === 1) {
          const serverRes = await route.fetch();
          expect(serverRes.status()).toBe(201);
          await route.abort("failed");
          return;
        }
        await route.continue();
      });

      await page.getByLabel("Image edit prompt").fill("Edit retry once");
      const failedEdit = page.waitForEvent("requestfailed", (r) => r.url().endsWith("/edit"));
      await page.getByRole("button", { name: "Generate edit candidate", exact: true }).click();
      await failedEdit;
      expect(editCalls).toBe(1);

      const retryEditBtn = ws.getByRole("button", { name: "Retry", exact: true });
      await expect(retryEditBtn).toBeVisible();
      await retryEditBtn.click();
      await expect(ws.getByRole("button", { name: "Accept", exact: true })).toBeVisible();
      expect(editKeys.length).toBe(2);
      expect(new Set(editKeys).size).toBe(1);
      expect(editCalls).toBe(1);
    } finally {
      mock.close();
      mock.closeAllConnections();
    }
  });

  test("Settings renders all 7 models and serializes delayed capability toggles without losing updates", async ({ page }) => {
    await bootstrapIfNeeded(page);
    const prefix = `m7-${Date.now()}`;
    const sevenModels = ["A", "B", "C", "D", "E", "F", "G"].map((x) => `${prefix}-${x}`);
    const connRes = await page.request.post("/api/v1/connections", {
      data: {
        name: `Seven Models ${Date.now()}`,
        kind: "chat_completions",
        baseUrl: "http://127.0.0.1:9",
        apiKey: "synthetic",
        defaultModelId: sevenModels[0],
        modelIds: sevenModels,
      },
    });
    expect(connRes.status(), "POST /connections status").toBe(201);
    const { connection } = (await connRes.json()) as { connection: { id: string } };
    await page.request.post(`/api/v1/connections/${connection.id}/models`, {
      data: { modelIds: sevenModels, defaultModelId: sevenModels[0] },
    });

    await page.reload();
    await page.waitForLoadState("networkidle");
    await openSidebarIfNeeded(page);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await selectSettingsSection(page, "Models & connections");
    await page.getByLabel(`Image generation for ${sevenModels[0]}`).waitFor();

    // All 7 models have direct accessible controls (including model #7)
    const count = await page.locator(`input[aria-label^="Image generation for ${prefix}-"]`).count();
    expect(count).toBe(7);

    // Toggle model #7 directly and verify it persists
    const row7Ack = page.waitForResponse((r) => r.url().endsWith("/models") && r.request().method() === "POST");
    await page.getByLabel(`Vision input for ${sevenModels[6]}`).check();
    expect((await row7Ack).ok()).toBe(true);

    // Delay first save on model #1 while toggling a second checkbox on model #1
    let releaseFirst!: () => void;
    let enteredFirst!: () => void;
    const blocked = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const entered = new Promise<void>((r) => {
      enteredFirst = r;
    });
    let postCount = 0;
    await page.route(`**/api/v1/connections/${connection.id}/models`, async (route) => {
      if (route.request().method() === "POST" && ++postCount === 1) {
        enteredFirst();
        await blocked;
      }
      await route.continue();
    });

    const genBox = page.getByLabel(`Image generation for ${sevenModels[0]}`);
    const maskBox = page.getByLabel(`Masked edit for ${sevenModels[0]}`);
    await genBox.check();
    await entered;
    await maskBox.check();
    releaseFirst();

    // Wait for serialized coalesced save to settle
    await expect
      .poll(async () => {
        const res = await page.request.get("/api/v1/models");
        const list = ((await res.json()) as { models: Array<{ model_id: string; image_capabilities_json: string | null }> }).models;
        const row = list.find((m) => m.model_id === sevenModels[0]);
        const caps = row?.image_capabilities_json ? (JSON.parse(row.image_capabilities_json) as { generate?: boolean; maskedEdit?: boolean }) : {};
        return Boolean(caps.generate && caps.maskedEdit);
      })
      .toBe(true);

    // Reload and confirm BOTH model #1 toggles and model #7 vision persisted
    await page.reload();
    await page.waitForLoadState("networkidle");
    await openSidebarIfNeeded(page);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await selectSettingsSection(page, "Models & connections");
    await expect(page.getByLabel(`Image generation for ${sevenModels[0]}`)).toBeChecked();
    await expect(page.getByLabel(`Masked edit for ${sevenModels[0]}`)).toBeChecked();
    await expect(page.getByLabel(`Vision input for ${sevenModels[6]}`)).toBeChecked();
  });
});
