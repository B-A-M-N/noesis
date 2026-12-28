import { test, expect } from "@playwright/test";
import { bootstrapIfNeeded, openSidebarIfNeeded } from "./helpers.js";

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

// Review A3: the prior "persists a chat grant" case actually exercised
// Allow-once. This pins the REAL chat-scope path end to end: the chip,
// the persisted grant, and the chip's survival across reload.
for (const size of [3]) {
  // P1-05 labeling (review): this test intercepts /api/v1/grants with an
  // in-memory mock — the BROWSER INTERACTION is real, the BACKEND grant
  // persistence is NOT exercised here. Real backend persistence is covered
  // by tests/e2e/grant-persistence.spec.ts (live API, no interception) and
  // by the integration suite's chat-scope grant test.
  test(`chat-scope grant persists after reload — MOCKED grants API, browser interaction only (catalog of ${size})`, async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("noesis-connect-dismissed", "1"));
    const tools = Array.from({ length: size }, (_, i) => "sample_tool_" + i);
    const grantsState: Array<Record<string, unknown>> = [];
    await page.route("**/api/v1/mcp/mentions", (route) => route.fulfill({
      json: { mentions: [{
        serverId: "srv_fixture", name: "Fixture", alias: "fixture",
        approvedToolNames: tools, approvedCount: size, toolCount: size, connected: true, disabled: false,
      }] },
    }));
    await page.route("**/api/v1/mcp/servers/srv_fixture/tool-mentions", (route) => route.fulfill({
      json: { mentions: [{ serverId: "srv_fixture", name: "Fixture", alias: "fixture", approvedToolNames: tools, approvedCount: size, toolCount: size, connected: true, disabled: false }] },
    }));
    await page.route("**/api/v1/grants", async (route) => {
      if (route.request().method() === "GET") return route.fulfill({ json: { grants: grantsState } });
      const body = route.request().postDataJSON() as Record<string, unknown>;
      const grant = {
        id: "grant_" + grantsState.length, subject_kind: body.subjectKind, subject_id: body.subjectId,
        scope: body.scope, scope_id: body.scopeId ?? null, revoked_at: null,
      };
      grantsState.push(grant);
      return route.fulfill({ json: { grant }, status: 201 });
    });
    await bootstrapIfNeeded(page);
    await page.locator(".empty-state").waitFor({ timeout: 15000 });
    // A chat must be ACTIVE for chat-scope to be offered: the dialog hides
    // the chat button while the composer has no chat id (lazy-empty state).
    // Drive the UI like a user: "+ New chat" makes the app create AND
    // activate a chat, so the composer renders with a real chatId.
    // Mobile: the control lives in the sidebar drawer — open it first.
    await openSidebarIfNeeded(page);
    await page.getByRole("button", { name: "+ New chat" }).click();
    await page.locator(".empty-state").waitFor({ state: "detached", timeout: 15000 }).catch(() => {});
    await page.locator("textarea[aria-label='Message input']").waitFor({ timeout: 15000 });
    await page.locator("textarea[aria-label='Message input']").fill("@fixture");
    const option = page.locator(".mention-option").first();
    if (test.info().project.name === "mobile") await option.tap();
    else await option.click();
    const dialog = page.locator(".permission-dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Select none" }).click();
    await dialog.getByRole("checkbox").first().check();
    await dialog.getByRole("button", { name: /Allow for this chat/ }).click();
    const chip = page.locator(".mention-chip").first();
    await expect(chip).toContainText("1 tool");
    // One chat-scope grant, carrying the narrowed list.
    expect(grantsState).toHaveLength(1);
    expect(grantsState[0]!["scope"]).toBe("chat");
    // The narrowing persists with the SERVER-side draft (not localStorage):
    // the composer writes mcpSelection into the branch draft row.
    const draftRes = await page.evaluate(async () => {
      const r = await fetch("/api/v1/drafts");
      return r.ok ? JSON.stringify(await r.json()) : "MISSING";
    });
    expect(draftRes).toContain("selectedToolNames");
    // Reload: the app has no last-chat restore by design — it boots to the
    // empty state unless a deep link names the chat. Deep-link back into
    // the granted chat and expect the chip WITH its narrowing to return.
    const chatId = String(grantsState[0]!["scope_id"]);
    await page.reload();
    await bootstrapIfNeeded(page);
    await page.goto(`/?chat=${chatId}`);
    await page.locator("textarea[aria-label='Message input']").waitFor({ timeout: 15000 });
    await expect(page.locator(".mention-chip").first()).toContainText("1 tool");
  });
}
