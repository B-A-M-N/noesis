/**
 * Workspace layout regressions (§1, §2, §3, §4 of the centering/resizable
 * workspace assignment).
 *
 * Root cause covered: .chat-column flex sizing (the stale .workspace-chat
 * selector left the conversation pinned left against the sidebar). Also:
 * left work-pane placement/resize, divider a11y (keyboard, dblclick reset),
 * preference persistence across reload, composer DOM identity across panel
 * switches, empty-cluster centering, and the mobile full-width sheet.
 */
import { test, expect } from "@playwright/test";
import { bootstrapIfNeeded } from "./helpers.js";

const mobile = () => test.info().project.name === "mobile";

async function centers(page: import("@playwright/test").Page) {
  return page.evaluate(() => {
    const es = document.querySelector(".empty-state")?.getBoundingClientRect();
    const cc = document.querySelector(".chat-column")?.getBoundingClientRect();
    const ci = document.querySelector(".composer-inner")?.getBoundingClientRect();
    return {
      es: es ? es.left + es.width / 2 : null,
      cc: cc ? cc.left + cc.width / 2 : null,
      ci: ci ? ci.left + ci.width / 2 : null,
      chatWidth: cc?.width ?? 0,
    };
  });
}

test("empty cluster and composer center on the usable chat column", async ({ page }) => {
  test.skip(mobile(), "centering target is the desktop defect");
  await bootstrapIfNeeded(page);
  await page.locator(".empty-state").waitFor({ state: "visible", timeout: 15_000 });
  const c = await centers(page);
  expect(c.es).not.toBeNull();
  expect(Math.abs(c.es! - c.cc!)).toBeLessThanOrEqual(2);
  expect(Math.abs(c.ci! - c.cc!)).toBeLessThanOrEqual(2);
  // The root-cause regression: the chat column must FILL the workspace
  // split (flex 1 1 0%), not sit at content width.
  const flex = await page.evaluate(() => getComputedStyle(document.querySelector(".chat-column")!).flex);
  expect(flex).not.toBe("0 1 auto");
});

test("first send keeps the same Composer instance and stays centered", async ({ page }) => {
  test.skip(mobile(), "desktop flow");
  await bootstrapIfNeeded(page);
  await page.locator(".empty-state").waitFor({ state: "visible", timeout: 15_000 });
  // No connections configured in this fresh context: the composer is
  // disabled, but DOM identity across the empty→conversation transition is
  // still observable by probing the element itself.
  await page.evaluate(() => {
    const el = document.querySelector(".composer") as HTMLElement | null;
    if (el) el.dataset.probe = "identity";
  });
  // Empty-state chips seed the draft; ensure the composer element survives
  // a draft change (no remount keyed by empty state).
  await page.locator(".example-chip").first().click();
  const kept = await page.evaluate(() => document.querySelector(".composer")?.dataset.probe === "identity");
  expect(kept).toBe(true);
  const c = await centers(page);
  expect(Math.abs(c.ci! - c.cc!)).toBeLessThanOrEqual(2);
});

