import { test, expect, type Page } from "@playwright/test";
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

async function waitForAuthedShell(page: Page): Promise<void> {
  await page
    .locator("h1:has-text('Connect a model'), h1:has-text('What are you working on?'), button[aria-label='Toggle context panel']")
    .first()
    .waitFor({ state: "visible", timeout: 15_000 });
  if (await page.locator("h1:has-text('Connect a model')").isVisible().catch(() => false)) {
    await page.getByRole("button", { name: "Skip for now" }).click();
    await page
      .locator("h1:has-text('What are you working on?'), button[aria-label='Toggle context panel']")
      .first()
      .waitFor({ state: "visible", timeout: 15_000 });
  }
}

async function bootstrapIfNeeded(page: Page): Promise<void> {
  const healthRes = await page.request.get("/api/v1/health");
  expect(healthRes.ok()).toBe(true);
  const health = (await healthRes.json()) as { bootstrapped?: boolean };
  if (!health.bootstrapped) {
    const boot = await page.request.post("/api/v1/bootstrap", {
      data: { setupSecret: issuedSetupSecret(), password: "e2e-password-123" },
    });
    expect(boot.ok()).toBe(true);
  } else {
    const login = await page.request.post("/api/v1/login", {
      data: { password: "e2e-password-123" },
    });
    expect(login.ok()).toBe(true);
  }
  await page.goto("/");
  await waitForAuthedShell(page);
}

async function openSidebarIfNeeded(page: Page): Promise<void> {
  const sidebarOpen = await page.locator("aside.sidebar.open").isVisible().catch(() => false);
  if (sidebarOpen) return;
  const toggle = page.getByRole("button", { name: /Toggle sidebar/i });
  if (await toggle.isVisible().catch(() => false)) {
    await toggle.click();
  }
}

async function selectHeaderModel(page: Page, modelName: string): Promise<void> {
  const modelsRes = await page.request.get("/api/v1/models");
  expect(modelsRes.ok()).toBe(true);
  const { models } = (await modelsRes.json()) as { models: Array<{ id: string; model_id: string }> };
  const target = models.find((m) => m.model_id === modelName);
  expect(target).toBeDefined();
  await page.getByLabel("Model", { exact: true }).selectOption(target!.id);
}

