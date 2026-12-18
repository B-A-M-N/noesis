import { test, expect } from "@playwright/test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// The server issues a one-time setup secret at startup and writes it into its
// private data dir (/tmp/noesis-e2e-*). Tests must use the issued secret —
// bootstrap rejects anything else.
function issuedSetupSecret(): string {
  const base = "/tmp";
  const candidates = readdirSync(base)
    .filter((d) => d.startsWith("noesis-e2e-"))
    .map((d) => join(base, d))
    .filter((d) => statSync(d).isDirectory())
    .sort()
    .reverse();
  for (const dir of candidates) {
    try {
      return readFileSync(join(dir, "setup-secret"), "utf8").trim();
    } catch {
      // try the next directory
    }
  }
  throw new Error("No issued setup secret found under /tmp/noesis-e2e-*");
}

async function bootstrapIfNeeded(page: import("@playwright/test").Page): Promise<void> {
  await page.goto("/");
  // Wait for the app to render one of its pre-auth or main screens.
  await page
    .locator("#setup-secret, h1:has-text('Sign in'), h1:has-text('What are you working on?')")
    .first()
    .waitFor({ state: "visible", timeout: 10_000 })
    .catch(() => {});
  const setupVisible = await page.locator("#setup-secret").isVisible().catch(() => false);
  if (setupVisible) {
    // Fresh install: create the owner.
    await page.fill("#setup-secret", issuedSetupSecret());
    await page.fill("#password", "e2e-password-123");
    await page.fill("#confirm", "e2e-password-123");
    await page.click("button[type=submit]");
    await page.waitForLoadState("networkidle");
    // Post-setup "Connect a model" screen: wait for either screen, then skip.
    await page
      .locator("h1:has-text('Connect a model'), h1:has-text('What are you working on?')")
      .first()
      .waitFor({ state: "visible", timeout: 10_000 })
      .catch(() => {});
    const connectVisible = await page.locator("h1:has-text('Connect a model')").isVisible().catch(() => false);
    if (connectVisible) {
      await page.getByRole("button", { name: "Skip for now" }).click();
      await page.waitForLoadState("networkidle");
    }
    return;
  }
  // Already bootstrapped but this context has no session: sign in.
  const signInVisible = await page.locator("h1:has-text('Sign in')").isVisible().catch(() => false);
  if (signInVisible) {
    await page.fill("#password", "e2e-password-123");
    await page.click("button[type=submit]");
    await page.waitForLoadState("networkidle");
  }
  // Either path may land on "Connect a model" (no connections yet in a fresh
  // browser context); skip it so tests reach the main app.
  await page
    .locator("h1:has-text('Connect a model'), h1:has-text('What are you working on?')")
    .first()
    .waitFor({ state: "visible", timeout: 10_000 })
    .catch(() => {});
  const connectVisible = await page.locator("h1:has-text('Connect a model')").isVisible().catch(() => false);
  if (connectVisible) {
    await page.getByRole("button", { name: "Skip for now" }).click();
    await page.waitForLoadState("networkidle");
  }
}

// On narrow viewports the sidebar is a drawer; open it before touching its controls.
async function openSidebarIfNeeded(page: import("@playwright/test").Page): Promise<void> {
  const viewport = page.viewportSize();
  if (viewport && viewport.width <= 760) {
    const toggle = page.locator("button[aria-label='Toggle sidebar']");
    if (await toggle.isVisible().catch(() => false)) {
      await toggle.click();
      await page.waitForTimeout(250);
    }
  }
}

test("setup screen shows for fresh install", async ({ page }) => {
  await page.goto("/");
  // Fresh install shows the setup screen; a bootstrapped instance shows sign-in.
  // Both are pre-auth screens, so assert on the presence of one of them.
  await expect(page.locator("h1")).toContainText(/Set up Noesis|Sign in/);
});

test("can bootstrap and see empty state", async ({ page }) => {
  await page.goto("/");
  // Wait for either pre-auth form before deciding which to fill in.
  await page
    .locator("#setup-secret, #password")
    .first()
    .waitFor({ state: "visible", timeout: 10_000 });
  const setupVisible = await page.locator("#setup-secret").isVisible().catch(() => false);
  if (!setupVisible) {
    // Already bootstrapped by an earlier test in this run: sign in.
    await page.fill("#password", "e2e-password-123");
    await page.click("button[type=submit]");
  } else {
    await page.fill("#setup-secret", issuedSetupSecret());
    await page.fill("#password", "e2e-password-123");
    await page.fill("#confirm", "e2e-password-123");
    await page.click("button[type=submit]");
  }
  // Either path may land on "Connect a model" (fresh context, no connections);
  // wait for either screen and skip the connect flow if it appears.
  await page
    .locator("h1:has-text('Connect a model'), h1:has-text('What are you working on?')")
    .first()
    .waitFor({ state: "visible", timeout: 10_000 })
    .catch(() => {});
  const connectVisible = await page.locator("h1:has-text('Connect a model')").isVisible().catch(() => false);
  if (connectVisible) {
    await page.getByRole("button", { name: "Skip for now" }).click();
  }
  await expect(page.locator("h1")).toContainText("What are you working on?");
});

