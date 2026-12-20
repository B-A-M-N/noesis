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

test("Default reasoning: Settings High drives the wire, one-turn override, High again", async ({ page }) => {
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
    const settingsBtn = page.getByRole("button", { name: "Settings" });
    await settingsBtn.waitFor({ state: "visible", timeout: 10_000 });
    const hasTouch = (test.info().project.use as { hasTouch?: boolean }).hasTouch === true;
    if (hasTouch) await settingsBtn.tap();
    else await settingsBtn.click();
    await page.getByRole("button", { name: "General" }).click();
    const select = page.locator("#default-effort-select");
    await select.waitFor({ state: "visible", timeout: 10_000 });
    await select.selectOption("high");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.locator("#default-effort-select")).toHaveValue("high");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Settings" })).toHaveCount(0);

    // Reload: the saved value loads from the server (not localStorage).
    await page.reload();
    // The gear button (aria-label "Settings") lives in the sidebar; on narrow
    // viewports the sidebar is a drawer that must be opened first.
    await openSidebarIfNeeded(page);
    const settingsBtn2 = page.getByRole("button", { name: "Settings" });
    await settingsBtn2.waitFor({ state: "visible", timeout: 10_000 });
    const hasTouch2 = (test.info().project.use as { hasTouch?: boolean }).hasTouch === true;
    if (hasTouch2) await settingsBtn2.tap();
    else await settingsBtn2.click();
    await page.getByRole("button", { name: "General" }).click();
    await expect(page.locator("#default-effort-select")).toHaveValue("high");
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

    // A model change does not disturb the saved owner default: switching the
    // picker still sends High for a Default send.
    const picker2 = page.locator("select.model-picker");
    if (await picker2.isVisible().catch(() => false)) {
      const options = picker2.locator("option");
      // Only exercise a model change when exactly one OTHER selectable model
      // row exists (the fixture's own). A shared page may carry rows from
      // other tests whose providers are already closed — sending to those
      // would hang through no defect of this feature.
      const count = await options.count();
      if (count === 2) {
        const otherLabel = (await options.nth(1).textContent())?.trim();
        if (otherLabel) {
          await picker2.selectOption({ label: otherLabel });
          await textarea.fill("after model change");
          await textarea.press("Enter");
          await expect(page.locator("main").getByText("JOURNEY-REPLY").nth(replies++)).toBeVisible({ timeout: 20_000 });
          expect((JSON.parse(captured.at(-1) ?? "{}") as { reasoning_effort?: string }).reasoning_effort).toBe("high");
        }
      }
    }

    // Reset to Auto in Settings → wire sends nothing for Default sends.
    // The gear button (aria-label "Settings") lives in the sidebar; on narrow
    // viewports the sidebar is a drawer that must be opened first.
    await openSidebarIfNeeded(page);
    const settingsBtn3 = page.getByRole("button", { name: "Settings" });
    await settingsBtn3.waitFor({ state: "visible", timeout: 10_000 });
    const hasTouch3 = (test.info().project.use as { hasTouch?: boolean }).hasTouch === true;
    if (hasTouch3) await settingsBtn3.tap();
    else await settingsBtn3.click();
    await page.getByRole("button", { name: "General" }).click();
    await page.getByRole("button", { name: "Reset to Auto" }).click();
    await expect(page.locator("#default-effort-select")).toHaveValue("", { timeout: 10_000 });
    await page.keyboard.press("Escape");
    await textarea.fill("after reset");
    await textarea.press("Enter");
    await expect(page.locator("main").getByText("JOURNEY-REPLY").nth(replies++)).toBeVisible({ timeout: 20_000 });
    const afterReset = JSON.parse(captured.at(-1) ?? "{}") as { reasoning_effort?: string };
    expect(afterReset.reasoning_effort).toBeUndefined();
  } finally {
    provider.close();
    provider.closeAllConnections?.();
  }
});
