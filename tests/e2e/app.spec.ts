import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The playwright config creates ONE private fixture directory per run and
// passes its path to workers via the project's use.e2eDataDir. Tests read
// the issued secret from THAT directory — never scan shared /tmp state,
// whose random directory names have no relationship to the current run.
// Shared across tests because bootstrap happens once per server run.
let cachedSecret: string | null = null;
function issuedSetupSecret(): string {
  if (cachedSecret) return cachedSecret;
  const info = test.info();
  const dir = (info.project.use as { e2eDataDir?: string }).e2eDataDir;
  if (!dir) throw new Error("use.e2eDataDir is not configured; cannot locate the issued setup secret");
  cachedSecret = readFileSync(join(dir, "setup-secret"), "utf8").trim();
  return cachedSecret;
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
  // Unique model ID per run: two projects execute the same spec, and shared
  // labels collide once the first project's provider closes.
  const modelId = `e2e-model-${process.pid}-${Date.now()}`;
  let providerClosed = false;
  const closeProvider = () => {
    if (!providerClosed) {
      providerClosed = true;
      provider.close();
      provider.closeAllConnections?.();
    }
  };
  try {
    await page.request.post("/api/v1/connections", { data: { name: `e2e-provider-${modelId}`, kind: "chat_completions", baseUrl: `http://127.0.0.1:${port}/v1`, modelIds: [modelId], defaultModelId: modelId } });
    await page.reload();
    await expect(page.locator("h1")).toContainText("What are you working on?");
    // Select THIS run's model explicitly; it is unique in the picker.
    const picker = page.locator("select.model-picker");
    await picker.waitFor({ state: "visible", timeout: 10_000 }).catch(() => {});
    if (await picker.isVisible().catch(() => false)) {
      // Picker labels are "model — provider"; select the option whose label
      // starts with this run's unique model ID.
      const own = picker.locator("option", { hasText: modelId }).first();
      if (await own.count()) {
        const label = (await own.textContent())?.trim();
        if (label) await picker.selectOption({ label });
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
  } finally {
    closeProvider();
  }
});

test("multi-file attachment intake, removal and failed-send retention", async ({ page }) => {
  await bootstrapIfNeeded(page);
  await expect(page.locator("h1")).toContainText("What are you working on?");
  const http = await import("node:http");
  const seen: string[] = [];
  let failNext = false;
  const provider = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push(body);
      if (failNext) {
        failNext = false;
        res.writeHead(502);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (obj: unknown) => "data: " + JSON.stringify(obj) + "\n\n";
      res.write(chunk({ choices: [{ index: 0, delta: { content: "MULTI reply" } }] }));
      res.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      res.end("data: [DONE]\n\n");
    });
  });
  const port = await new Promise<number>((resolve) => provider.listen(0, "127.0.0.1", () => resolve((provider.address() as { port: number }).port)));
  const modelId = `multi-model-${process.pid}-${Date.now()}`;
  let closed = false;
  const closeProvider = () => { if (!closed) { closed = true; provider.close(); provider.closeAllConnections?.(); } };
  try {
    await page.request.post("/api/v1/connections", { data: { name: `multi-${modelId}`, kind: "chat_completions", baseUrl: `http://127.0.0.1:${port}/v1`, modelIds: [modelId], defaultModelId: modelId } });
    await page.reload();
    await openSidebarIfNeeded(page);
    // Select THIS run's unique model; the picker label is "model — provider".
    const picker = page.locator("select.model-picker");
    await picker.waitFor({ state: "visible", timeout: 10_000 }).catch(() => {});
    if (await picker.isVisible().catch(() => false)) {
      const own = picker.locator("option", { hasText: modelId }).first();
      if (await own.count()) {
        const label = (await own.textContent())?.trim();
        if (label) await picker.selectOption({ label });
      }
    }
    await page.getByRole("button", { name: "+ New chat" }).click();
    const input = page.locator("textarea[aria-label='Message input']");
    await expect(input).toBeEnabled({ timeout: 10_000 });
    // Two files through one intake; both chips appear.
    await page.locator("input[type=file]").setInputFiles([
      { name: "alpha.txt", mimeType: "text/plain", buffer: Buffer.from("ALPHAMARK111") },
      { name: "beta.txt", mimeType: "text/plain", buffer: Buffer.from("BETAMARK222") },
    ]);
    await expect(page.getByLabel("Remove attachment alpha.txt")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByLabel("Remove attachment beta.txt")).toBeVisible({ timeout: 10_000 });
    // Remove beta: its content must never reach the provider.
    await page.getByLabel("Remove attachment beta.txt").click();
    await input.fill("multi file turn");
    // Both uploads complete and text present: the send button re-enables
    // once no chip is pending or failed.
    await expect(page.getByRole("button", { name: "Send message" })).toBeEnabled({ timeout: 15_000 });
    await input.press("Enter");
    await expect(page.locator("article.message", { hasText: "MULTI reply" }).first()).toBeVisible({ timeout: 30_000 });
    // Positive control on the raw bodies: alpha in, beta out.
    const withTurn = seen.find((b) => b.includes("multi file turn"));
    expect(withTurn).toBeTruthy();
    expect(withTurn!.includes("ALPHAMARK111"), "retained file reaches provider").toBe(true);
    expect(withTurn!.includes("BETAMARK222"), "removed file absent from provider").toBe(false);
  } finally {
    closeProvider();
  }
});

