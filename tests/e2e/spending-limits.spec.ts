import { selectSettingsSection } from "./helpers";
import { test, expect } from "@playwright/test";
import { bootstrapIfNeeded, openSidebarIfNeeded } from "./helpers.js";

/**
 * Spending controls UI: Settings → Usage exposes daily/weekly/monthly caps
 * with one shared currency (mirroring the backend's mixed-currency refusal).
 * Guards the round-4 contracts at the surface: 0 is a real value (block-all)
 * distinct from empty (no cap), and the saved values round-trip.
 */
test("spending limits save, read back, and keep zero distinct from no-cap", async ({ page }) => {
  await bootstrapIfNeeded(page);
  await page.goto("/");
  // Mobile: Settings lives behind the collapsible sidebar drawer.
  await openSidebarIfNeeded(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await selectSettingsSection(page, "Usage & limits");

  // NOTE: desktop and mobile projects share one fixture data dir per run, so
  // a prior project's saved values may be present. Clear the daily cap first
  // and work from a known state instead of asserting factory defaults.
  const daily = page.locator("#cap-daily");
  const currency = page.locator("#cap-currency");
  await expect(currency).toHaveValue("USD");
  await daily.fill("");
  await page.getByRole("button", { name: "Save spending limits" }).click();
  await page.waitForTimeout(300);
  await expect(daily).toHaveValue("");

  // Set daily = 500 and save. The status message is transient (the save
  // reloads settings); assert the durable outcome instead.
  await daily.fill("500");
  await page.getByRole("button", { name: "Save spending limits" }).click();
  await page.waitForTimeout(300);
  await expect(daily).toHaveValue("500.00");

  // Reload the panel: value persists. After reload the mobile drawer starts
  // collapsed again — reopen it; click() degrades gracefully to tap here.
  await page.reload();
  await openSidebarIfNeeded(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await selectSettingsSection(page, "Usage & limits");
  await expect(page.locator("#cap-daily")).toHaveValue("500.00");

  // Zero is accepted and distinct from empty: it round-trips as a real value.
  await page.locator("#cap-daily").fill("0");
  await page.getByRole("button", { name: "Save spending limits" }).click();
  await page.waitForTimeout(300);
  await expect(page.locator("#cap-daily")).toHaveValue("0.00");

  // Negative input is rejected client-side with a message.
  await page.locator("#cap-daily").fill("-5");
  await page.getByRole("button", { name: "Save spending limits" }).click();
  await expect(page.getByText("must be a non-negative amount")).toBeVisible();

  // Restore no-cap: empty persists as empty.
  await page.locator("#cap-daily").fill("");
  await page.getByRole("button", { name: "Save spending limits" }).click();
  await page.waitForTimeout(300);
  await expect(page.locator("#cap-daily")).toHaveValue("");
});