test.describe("b3b30f8 general WebUI recovery journeys", () => {
  test("Context Exclude persists across reload, first-send lost-202 retry dedupes, and outer-whitespace draft clears cleanly", async ({ page }) => {
    const receivedPrompts: string[] = [];
    const mock = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { messages?: Array<{ content: unknown }> };
      const serialized = JSON.stringify(body.messages ?? []);
      receivedPrompts.push(serialized);
      const hasSecret = serialized.includes("EXCLUDE_SECRET_E2E");
      const reply = hasSecret ? "SEES_SECRET" : "NO_SECRET";
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: reply }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      );
    });
    await new Promise<void>((r) => mock.listen(0, "127.0.0.1", r));
    const port = (mock.address() as { port: number }).port;

    try {
      await bootstrapIfNeeded(page);
      const modelName = `e2e-ctx-${Date.now()}`;
      const connRes = await page.request.post("/api/v1/connections", {
        data: {
          name: `E2E Ctx ${Date.now()}`,
          kind: "chat_completions",
          baseUrl: `http://127.0.0.1:${port}`,
          apiKey: "synthetic",
          defaultModelId: modelName,
          modelIds: [modelName],
        },
      });
      expect(connRes.ok()).toBe(true);
      await page.reload();
      await waitForAuthedShell(page);
      await selectHeaderModel(page, modelName);

      // 1. First-send lost-202 retry: forward to server so turn is created, then abort response to browser
      let intercepted = false;
      const seenKeys: string[] = [];
      await page.route("**/api/v1/chats/*/turns", async (route) => {
        const postData = route.request().postDataJSON() as { idempotencyKey?: string } | null;
        if (postData?.idempotencyKey) seenKeys.push(postData.idempotencyKey);
        if (!intercepted) {
          intercepted = true;
          await route.fetch();
          await route.abort("failed");
          return;
        }
        await route.continue();
      });

      const composer = page.locator("textarea[aria-label='Message input']");
      const sendBtn = page.getByRole("button", { name: "Send message" });
      await composer.fill("EXCLUDE_SECRET_E2E");
      await sendBtn.click();
      await page.locator(".error-banner, [role='alert']").first().waitFor({ state: "visible", timeout: 10_000 }).catch(() => {});

      // Retry unchanged send: must reuse the exact same idempotencyKey and not duplicate turns
      await sendBtn.click();
      await expect(page.getByText("SEES_SECRET")).toBeVisible({ timeout: 10_000 });
      expect(seenKeys.length).toBeGreaterThanOrEqual(2);
      expect(seenKeys[0]).toBe(seenKeys[1]);
      await page.unroute("**/api/v1/chats/*/turns");

      // Wait for post-stream chat hydration before toggling exclusion
      await expect(page.getByRole("button", { name: "Regenerate this answer" })).toBeVisible({ timeout: 10_000 });

      // 2. Context Exclude -> reload -> still Excluded -> next turn does not see secret
      await page.getByRole("button", { name: "Toggle context panel" }).click();
      await page.getByText(/Outbound turn order/).waitFor({ state: "visible", timeout: 10_000 });
      const excludeBtn = page.getByRole("button", { name: "Exclude", exact: true }).first();
      await expect(excludeBtn).toBeVisible({ timeout: 10_000 });
      const [patchRes] = await Promise.all([
        page.waitForResponse((r) => r.url().includes("/context-exclusion") && r.request().method() === "PATCH"),
        excludeBtn.click(),
      ]);
      expect(patchRes.ok()).toBe(true);
      await expect(page.getByRole("button", { name: "Include", exact: true }).first()).toBeVisible({ timeout: 10_000 });

      await page.reload();
      await waitForAuthedShell(page);
      await expect(page.getByText("SEES_SECRET", { exact: true })).toBeVisible({ timeout: 10_000 });
      await page.getByRole("button", { name: "Toggle context panel" }).click();
      await expect(page.getByRole("button", { name: "Include", exact: true }).first()).toBeVisible({ timeout: 10_000 });
      await page.getByRole("button", { name: "Close context panel" }).click();

      // 3. Outer-whitespace message send clears draft cleanly (doesn't resurrect after reload)
      await composer.fill("   SECOND_AFTER_EXCLUDE   ");
      await expect(sendBtn).toBeEnabled({ timeout: 5_000 });
      await sendBtn.click();
      await expect(page.getByText("NO_SECRET", { exact: true })).toBeVisible({ timeout: 10_000 });
      await expect(composer).toHaveValue("");
      await page.waitForTimeout(800);
      await page.reload();
      await waitForAuthedShell(page);
      await expect(composer).toHaveValue("");
    } finally {
      mock.close();
    }
  });

  test("Reload during active foreground run reconnects stream and renders final completion", async ({ page }) => {
    let releaseSecondChunk: (() => void) | null = null;
    const secondChunkGate = new Promise<void>((r) => {
      releaseSecondChunk = r;
    });

    const mock = http.createServer(async (req, res) => {
      for await (const _ of req) {
        // drain
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.flushHeaders();
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "LIVE_PART_1 " }, finish_reason: null }] })}\n\n`);
      await secondChunkGate;
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "LIVE_PART_2_COMPLETE" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
      res.end();
    });
    await new Promise<void>((r) => mock.listen(0, "127.0.0.1", r));
    const port = (mock.address() as { port: number }).port;

    try {
      await bootstrapIfNeeded(page);
      const modelName = `e2e-live-${Date.now()}`;
      const connRes = await page.request.post("/api/v1/connections", {
        data: {
          name: `E2E Live ${Date.now()}`,
          kind: "chat_completions",
          baseUrl: `http://127.0.0.1:${port}`,
          apiKey: "synthetic",
          defaultModelId: modelName,
          modelIds: [modelName],
        },
      });
      expect(connRes.ok()).toBe(true);
      await page.reload();
      await waitForAuthedShell(page);
      await selectHeaderModel(page, modelName);

      const composer = page.locator("textarea[aria-label='Message input']");
      await composer.fill("Trigger slow streaming run");
      await page.getByRole("button", { name: "Send message" }).click();
      await expect(page.getByRole("button", { name: "Stop generation" })).toBeVisible({ timeout: 10_000 });

      // Reload mid-stream
      await page.reload();
      await waitForAuthedShell(page);

      // Release second chunk after reload; UI must receive completion without another reload
      releaseSecondChunk?.();
      await expect(page.getByText("LIVE_PART_2_COMPLETE")).toBeVisible({ timeout: 10_000 });
    } finally {
      releaseSecondChunk?.();
      mock.close();
    }
  });

  test("Empty-project Image Create stays scoped to active project", async ({ page }) => {
    const png = await sharp({ create: { width: 128, height: 128, channels: 4, background: "#22aa44" } }).png().toBuffer();
    const mock = http.createServer(async (req, res) => {
      for await (const _ of req) {
        // drain
      }
      if (req.url?.endsWith("/images/generations")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "PROJECT_IMG_ASK_OK" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      );
    });
    await new Promise<void>((r) => mock.listen(0, "127.0.0.1", r));
    const port = (mock.address() as { port: number }).port;

    try {
      await bootstrapIfNeeded(page);
      const modelName = `e2e-proj-img-${Date.now()}`;
      const connRes = await page.request.post("/api/v1/connections", {
        data: {
          name: `E2E ProjImg ${Date.now()}`,
          kind: "chat_completions",
          baseUrl: `http://127.0.0.1:${port}`,
          apiKey: "synthetic",
          defaultModelId: modelName,
          modelIds: [modelName],
        },
      });
      expect(connRes.ok()).toBe(true);
      const { connection } = (await connRes.json()) as { connection: { id: string } };
      await page.request.post(`/api/v1/connections/${connection.id}/models`, {
        data: {
          modelIds: [modelName],
          defaultModelId: modelName,
          capabilities: [
            {
              modelId: modelName,
              vision: true,
              imageCapabilities: { input: true, generate: true, edit: true, maskedEdit: false, allowedSizes: ["1024x1024"], allowedFormats: ["png"] },
            },
          ],
        },
      });

      const projName = `ImgProj-${Date.now()}`;
      const projRes = await page.request.post("/api/v1/projects", { data: { name: projName } });
      expect(projRes.ok()).toBe(true);
      const { project } = (await projRes.json()) as { project: { id: string } };

      await page.reload();
      await waitForAuthedShell(page);
      await openSidebarIfNeeded(page);
      await page.getByText(projName).first().click();

      // Switch to Image mode and create an image from the empty project view
      await page.getByRole("button", { name: "Create image", exact: true }).click();
      await page.getByLabel("Image model", { exact: true }).selectOption({ label: modelName });
      await page.getByLabel("Image generation prompt").fill("Green square test");
      const genRespP = page.waitForResponse((r) => r.url().endsWith("/images/generate") && r.request().method() === "POST");
      await page.getByRole("button", { name: "Generate image", exact: true }).click();
      const genResp = await genRespP;
      expect(genResp.status()).toBe(201);
      const created = (await genResp.json()) as { chatId: string };

      // Verify the newly created chat belongs to the selected project
      const chatRes = await page.request.get(`/api/v1/chats/${created.chatId}`);
      expect(chatRes.ok()).toBe(true);
      const { chat } = (await chatRes.json()) as { chat: { id: string; project_id?: string | null; projectId?: string | null } };
      expect(chat.projectId ?? chat.project_id).toBe(project.id);
    } finally {
      mock.close();
    }
  });
});
