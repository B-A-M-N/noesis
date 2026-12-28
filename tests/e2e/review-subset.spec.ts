import { test, expect } from "@playwright/test";
import { bootstrapIfNeeded } from "./helpers.js";

// Isolate composer behavior from optional first-run provider onboarding.
// The catalog is synthetic. This test never sends a turn or calls an MCP.
for (const size of [3, 185]) {
  test(`pin and edit one tool in a catalog of ${size}`, async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("noesis-connect-dismissed", "1"));
    const tools = Array.from({ length: size }, (_, i) => "sample_tool_" + i);
    await page.route("**/api/v1/mcp/mentions", (route) => route.fulfill({
      json: { mentions: [{
        serverId: "srv_fixture", name: "Fixture", alias: "fixture",
        approvedToolNames: tools, approvedCount: size, toolCount: size, connected: true, disabled: false,
      }] },
    }));
    await bootstrapIfNeeded(page);
    await page.locator(".empty-state").waitFor({ timeout: 15000 });
    await page.locator("textarea[aria-label='Message input']").fill("@fixture");
    const option = page.locator(".mention-option").first();
    if (test.info().project.name === "mobile") await option.tap();
    else await option.click();
    const dialog = page.locator(".permission-dialog");
    await expect(dialog).toBeVisible();
    expect(await dialog.evaluate(el => el.clientHeight <= window.innerHeight)).toBe(true);
    const boxes = dialog.getByRole("checkbox");
    await dialog.getByRole("button", { name: "Select none" }).click();
    await boxes.first().check();
    await dialog.getByRole("button", { name: /Allow once/ }).click();
    const chip = page.locator(".mention-chip").first();
    await expect(chip).toContainText("1 tool");
    await chip.getByRole("button", { name: /Edit tool selection/ }).click();
    await expect(boxes.first()).toBeChecked();
    await expect(boxes.last()).not.toBeChecked();
    await boxes.last().check();
    await dialog.getByRole("button", { name: /Allow once/ }).click();
    await expect(chip).toContainText("2 tools");
    await chip.getByRole("button", { name: /Edit tool selection/ }).click();
    await dialog.getByRole("button", { name: "Select none" }).click();
    await dialog.getByRole("button", { name: /Allow once/ }).click();
    await expect(chip).toContainText("0 tools");
  });
}
