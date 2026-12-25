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

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Automations" }).click();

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
