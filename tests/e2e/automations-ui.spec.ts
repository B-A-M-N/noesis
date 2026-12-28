import { selectSettingsSection } from "./helpers";
import { test, expect } from "@playwright/test";
import { bootstrapIfNeeded, openSidebarIfNeeded } from "./helpers.js";

/**
 * Automations workspace: the Settings tab lists schedules, the create form
 * produces a persisted schedule through the real API, and pause/resume +
 * delete drive the backend lifecycle. Scheduling execution itself is covered
 * by integration tests; this guards the operator surface.
 */
test("automations workspace creates, pauses, and deletes a schedule", async ({ page }) => {
  await bootstrapIfNeeded(page);
  await page.goto("/");
  await openSidebarIfNeeded(page);
  const connectModel = page.locator("h1:has-text('Connect a model')");
  if (await connectModel.isVisible().catch(() => false)) {
    await page.getByRole("button", { name: /skip|later/i }).first().click();
  }
  await page.locator("h1:has-text('What are you working on?')").waitFor({ state: "visible", timeout: 10_000 });

  // The create form REQUIRES a destination model; provision a loopback
  // provider when this run hasn't already (unique per PID so parallel
  // suites and retries never collide).
  const modelId = `e2e-auto-${process.pid}-${Date.now()}`;
  const existingModels = await page.request.get("/api/v1/models");
  const haveModel = ((await existingModels.json()) as { models: Array<{ id?: string; model_id?: string }> }).models?.some(
    (m) => m.model_id === modelId,
  );
  if (!haveModel) {
    const http = await import("node:http");
    const provider = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
    await new Promise<void>((r) => provider.listen(0, "127.0.0.1", r));
    const port = (provider.address() as { port: number }).port;
    const conn = await page.request.post("/api/v1/connections", {
      data: { name: `e2e-auto-provider-${modelId}`, kind: "chat_completions", baseUrl: `http://127.0.0.1:${port}/v1`, modelIds: [modelId], defaultModelId: modelId },
    });
    if (!conn.ok()) throw new Error(`provider registration failed: ${conn.status()}`);
    // The connection row already holds the baseUrl; the stub has no further
    // job in this test. Close it so the Playwright worker exits cleanly.
    provider.close();
    void port;
  }
  await page.reload();
  await page.locator("h1:has-text('What are you working on?')").waitFor({ state: "visible", timeout: 10_000 });
  await openSidebarIfNeeded(page);

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await selectSettingsSection(page, "Automations");

  // A retried attempt would find the first attempt's schedule still present
  // (the data dir outlives a retry); clean slate via the API.
  const existing = await page.request.get("/api/v1/automations");
  for (const s of ((await existing.json()) as { schedules: Array<{ id: string }> }).schedules ?? []) {
    await page.request.delete(`/api/v1/automations/${s.id}`);
  }
  // Create one through the form. Hidden tabs still resolve in the DOM, so
  // every locator here is visible-only.
  await page.getByRole("button", { name: "New automation" }).click();
  const pane = page;
  await page.locator("#automation-name").fill("e2e daily check");
  // Destination is REQUIRED now (a schedule without a model can never
  // execute — submit is disabled until one is picked). The provider and
  // model were provisioned by the suite's stub; pick its first option.
  await page.locator("#automation-model").waitFor({ state: "visible", timeout: 10_000 });
  await page.locator("#automation-model").locator("option").nth(1).waitFor({ state: "attached", timeout: 10_000 });
  await page.locator("#automation-model").selectOption({ index: 1 });
  await page.locator("#automation-prompt").fill("Say hi on schedule");
  await pane.getByRole("button", { name: "Create automation" }).click();
  await expect(page.getByText("Automation created.")).toBeVisible();
  await expect(page.getByText("e2e daily check")).toBeVisible();

  // Pause and resume (per-row accessible names).
  await page.getByRole("button", { name: "Pause e2e daily check" }).click();
  await expect(page.getByRole("button", { name: "Resume e2e daily check" })).toBeVisible();
  await page.getByRole("button", { name: "Resume e2e daily check" }).click();
  await expect(page.getByRole("button", { name: "Pause e2e daily check" })).toBeVisible();

  // History section toggles open (the worker's automation tick may have
  // already recorded occurrences, so assert the section, not emptiness).
  await page.getByRole("button", { name: "History e2e daily check" }).click();
  await page.getByRole("button", { name: "Hide history e2e daily check" }).waitFor({ state: "visible", timeout: 10_000 });

  // Delete cleans up.
  await page.getByRole("button", { name: "Delete e2e daily check" }).click();
  await expect(page.getByText("No automations yet")).toBeVisible();
});