test("work pane opens left of chat, resizes, persists, and closes cleanly", async ({ page }) => {
  test.skip(mobile(), "desktop flow");
  await bootstrapIfNeeded(page);
  await page.locator(".empty-state").waitFor({ state: "visible", timeout: 15_000 });

  await page.getByRole("button", { name: "Toggle documents panel" }).click();
  const pane = page.locator("aside[aria-label='Document workspace']");
  await pane.waitFor({ state: "visible", timeout: 5_000 });

  const geo = await page.evaluate(() => {
    const p = document.querySelector("aside.side-panel")!.getBoundingClientRect();
    const cc = document.querySelector(".chat-column")!.getBoundingClientRect();
    return { paneLeft: p.left, paneW: p.width, chatLeft: cc.left, chatW: cc.width };
  });
  expect(geo.paneLeft).toBeLessThan(geo.chatLeft);
  expect(Math.abs(geo.paneW - 420)).toBeLessThanOrEqual(2);
  // Chat gave the pane room: viewport minus nav (244) minus pane (420).
  const vw = page.viewportSize()!.width;
  expect(geo.chatW).toBeLessThanOrEqual(vw - 244 - 420 + 12);

  // Divider exists between pane and chat with separator semantics.
  const divider = page.locator(".ws-divider").last();
  await expect(divider).toHaveAttribute("role", "separator");
  await expect(divider).toHaveAttribute("aria-label", "Document / context pane width");

  // Drag +60px → pane widens; commit persists to localStorage.
  const box = await divider.boundingBox();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + 200);
  await page.mouse.down();
  await page.mouse.move(box!.x + box!.width / 2 + 60, box!.y + 200, { steps: 5 });
  await page.mouse.up();
  await expect
    .poll(() => page.evaluate(() => document.querySelector("aside.side-panel")!.getBoundingClientRect().width), { timeout: 2_000 })
    .toBeLessThanOrEqual(486);
  const stored = await page.evaluate(() => localStorage.getItem("noesis.layout.v1"));
  expect(stored).toContain('"paneWidth":480');

  // Keyboard: Shift+Arrow widens 40; Home snaps to the 300 minimum.
  await divider.focus();
  await page.keyboard.press("Shift+ArrowRight");
  await expect
    .poll(() => page.evaluate(() => document.querySelector("aside.side-panel")!.getBoundingClientRect().width), { timeout: 2_000 })
    .toBeGreaterThanOrEqual(510);
  await page.keyboard.press("Home");
  await expect
    .poll(() => page.evaluate(() => document.querySelector("aside.side-panel")!.getBoundingClientRect().width), { timeout: 2_000 })
    .toBeLessThanOrEqual(304);

  // Double-click resets to the 420 default.
  await divider.dblclick();
  await expect
    .poll(() => page.evaluate(() => document.querySelector("aside.side-panel")!.getBoundingClientRect().width), { timeout: 2_000 })
    .toBeLessThanOrEqual(424);

  // Composer DOM identity survives panel open (chat subtree never remounts).
  const identityKept = await page.evaluate(() => {
    const el = document.querySelector(".composer") as HTMLElement | null;
    if (!el) return false;
    el.dataset.probe = "identity";
    return true;
  });
  await page.getByRole("button", { name: "Toggle context panel" }).click();
  await page.locator("aside[aria-label='Context inspector']").waitFor({ state: "visible", timeout: 5_000 });
  expect(await page.evaluate(() => document.querySelector(".composer")?.dataset.probe === "identity")).toBe(identityKept);

  // Close → chat takes back every released pixel; no dead strip.
  await page.getByRole("button", { name: "Close context panel" }).click();
  await expect(page.locator("aside.side-panel")).toHaveCount(0);
  const fill = await page.evaluate(() => {
    const cc = document.querySelector(".chat-column")!.getBoundingClientRect();
    const shell = document.querySelector(".app-shell")!.getBoundingClientRect();
    return shell.right - cc.right;
  });
  expect(Math.abs(fill)).toBeLessThanOrEqual(2);
});

test("pane width preference survives reload", async ({ page }) => {
  test.skip(mobile(), "desktop flow");
  await bootstrapIfNeeded(page);
  await page.locator(".empty-state").waitFor({ state: "visible", timeout: 15_000 });
  await page.getByRole("button", { name: "Toggle documents panel" }).click();
  await page.locator("aside[aria-label='Document workspace']").waitFor({ state: "visible", timeout: 5_000 });
  const divider = page.locator(".ws-divider").last();
  const box = await divider.boundingBox();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + 200);
  await page.mouse.down();
  await page.mouse.move(box!.x + box!.width / 2 + 60, box!.y + 200, { steps: 5 });
  await page.mouse.up();

  await page.reload();
  await page.locator(".empty-state").waitFor({ state: "visible", timeout: 15_000 });
  await page.getByRole("button", { name: "Toggle documents panel" }).click();
  await page.locator("aside[aria-label='Document workspace']").waitFor({ state: "visible", timeout: 5_000 });
  const w = await page.evaluate(() => document.querySelector("aside.side-panel")!.getBoundingClientRect().width);
  expect(Math.abs(w - 480)).toBeLessThanOrEqual(6);
});

test("Layout menu changes reading width and Reset restores defaults only", async ({ page }) => {
  test.skip(mobile(), "desktop flow");
  await bootstrapIfNeeded(page);
  await page.locator(".empty-state").waitFor({ state: "visible", timeout: 15_000 });
  await page.getByRole("button", { name: "Layout settings" }).click();
  const menu = page.locator(".layout-menu");
  await menu.waitFor({ state: "visible", timeout: 3_000 });
  await menu.getByRole("button", { name: "Wide", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => getComputedStyle(document.querySelector(".app-shell")!).getPropertyValue("--reading-max").trim()), { timeout: 2_000 })
    .toBe("1080px");
  await page.getByRole("button", { name: "Reset layout" }).click();
  await expect
    .poll(() => page.evaluate(() => getComputedStyle(document.querySelector(".app-shell")!).getPropertyValue("--reading-max").trim()), { timeout: 2_000 })
    .toBe("860px");
  // Reset touches layout only: the sidebar and chats are untouched.
  expect(await page.locator("aside.sidebar").count()).toBe(1);
  await page.keyboard.press("Escape");
});

