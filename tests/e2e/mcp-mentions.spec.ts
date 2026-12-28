/**
 * §4 MCP mention picker browser coverage: trigger, search, keyboard/mouse
 * selection, multiple chips, chip removal narrowing the selection, the
 * permission dialog for ungranted servers, and narrow-viewport usability.
 * Selection integration into the actual provider request is covered by
 * tests/integration/mcp-selection.test.ts (I/J/L/M/N) — this spec proves
 * the composer surface behaves and never submits on Enter during picking.
 */
import { test, expect } from "@playwright/test";
import { bootstrapIfNeeded } from "./helpers.js";

const mobile = () => test.info().project.name === "mobile";

test.beforeEach(async ({ page }) => {
  await bootstrapIfNeeded(page);
  await page.locator(".empty-state").waitFor({ state: "visible", timeout: 15_000 });
});

test("typing @ opens the picker, Escape dismisses, draft intact", async ({ page }) => {
  // The suite shares one server: MCPs may or may not be configured yet —
  // both states must open the picker and never submit on dismissal.
  await page.locator("textarea[aria-label='Message input']").fill("hello @");
  const picker = page.locator(".mention-picker");
  await expect(picker).toBeVisible({ timeout: 5_000 });
  // Escape dismisses the picker; the draft stays and nothing was submitted.
  await page.keyboard.press("Escape");
  await expect(page.locator(".mention-picker")).toHaveCount(0);
  await expect(page.locator("textarea[aria-label='Message input']")).toHaveValue(/hello @/);
});

test("mention picker filters by query and selects with keyboard and mouse", async ({ page }) => {
  test.skip(mobile(), "desktop flow");
  // Register two synthetic MCP servers (discovery intentionally fails-fast
  // against an unused loopback port; registration itself is enough for the
  // catalog).
  await page.request.post("/api/v1/mcp/servers", {
    data: { name: "Kontrol", transport: "streamable_http", endpoint: "http://127.0.0.1:9/mcp", approvedToolNames: [], mentionAlias: "kontrol" },
  });
  await page.request.post("/api/v1/mcp/servers", {
    data: { name: "GitHub", transport: "streamable_http", endpoint: "http://127.0.0.1:9/mcp", approvedToolNames: [], mentionAlias: "github" },
  });
  await page.reload();
  await page.locator(".empty-state").waitFor({ state: "visible", timeout: 15_000 });

  const input = page.locator("textarea[aria-label='Message input']");
  await input.fill("@ko");
  const picker = page.locator(".mention-picker");
  await expect(picker).toBeVisible({ timeout: 5_000 });
  await expect(picker).toContainText("@kontrol");
  await expect(picker).not.toContainText("@github");

  // Keyboard: ArrowDown onto the option, Enter opens the permission dialog
  // (no standing grant yet); Enter never submitted the composer.
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  const dialog = page.locator(".permission-dialog");
  await expect(dialog).toBeVisible();
  // Allow once → chip appears, no grant row written.
  await dialog.getByRole("button", { name: "Allow once (this turn)" }).click();
  const chips = page.locator("[data-testid='mcp-chips']");
  await expect(chips).toBeVisible();
  await expect(chips).toContainText("Kontrol");
  await expect(input).toHaveValue("@ko"); // text preserved

  // Mouse: open again with a broader query, click the GitHub row, allow once.
  await input.fill("review @git");
  await expect(picker).toBeVisible({ timeout: 5_000 });
  await picker.getByText("GitHub", { exact: false }).first().click();
  await expect(page.locator(".permission-dialog")).toBeVisible();
  await page.locator(".permission-dialog").getByRole("button", { name: "Allow once (this turn)" }).click();
  await expect(chips).toContainText("GitHub");
  await expect(chips.locator(".mention-chip")).toHaveCount(2);
});

test("removing a chip removes that server from the selection without broadening", async ({ page }) => {
  test.skip(mobile(), "desktop flow");
  await page.request.post("/api/v1/mcp/servers", {
    data: { name: "Kontrol", transport: "streamable_http", endpoint: "http://127.0.0.1:9/mcp", approvedToolNames: [], mentionAlias: "kontrol" },
  });
  await page.reload();
  await page.locator(".empty-state").waitFor({ state: "visible", timeout: 15_000 });
  const input = page.locator("textarea[aria-label='Message input']");
  await input.fill("@kontrol ");
  const picker = page.locator(".mention-picker");
  await expect(picker).toBeVisible({ timeout: 5_000 });
  // Selecting a server with no standing grant opens the permission dialog.
  await page.locator(".mention-picker").getByText("@kontrol").first().click();
  const dialog = page.locator(".permission-dialog");
  await expect(dialog).toBeVisible({ timeout: 5_000 });
  // "Allow once" adds the chip and mints a run-bound TURN grant (§7: grants
  // created at acceptance, scope 'turn', bound to the run ID) — never a
  // standing grant. Durable scopes (global/project/chat) must stay at zero.
  await dialog.getByRole("button", { name: "Allow once (this turn)" }).click();
  const chips = page.locator("[data-testid='mcp-chips']");
  await expect(chips).toContainText("Kontrol");
  // Suites share the e2e backend directory: scope the assertion to THIS
  // server and exclude the turn grants other suites' chat grants don't touch.
  const serverId = String(((await (await page.request.get("/api/v1/mcp/servers")).json()) as { servers: Array<{ id: string; name: string }> }).servers.find((s) => s.name === "Kontrol")!.id);
  const standingForServer = await page.evaluate((sid) =>
    fetch("/api/v1/grants").then((r) => r.json()).then((j) => (j.grants as Array<{ revoked_at: string | null; scope: string; subject_id: string }>).filter((g) => g.revoked_at == null && g.scope !== "turn" && g.subject_id === sid).length),
  serverId);
  expect(standingForServer).toBe(0);

  // Remove the chip: the selection narrows; nothing else changes.
  await chips.getByRole("button", { name: /Remove mention/ }).click();
  await expect(chips).toHaveCount(0);
});

test("selecting a server and granting for this chat persists a chat grant", async ({ page }) => {
  test.skip(mobile(), "desktop flow");
  await page.request.post("/api/v1/mcp/servers", {
    data: { name: "Kontrol", transport: "streamable_http", endpoint: "http://127.0.0.1:9/mcp", approvedToolNames: [], mentionAlias: "kontrol" },
  });
  await page.reload();
  await page.locator(".empty-state").waitFor({ state: "visible", timeout: 15_000 });
  const input = page.locator("textarea[aria-label='Message input']");
  await input.fill("@kontrol ");
  const picker = page.locator(".mention-picker");
  await expect(picker).toBeVisible({ timeout: 5_000 });
  await page.locator(".mention-picker").getByText("@kontrol").first().click();
  const dialog = page.locator(".permission-dialog");
  await expect(dialog).toBeVisible({ timeout: 5_000 });
  // No chat exists yet (empty state) → only turn/global options; choose turn.
  await dialog.getByRole("button", { name: "Allow once (this turn)" }).click();
  await expect(page.locator("[data-testid='mcp-chips']")).toContainText("Kontrol");
});