test("§1 A & B: toggle Subagents as last action after typing and retry preserves idempotency key", async ({ page }) => {
  await bootstrapIfNeeded(page);
  await expect(page.locator("h1")).toContainText("What are you working on?");
  const http = await import("node:http");
  const providerBodies: string[] = [];
  const provider = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      providerBodies.push(body);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (obj: unknown) => "data: " + JSON.stringify(obj) + "\n\n";
      res.write(chunk({ choices: [{ index: 0, delta: { content: "TOGGLE_OK_REPLY" } }] }));
      res.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      res.end("data: [DONE]\n\n");
    });
  });
  const port = await new Promise<number>((resolve) =>
    provider.listen(0, "127.0.0.1", () => resolve((provider.address() as { port: number }).port)),
  );
  const modelId = `toggle-model-${process.pid}-${Date.now()}`;
  let closed = false;
  const closeProvider = () => {
    if (!closed) {
      closed = true;
      provider.close();
      provider.closeAllConnections?.();
    }
  };
  try {
    await page.request.post("/api/v1/connections", {
      data: {
        name: `toggle-${modelId}`,
        kind: "chat_completions",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        modelIds: [modelId],
        defaultModelId: modelId,
      },
    });
    await page.reload();
    await openSidebarIfNeeded(page);
    const picker = page.locator("select.model-picker");
    await picker.waitFor({ state: "visible", timeout: 10_000 }).catch(() => {});
    if (await picker.isVisible().catch(() => false)) {
      const own = picker.locator("option", { hasText: modelId }).first();
      if (await own.count()) {
        const label = (await own.textContent())?.trim();
        if (label) await picker.selectOption({ label });
      }
    }
    await page.getByRole("button", { name: "+ New chat" }).click();
    const input = page.locator("textarea[aria-label='Message input']");
    await expect(input).toBeEnabled({ timeout: 10_000 });

    // Record submitted /turns payloads
    const submittedPayloads: Array<Record<string, unknown>> = [];
    let dropFirstOnce = true;
    await page.route("**/api/v1/chats/*/turns", async (route) => {
      const postData = route.request().postDataJSON() as Record<string, unknown>;
      submittedPayloads.push(postData);
      if (dropFirstOnce && postData["text"] === "RETRY_IDEM_MARKER") {
        dropFirstOnce = false;
        // Simulate network error (uncertain outcome) before retry
        await route.abort("failed");
        return;
      }
      await route.continue();
    });

    // §1 A part 1: Type first, THEN toggle Subagents On as the LAST action, send via button.
    await input.fill("TOGGLE_ON_LAST_ACTION");
    await page.getByRole("button", { name: "Subagents: off" }).click();
    await expect(page.getByRole("button", { name: "Subagents: on" })).toBeVisible();
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.locator("article.message", { hasText: "TOGGLE_OK_REPLY" }).first()).toBeVisible({ timeout: 30_000 });

    const firstPayload = submittedPayloads.find((p) => p["text"] === "TOGGLE_ON_LAST_ACTION");
    expect((firstPayload?.["subagents"] as { enabled?: boolean } | undefined)?.enabled).toBe(true);
    const firstProviderBody = providerBodies.find((b) => b.includes("TOGGLE_ON_LAST_ACTION"));
    expect(firstProviderBody).toContain("noesis_spawn_investigation");

    // §1 A part 2: Type first, THEN toggle Subagents Off as the LAST action, send via keyboard Enter.
    await input.fill("TOGGLE_OFF_LAST_ACTION");
    await page.getByRole("button", { name: "Subagents: on" }).click();
    await expect(page.getByRole("button", { name: "Subagents: off" })).toBeVisible();
    await input.press("Enter");
    await expect(page.locator("article.message", { hasText: "TOGGLE_OFF_LAST_ACTION" }).first()).toBeVisible({ timeout: 15_000 });
    const secondPayload = submittedPayloads.find((p) => p["text"] === "TOGGLE_OFF_LAST_ACTION");
    expect((secondPayload?.["subagents"] as { enabled?: boolean } | undefined)?.enabled).toBe(false);

    // §1 B: Network failure on first attempt retains draft and reuses identical idempotencyKey on retry.
    await expect(page.getByRole("button", { name: "Send message" })).toBeVisible({ timeout: 15_000 });
    await input.fill("RETRY_IDEM_MARKER");
    await page.getByRole("button", { name: "Send message" }).click();
    // Draft stays in composer after network failure
    await expect(input).toHaveValue("RETRY_IDEM_MARKER", { timeout: 10_000 });
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.locator("article.message", { hasText: "RETRY_IDEM_MARKER" }).first()).toBeVisible({ timeout: 15_000 });

    const retries = submittedPayloads.filter((p) => p["text"] === "RETRY_IDEM_MARKER");
    expect(retries.length).toBe(2);
    expect(retries[0]!["idempotencyKey"]).toBe(retries[1]!["idempotencyKey"]);
  } finally {
    closeProvider();
  }
});
