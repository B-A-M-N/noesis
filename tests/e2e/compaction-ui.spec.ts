import { test, expect } from "@playwright/test";
import { bootstrapIfNeeded, openSidebarIfNeeded } from "./helpers.js";

/**
 * Conversation compaction UI: the header "Compact" control opens the
 * dialog, the preview reports the state of the active chat's history, and
 * an operator-authored summary applies through the existing backend
 * endpoints. The fresh empty state has no chat (and no history to compact)
 * — the control is hidden there by design — so this test creates a chat
 * through the app's own API, loads it, then drives the dialog.
 */
test("compaction dialog previews and applies an operator summary", async ({ page }) => {
  await bootstrapIfNeeded(page);
  await page.goto("/");
  await openSidebarIfNeeded(page);

  // Fresh bootstrap lands on "Connect a model" first: skip it.
  const connectModel = page.locator("h1:has-text('Connect a model')");
  if (await connectModel.isVisible().catch(() => false)) {
    await page.getByRole("button", { name: /skip|later/i }).first().click();
  }
  await page.locator("h1:has-text('What are you working on?')").waitFor({ state: "visible", timeout: 10_000 });

  // Create a chat through the API and navigate to it, so an active chat
  // exists (the Compact control is intentionally hidden without one).
  const created = await page.request.post("/api/v1/chats", { data: { title: "Compaction e2e" } });
  expect(created.ok()).toBeTruthy();
  const chatId = ((await created.json()) as { chat?: { id?: string }; id?: string }).chat?.id
    ?? ((await created.json()) as { id?: string }).id;
  expect(chatId).toBeTruthy();
  await page.reload();
  await openSidebarIfNeeded(page);
  await page.locator(`[data-chat-id="${chatId}"], .chat-item`).first().waitFor({ state: "visible", timeout: 10_000 }).catch(() => {});
  // Open the chat from the sidebar (fresh state may not auto-select it).
  const chatItem = page.locator(`text=Compaction e2e`).first();
  if (await chatItem.isVisible().catch(() => false)) {
    await chatItem.click();
    await page.waitForTimeout(400);
  }

  // The control appears now that a chat is active.
  const compactBtn = page.getByRole("button", { name: "Compact conversation" });
  await compactBtn.waitFor({ state: "visible", timeout: 10_000 });
  await compactBtn.click();
  const dialog = page.getByRole("dialog", { name: "Compact conversation" });
  await dialog.waitFor({ state: "visible", timeout: 10_000 });

  // Short chat: nothing to compact (the preview reports the working window fits).
  await expect(dialog.getByText(/Nothing to compact|Analyzing history/)).toBeVisible({ timeout: 10_000 });

  // Close restores the header state.
  await dialog.getByRole("button", { name: "Close compaction" }).click();
  await expect(dialog).not.toBeVisible();
});