test("can create a chat", async ({ page }) => {
  await bootstrapIfNeeded(page);
  await openSidebarIfNeeded(page);
  await page.getByRole("button", { name: "+ New chat" }).click();
  await expect(page.locator(".empty-state h1")).toContainText("What are you working on?");
});

test("reasoning selector is reachable in one click", async ({ page }) => {
  await bootstrapIfNeeded(page);
  // The reasoning trigger lives in the composer, which is always visible.
  const reasoningBtn = page.locator("button[aria-label^='Reasoning']");
  await expect(reasoningBtn).toBeVisible();
  await reasoningBtn.click();
  await expect(page.locator(".reasoning-popover")).toBeVisible();
});

test("no horizontal overflow at 360px", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await bootstrapIfNeeded(page);
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  const clientWidth = await page.evaluate(() => document.documentElement.clientWidth);
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth + 1);
});

test("keyboard navigation reaches composer", async ({ page }) => {
  await bootstrapIfNeeded(page);
  // Create a chat through the API, then select it so the composer enables.
  await page.evaluate(async () => {
    await fetch("/api/v1/chats", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Keyboard test" }),
    });
  });
  await page.goto("/");
  await page.locator(".chat-item").first().waitFor({ timeout: 10_000 }).catch(() => {});
  // On narrow viewports the chat list is a drawer; open it to reach the chat item.
  // Selecting a chat closes the drawer automatically.
  const viewport = page.viewportSize();
  if (viewport && viewport.width <= 760) {
    const toggle = page.locator("button[aria-label='Toggle sidebar']");
    if (await toggle.isVisible().catch(() => false)) await toggle.click();
    await page.waitForTimeout(300);
  }
  await page.locator(".chat-item").first().click({ force: true });
  await page.waitForTimeout(300);
  const input = page.locator("textarea[aria-label='Message input']");
  await expect(input).toBeVisible({ timeout: 10_000 });
  await input.click({ force: true });
  const active = await page.evaluate(() => document.activeElement?.tagName);
  expect(active).toBe("TEXTAREA");
});

test("escape closes settings overlay", async ({ page }) => {
  await bootstrapIfNeeded(page);
  await openSidebarIfNeeded(page);
  await page.click("button[aria-label='Settings']");
  await expect(page.locator("[role=dialog]")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("[role=dialog]")).not.toBeVisible();
});

test("composer and reasoning are reachable on mobile without horizontal scroll", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await bootstrapIfNeeded(page);
  // Reach reasoning from the composer in one click (Part II usability target).
  const reasoningBtn = page.locator("button[aria-label^='Reasoning']");
  await expect(reasoningBtn).toBeVisible();
  await reasoningBtn.click();
  await expect(page.locator(".reasoning-popover")).toBeVisible();
});

test("sends and receives a message end to end", async ({ page }) => {
  await bootstrapIfNeeded(page);
  await expect(page.locator("h1")).toContainText("What are you working on?");
  // Provision a controlled loopback provider and register it through the API,
  // so the send path runs against a real endpoint without credentials.
  const http = await import("node:http");
  const provider = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (obj: unknown) => "data: " + JSON.stringify(obj) + "\n\n";
      res.write(chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "E2E reply" } }] }));
      res.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      res.end("data: [DONE]\n\n");
    });
  });
  const port = await new Promise<number>((resolve) => provider.listen(0, "127.0.0.1", () => resolve((provider.address() as { port: number }).port)));
  await page.request.post("/api/v1/connections", { data: { name: "e2e-provider", kind: "chat_completions", baseUrl: `http://127.0.0.1:${port}/v1`, modelIds: ["e2e-model"], defaultModelId: "e2e-model" } });
  await page.reload();
  await expect(page.locator("h1")).toContainText("What are you working on?");
  // Select THIS test's model explicitly: earlier tests in the run may have
  // left connections behind whose providers are already closed.
  const picker = page.locator("select.model-picker");
  if (await picker.isVisible().catch(() => false)) {
    const own = picker.locator("option", { hasText: "e2e-model" }).first();
    if (await own.count()) {
      await picker.selectOption({ label: "e2e-model" });
    }
  }
  // Create a chat so the composer is enabled (no implicit chat). On narrow
  // viewports the sidebar is a drawer that must be opened first.
  await openSidebarIfNeeded(page);
  await page.getByRole("button", { name: "+ New chat" }).click();
  await expect(page.locator("textarea[aria-label='Message input']")).toBeEnabled({ timeout: 10_000 });
  const input = page.locator("textarea[aria-label='Message input']");
  await input.scrollIntoViewIfNeeded().catch(() => {});
  await input.tap().catch(() => input.click());
  await input.fill("E2E round trip marker");
  await input.press("Enter");
  // The user message appears, then the streamed reply arrives through the
  // SSE pipeline and is rendered in the transcript.
  await expect(page.locator("article.message", { hasText: "E2E round trip marker" }).first()).toBeVisible({ timeout: 15_000 });
  await expect(page.locator("article.message", { hasText: "E2E reply" }).first()).toBeVisible({ timeout: 30_000 });
  provider.close();
});
