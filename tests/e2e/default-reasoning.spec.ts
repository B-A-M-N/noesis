import { selectSettingsSection } from "./helpers";
import { test, expect } from "@playwright/test";
import { createServer, type Server as HttpServer } from "node:http";
import { bootstrapIfNeeded, openSidebarIfNeeded } from "./helpers.js";

/**
 * Daily-use §3C: persistent Default reasoning journey.
 * Save High in Settings → reload → new chat sends reasoning_effort "high" on
 * the wire → one-turn override Low → next plain message is High again.
 * Reload persistence, fresh-context persistence, and Reset are covered by the
 * integration suite at the API boundary; this journey proves the real UI
 * save path drives the real provider request.
 */

// Six provider sends plus settings/model-picker flows: 60s default is too tight
// on the mobile viewport.
test("Default reasoning: Settings High drives the wire, one-turn override, High again", async ({ page }) => {
  test.setTimeout(120_000);
  await bootstrapIfNeeded(page);

  // Capture the actual outbound provider request body.
  const captured: string[] = [];
  const provider: HttpServer = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      captured.push(raw);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (obj: unknown) => "data: " + JSON.stringify(obj) + "\n\n";
      res.write(chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "JOURNEY-REPLY" } }] }));
      res.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      res.end("data: [DONE]\n\n");
    });
  });
  const port = await new Promise<number>((resolve) => provider.listen(0, "127.0.0.1", () => resolve((provider.address() as { port: number }).port)));
  const modelId = `journey-model-${process.pid}-${Date.now()}`;
  try {
    await page.request.post("/api/v1/connections", {
      data: { name: `journey-provider-${modelId}`, kind: "chat_completions", baseUrl: `http://127.0.0.1:${port}/v1`, modelIds: [modelId], defaultModelId: modelId },
    });
    await page.reload();
    await page.locator("h1").waitFor({ timeout: 10_000 });

    // Settings → General → Default reasoning = High → Save.
    // The gear button (aria-label "Settings") lives in the sidebar; on narrow
    // viewports the sidebar is a drawer that must be opened first. Use touch
    // input (tap) on touch contexts — the shared helper settles the drawer.
    await openSidebarIfNeeded(page);
    const settingsBtn = page.getByRole("button", { name: "Settings", exact: true });
    await settingsBtn.waitFor({ state: "visible", timeout: 10_000 });
    const hasTouch = (test.info().project.use as { hasTouch?: boolean }).hasTouch === true;
    if (hasTouch) await settingsBtn.tap();
    else await settingsBtn.click();
    await selectSettingsSection(page, "General");
    // P3 autosave UX: General has no Save button any more — selecting High
    // persists immediately (inline "Saved ✓" flashes; no dirty gating).
    const select = page.getByLabel("Default reasoning effort");
    await select.waitFor({ state: "visible", timeout: 10_000 });
    // Retry-safety: a previous attempt already saved High. Reset through the
    // API first so this attempt starts from Auto.
    await page.request.put("/api/v1/settings", { data: { defaultEffort: null } }).catch(() => {});
    await page.reload();
    await openSidebarIfNeeded(page);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await selectSettingsSection(page, "General");
    await select.waitFor({ state: "visible", timeout: 10_000 });
    await select.selectOption("high");
    await expect(page.getByLabel("Default reasoning effort")).toHaveValue("high");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Settings" })).toHaveCount(0);

    // Reload: the saved value loads from the server (not localStorage).
    await page.reload();
    // The gear button (aria-label "Settings") lives in the sidebar; on narrow
    // viewports the sidebar is a drawer that must be opened first.
    await openSidebarIfNeeded(page);
    const settingsBtn2 = page.getByRole("button", { name: "Settings", exact: true });
    await settingsBtn2.waitFor({ state: "visible", timeout: 10_000 });
    const hasTouch2 = (test.info().project.use as { hasTouch?: boolean }).hasTouch === true;
    if (hasTouch2) await settingsBtn2.tap();
    else await settingsBtn2.click();
    await selectSettingsSection(page, "General");
    await expect(page.getByLabel("Default reasoning effort")).toHaveValue("high");
    await page.keyboard.press("Escape");

    // Select THIS run's model in the composer picker, then open a new chat.
    const picker = page.locator("select.model-picker");
    await picker.waitFor({ state: "visible", timeout: 10_000 }).catch(() => {});
    if (await picker.isVisible().catch(() => false)) {
      const own = picker.locator("option", { hasText: modelId }).first();
      if (await own.count()) {
        const label = (await own.textContent())?.trim();
        if (label) await picker.selectOption({ label });
      }
    }
    // New chat, plain send (composer stays on Default) → High on the wire.
    // The settings interactions close the drawer; reopen it first so "+ New
    // chat" is on-screen (on narrow viewports it lives in the drawer).
    await openSidebarIfNeeded(page);
    const newChatBtn = page.getByRole("button", { name: "New chat" }).first();
    await newChatBtn.waitFor({ state: "visible", timeout: 10_000 });
    const hasTouchNewChat = (test.info().project.use as { hasTouch?: boolean }).hasTouch === true;
    if (hasTouchNewChat) await newChatBtn.tap();
    else await newChatBtn.click();
    const textarea = page.locator("textarea[aria-label='Message input']");
    await textarea.waitFor({ state: "visible", timeout: 10_000 });
    await textarea.fill("plain message one");
    await textarea.press("Enter");
    await expect(page.locator("main").getByText("JOURNEY-REPLY").first()).toBeVisible({ timeout: 20_000 });
    let replies = 1; // replies observed so far
    const saved = captured.at(-1) ?? "";
    expect(saved).toContain(modelId);
    expect((JSON.parse(saved) as { reasoning_effort?: string }).reasoning_effort).toBe("high");

    // One-turn override Low → Low on the wire.
    const reasoningTrigger = page.locator("button.reasoning-trigger");
    await reasoningTrigger.click();
    await page.locator("select[aria-label='Reasoning effort']").selectOption("low");
    await page.keyboard.press("Escape");
    await textarea.fill("override message");
    await textarea.press("Enter");
    await expect(page.locator("main").getByText("JOURNEY-REPLY").nth(replies++)).toBeVisible({ timeout: 20_000 });
    const overridden = (JSON.parse(captured.at(-1) ?? "{}") as { reasoning_effort?: string }).reasoning_effort;
    expect(overridden).toBe("low");

    // Next plain message (Default) → High again; the override was consumed.
    await textarea.fill("plain message two");
    await textarea.press("Enter");
    await expect(page.locator("main").getByText("JOURNEY-REPLY").nth(replies++)).toBeVisible({ timeout: 20_000 });
    expect((JSON.parse(captured.at(-1) ?? "{}") as { reasoning_effort?: string }).reasoning_effort).toBe("high");

    // A model change (controlled): declared low-only, registered under this
    // test's own fixture provider. Selecting its exact reference must send
    // the model's supported behavior (NOT the inherited High) and surface
    // the server's fallback explanation — without disturbing the saved High.
    const secondModel = `${modelId}-lowonly`;
    const limitedConn = (await (await page.request.post("/api/v1/connections", {
      data: { name: `journey-limited-${secondModel}`, kind: "chat_completions", baseUrl: `http://127.0.0.1:${port}/v1`, modelIds: [secondModel], defaultModelId: secondModel },
    })).json()) as { connection: { id: string } };
    const limitedSave = await (await page.request.post(`/api/v1/connections/${limitedConn.connection.id}/models`, {
      data: { modelIds: [secondModel], defaultModelId: secondModel, capabilities: [{ modelId: secondModel, reasoning: { kind: "enum", levels: ["low"] } }] },
    })).json() as { models: Array<{ id: string; model_id: string }> };
    const limitedRef = limitedSave.models.find((m) => m.model_id === secondModel)!.id;
    await page.reload();
    const picker3 = page.locator("select.model-picker");
    await picker3.waitFor({ state: "visible", timeout: 10_000 });
    // Wait for the async catalog load to resolve a default BEFORE selecting:
    // a selection made during load is overwritten by the finishing render.
    await expect.poll(async () => picker3.inputValue(), { timeout: 10_000 }).not.toBe("");
    await picker3.selectOption({ value: limitedRef });
    await expect(picker3).toHaveValue(limitedRef);
    {
      const accepted = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/turns") && (r.request().postData() ?? "").includes("after model change"));
      await textarea.fill("after model change");
      await textarea.press("Enter");
      const resp = await accepted;
      expect(resp.status()).toBe(202);
      // The 202 is acceptance; the provider request is dispatched async by
      // the worker. Wait for THIS turn's body to land, then read it.
      await expect.poll(() => captured.length, { timeout: 15_000 }).toBe(4);
      const sent = JSON.parse(captured.at(-1) ?? "{}") as { model?: string; reasoning_effort?: string };
      // Exact destination + model field: the low-only model, supported Low.
      expect(sent.model).toBe(secondModel);
      expect(sent.reasoning_effort).not.toBe("high");
      // The server explains the fallback in the accepted resolution.
      const resolution = (await resp.json()) as { resolution?: { explanation?: string; requested?: string; effective?: string | null } };
      expect(resolution.resolution?.explanation ?? "").toContain("not supported");
      // Provenance: inherited preference recorded as requested; effective is
      // the model's supported level.
      expect(resolution.resolution?.requested).toBe("high");
      expect(resolution.resolution?.effective).toBe("low");
      // Visible notice, scoped to this turn.
      await expect(page.getByTestId("fallback-notice")).toBeVisible();
      await expect(page.getByTestId("fallback-notice")).toContainText(/not supported by this model|saved preference is unchanged/i);
      await expect(page.locator("main").getByText("JOURNEY-REPLY").nth(replies++)).toBeVisible({ timeout: 20_000 });
    }
    // Return to the capable model: Default sends go back to High; the notice
    // is cleared (scoped to the accepted turn).
    const picker4 = page.locator("select.model-picker");
    // hasText is a substring match and the low-only id CONTAINS the base id —
    // select the option whose text starts with the base model id exactly.
    const capableOption = picker4.locator("option").filter({ hasText: new RegExp(`^${modelId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} `) }).first();
    const capableLabel = (await capableOption.textContent())?.trim();
    if (capableLabel) await picker4.selectOption({ label: capableLabel });
    await textarea.fill("back to capable");
    await textarea.press("Enter");
    await expect(page.locator("main").getByText("JOURNEY-REPLY").nth(replies++)).toBeVisible({ timeout: 20_000 });
    // The next accepted send supersedes the notice; wait for its dispatch
    // body before reading the wire (the visible reply can precede it).
    await expect.poll(() => captured.length, { timeout: 15_000 }).toBe(5);
    expect((JSON.parse(captured.at(-1) ?? "{}") as { reasoning_effort?: string }).reasoning_effort).toBe("high");
    await expect(page.getByTestId("fallback-notice")).toHaveCount(0);

    // Reset to Auto in Settings → wire sends nothing for Default sends.
    // The gear button (aria-label "Settings") lives in the sidebar; on narrow
    // viewports the sidebar is a drawer that must be opened first.
    await openSidebarIfNeeded(page);
    const settingsBtn3 = page.getByRole("button", { name: "Settings", exact: true });
    await settingsBtn3.waitFor({ state: "visible", timeout: 10_000 });
    const hasTouch3 = (test.info().project.use as { hasTouch?: boolean }).hasTouch === true;
    if (hasTouch3) await settingsBtn3.tap();
    else await settingsBtn3.click();
    // P3 autosave UX: "Reset to Auto" is the "Auto (no saved default)"
    // select option now — the selection persists immediately.
    await selectSettingsSection(page, "General");
    await page.getByLabel("Default reasoning effort").selectOption("");
    await expect(page.getByLabel("Default reasoning effort")).toHaveValue("", { timeout: 10_000 });
    await page.keyboard.press("Escape");
    await textarea.fill("after reset");
    await textarea.press("Enter");
    await expect(page.locator("main").getByText("JOURNEY-REPLY").nth(replies++)).toBeVisible({ timeout: 20_000 });
    const afterReset = JSON.parse(captured.at(-1) ?? "{}") as { reasoning_effort?: string };
    expect(afterReset.reasoning_effort).toBeUndefined();

    // Diagnostics contract: a synthetic stale-head 409 keeps the request ID
    // and the server's code/retry decision; the private display marker never
    // reaches the clipboard payload.
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: async (s: string) => { (window as unknown as { __review?: string }).__review = s; } },
      });
    });
    await page.route("**/api/v1/chats/*/turns", (route) =>
      route.fulfill({
        status: 409,
        json: { error: { message: "Synthetic stale head PRIVATE_REVIEW_MARKER", code: "conflict", requestId: "req-fixture42", retryable: false } },
      }),
    );
    await textarea.fill("diagnostics check");
    await textarea.press("Enter");
    await page.getByRole("button", { name: "Copy error details" }).click({ timeout: 7000 });
    const copied = await page.evaluate(() => (window as unknown as { __review?: string }).__review ?? "");
    const info = JSON.parse(copied) as { retryable?: boolean; code?: string | null; requestId?: string };
    // Server decision wins: code preserved, explicit false preserved, marker excluded.
    expect(info.code).toBe("conflict");
    expect(info.retryable).toBe(false);
    expect(info.requestId).toBe("req-fixture42");
    expect(copied).not.toContain("PRIVATE_REVIEW_MARKER");
    // Draft preserved, no automatic resubmission.
    await expect(textarea).toHaveValue("diagnostics check");
  } finally {
    provider.close();
    provider.closeAllConnections?.();
  }
});
