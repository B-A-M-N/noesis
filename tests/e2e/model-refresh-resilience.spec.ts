/**
 * Release review P1-3: a catalog refresh that fails AFTER the initial
 * discovery resolved must not tear down the workspace the user is in.
 * Previously any post-ready failure set discovery="failed", which unmounted
 * the open chat/stream/composer and showed a full-screen retry.
 *
 * The trigger is closing Settings: App.tsx calls loadModelPicker() on close.
 */
import { test, expect } from "@playwright/test";
import { bootstrapIfNeeded, openSidebarIfNeeded } from "./helpers.js";

test("post-ready refresh failure keeps the workspace mounted", async ({ page }) => {
  await bootstrapIfNeeded(page);
  const composer = page.locator("textarea");
  await expect(composer).toBeVisible({ timeout: 10_000 });

  // Open Settings (drawer first on narrow viewports).
  await openSidebarIfNeeded(page);
  await page.getByRole("button", { name: "Settings", exact: true }).first().click();
  await expect(page.getByRole("dialog", { name: "Settings", exact: true })).toBeVisible({ timeout: 10_000 });

  // Break the catalog BEFORE closing, so the refresh triggered by close fails.
  await page.route("**/api/v1/models", (r) => r.fulfill({ status: 500, contentType: "application/json", body: "{}" }));
  await page.keyboard.press("Escape");

  // The workspace must survive the failed refresh.
  await expect(page.getByRole("dialog", { name: "Settings", exact: true })).toHaveCount(0);
  await expect(composer).toBeVisible({ timeout: 10_000 });
  await expect(page.locator("h1:has-text('Could not load models')")).toHaveCount(0);
});