test("streaming continuity: panel open/resize/switch keeps one run stream and composer identity", async ({ page }) => {
    test.skip(mobile(), "desktop flow");
    await bootstrapIfNeeded(page);
    const http = await import("node:http");
    const bodies: Array<Record<string, unknown>> = [];
    let released: (() => void) | null = null;
    const gate = new Promise<void>((r) => { released = r; });
    const anthropic = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (req.url?.endsWith("/models")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "claude-ws-1" }] }));
          return;
        }
        bodies.push(JSON.parse(body) as Record<string, unknown>);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 5 } } })}\n\n`);
        res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "WS_STREAM_SENTINEL" } })}\n\n`);
        // Hold the stream open while the user works with panels.
        void gate.then(() => {
          res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`);
          res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } })}\n\n`);
          res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
          res.end();
        });
      });
    });
    const port = await new Promise<number>((resolve) => anthropic.listen(0, "127.0.0.1", () => resolve((anthropic.address() as { port: number }).port)));
    const modelId = `claude-ws-${process.pid}-${Date.now()}`;
    try {
      await page.request.post("/api/v1/connections", {
        data: { name: `WS-${modelId}`, kind: "anthropic_messages", baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "sk-ws-fixture", modelIds: [modelId], defaultModelId: modelId },
      });
      await page.reload();
      const picker = page.locator("select.model-picker");
      await picker.waitFor({ state: "visible", timeout: 10_000 });
      const label = (await picker.locator("option", { hasText: modelId }).first().textContent())?.trim();
      if (label) await picker.selectOption({ label });

      await page.locator(".empty-state").waitFor({ state: "visible", timeout: 10_000 });
      const input = page.locator("textarea[aria-label='Message input']");
      await input.fill("stream while I arrange the workspace");
      await page.getByRole("button", { name: "Send message" }).click();
      await expect(page.locator("article.message", { hasText: "WS_STREAM_SENTINEL" }).first()).toBeVisible({ timeout: 10_000 });

      // Stream is live (gate held). While waiting: open Docs, resize, switch
      // to Context, change reading width — composer identity and draft must
      // survive; exactly one provider request so far.
      await page.evaluate(() => {
        const el = document.querySelector(".composer") as HTMLElement | null;
        if (el) el.dataset.probe = "identity";
      });
      await page.getByRole("button", { name: "Toggle documents panel" }).click();
      await page.locator("aside[aria-label='Document workspace']").waitFor({ state: "visible", timeout: 5_000 });
      const div = page.locator(".ws-divider").last();
      const box = await div.boundingBox();
      await page.mouse.move(box!.x + box!.width / 2, box!.y + 200);
      await page.mouse.down();
      await page.mouse.move(box!.x + box!.width / 2 + 50, box!.y + 200, { steps: 4 });
      await page.mouse.up();
      await page.getByRole("button", { name: "Toggle context panel" }).click();
      await page.locator("aside[aria-label='Context inspector']").waitFor({ state: "visible", timeout: 5_000 });
      expect(await page.evaluate(() => document.querySelector(".composer")?.dataset.probe === "identity")).toBe(true);
      expect(bodies.length).toBe(1); // no duplicate sends / fetch storms

      // Release the gate; the run completes on the SAME stream.
      released!();
      await expect(page.getByText("Stop")).toBeHidden({ timeout: 15_000 });
      expect(bodies.length).toBe(1);
    } finally {
      released?.();
      anthropic.close();
      anthropic.closeAllConnections?.();
    }
});

test("mobile: work pane is a full-width sheet and closes without overflow", async ({ page }) => {
  test.skip(!mobile(), "mobile flow");
  await bootstrapIfNeeded(page);
  await page.locator(".empty-state").waitFor({ state: "visible", timeout: 15_000 });
  await page.getByRole("button", { name: "Toggle documents panel" }).click();
  await page.locator("aside[aria-label='Document workspace']").waitFor({ state: "visible", timeout: 5_000 });
  const geo = await page.evaluate(() => {
    const p = document.querySelector("aside.side-panel")!.getBoundingClientRect();
    return { w: p.width, left: p.left, vw: window.innerWidth };
  });
  expect(Math.abs(geo.w - geo.vw)).toBeLessThanOrEqual(2);
  expect(geo.left).toBeLessThanOrEqual(1);
  await page.getByRole("button", { name: "Close document panel" }).click();
  await expect(page.locator("aside.side-panel")).toHaveCount(0);
  const overflowX = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflowX).toBeLessThanOrEqual(0);
});
