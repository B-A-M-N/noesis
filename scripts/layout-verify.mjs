#!/usr/bin/env node
/**
 * Disposable interactive verification: dividers (drag + keyboard), layout
 * menu, pane open/switch/close, composer identity across panel transitions,
 * responsive overrides. Extends layout-repro; not a permanent test.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const dataDir = mkdtempSync(join(tmpdir(), "noesis-ws-"));
const masterKeyPath = join(dataDir, "master.key");
writeFileSync(masterKeyPath, "ws-verify-key-32-chars-long!!!!!", { mode: 0o600 });

const port = "29362";
const server = spawn("node", ["--enable-source-maps", "apps/server/dist/main.js"], {
  env: {
    ...process.env,
    NOESIS_DATA_DIR: dataDir,
    NOESIS_MASTER_KEY: masterKeyPath,
    NOESIS_PORT: port,
    NOESIS_LOG_LEVEL: "error",
    NOESIS_WEB_ROOT: "apps/web/dist",
  },
  stdio: ["ignore", "ignore", "inherit"],
});

const base = `http://127.0.0.1:${port}`;
let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`);
  if (!cond) failures++;
};

try {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${base}/api/v1/health`)).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch();

  // ---------- desktop ----------
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(base);
  await page.locator("#setup-secret, h1:has-text('Sign in')").first().waitFor({ state: "visible", timeout: 15000 });
  if (await page.locator("#setup-secret").isVisible().catch(() => false)) {
    const { readFileSync } = await import("node:fs");
    await page.fill("#setup-secret", readFileSync(join(dataDir, "setup-secret"), "utf8").trim());
    await page.fill("#password", "ws-verify-123");
    await page.fill("#confirm", "ws-verify-123");
    await page.click("button[type=submit]");
    await page.waitForLoadState("networkidle");
  }
  const connectVisible = await page.locator("h1:has-text('Connect a model')").isVisible().catch(() => false);
  if (connectVisible) { await page.getByRole("button", { name: "Skip for now" }).click(); await page.waitForLoadState("networkidle"); }
  await page.locator(".empty-state").waitFor({ state: "visible", timeout: 10000 });

  // --- 1. centering at 1440x900 ---
  const centers = await page.evaluate(() => {
    const es = document.querySelector(".empty-state").getBoundingClientRect();
    const cc = document.querySelector(".chat-column").getBoundingClientRect();
    const ci = document.querySelector(".composer-inner").getBoundingClientRect();
    return { es: es.left + es.width / 2, cc: cc.left + cc.width / 2, ci: ci.left + ci.width / 2 };
  });
  check("empty cluster centered (1440)", Math.abs(centers.es - centers.cc) <= 2, `delta=${Math.abs(centers.es - centers.cc).toFixed(1)}`);
  check("composer centered (1440)", Math.abs(centers.ci - centers.cc) <= 2, `delta=${Math.abs(centers.ci - centers.cc).toFixed(1)}`);

  // --- 2. vertical centering of the empty group ---
  const vert = await page.evaluate(() => {
    const cc = document.querySelector(".chat-column").getBoundingClientRect();
    const es = document.querySelector(".empty-state").getBoundingClientRect();
    const cb = document.querySelector(".composer-bar").getBoundingClientRect();
    const groupTop = Math.min(es.top, cb.top);
    const groupBottom = Math.max(es.bottom, cb.bottom);
    const slackTop = groupTop - cc.top;
    const slackBottom = cc.bottom - groupBottom;
    return { slackTop, slackBottom, esVisible: es.height > 0 };
  });
  check("empty group vertically balanced", Math.abs(vert.slackTop - vert.slackBottom) <= 40, `top=${vert.slackTop.toFixed(0)} bottom=${vert.slackBottom.toFixed(0)}`);

  // --- 3. open Docs pane; assert it is LEFT of chat, divider present, chat shrank ---
  await page.getByRole("button", { name: "Toggle documents panel" }).click();
  await page.locator("aside[aria-label='Document workspace']").waitFor({ state: "visible", timeout: 5000 });
  const geo1 = await page.evaluate(() => {
    const pane = document.querySelector("aside.side-panel").getBoundingClientRect();
    const cc = document.querySelector(".chat-column").getBoundingClientRect();
    const div = document.querySelector(".ws-divider");
    return { paneLeft: pane.left, chatLeft: cc.left, paneW: pane.width, ccW: cc.width, divPresent: !!div };
  });
  check("pane sits left of chat", geo1.paneLeft < geo1.chatLeft && geo1.paneLeft + geo1.paneW <= geo1.chatLeft + 1);
  check("pane width = 420 default", Math.abs(geo1.paneW - 420) <= 2, `w=${geo1.paneW}`);
  check("divider present between pane and chat", geo1.divPresent);
  check("chat shrank after opening pane", geo1.ccW <= 780, `chatW=${geo1.ccW}`);

  // --- 4. drag the pane divider +60px; chat grows back; commit persists ---
  const divider = page.locator(".ws-divider").last();
  const db = await divider.boundingBox();
  await page.mouse.move(db.x + db.width / 2, db.y + 200);
  await page.mouse.down();
  await page.mouse.move(db.x + db.width / 2 + 60, db.y + 200, { steps: 5 });
  await page.mouse.up();
  const geo2 = await page.evaluate(() => {
    const pane = document.querySelector("aside.side-panel").getBoundingClientRect();
    return { paneW: pane.width };
  });
  check("pane drag widened to ~480", Math.abs(geo2.paneW - 480) <= 6, `w=${geo2.paneW}`);
  // reload → preference restored (before the later double-click reset)
  await page.reload();
  await page.locator(".empty-state").waitFor({ state: "visible", timeout: 10000 });
  await page.getByRole("button", { name: "Toggle documents panel" }).click();
  await page.locator("aside[aria-label='Document workspace']").waitFor({ state: "visible", timeout: 5000 });
  const geo3 = await page.evaluate(() => document.querySelector("aside.side-panel").getBoundingClientRect().width);
  const stored3 = await page.evaluate(() => localStorage.getItem("noesis.layout.v1"));
  const var3 = await page.evaluate(() => {
    const el = document.querySelector(".app-shell");
    return JSON.stringify({
      pane: el.style.getPropertyValue("--ws-pane-width"),
      nav: el.style.getPropertyValue("--ws-nav-width"),
      inline: el.getAttribute("style"),
    });
  });
  check("pane width persists across reload", Math.abs(geo3 - 480) <= 6, `w=${geo3} var=${var3} stored=${stored3}`);

  // --- 5. keyboard: focus divider, ArrowRight +40 (Shift), verify ---
  const div2 = page.locator(".ws-divider").last();
  await div2.focus();
  await page.keyboard.press("Shift+ArrowRight");
  await page.waitForTimeout(150);
  const geo4 = await page.evaluate(() => document.querySelector("aside.side-panel").getBoundingClientRect().width);
  check("keyboard Shift+Arrow widens +40", Math.abs(geo4 - (480 + 40)) <= 8, `w=${geo4}`);
  await div2.focus();
  await page.keyboard.press("Home");
  await page.waitForTimeout(150);
  const geo5 = await page.evaluate(() => document.querySelector("aside.side-panel").getBoundingClientRect().width);
  check("Home snaps to min 300", Math.abs(geo5 - 300) <= 4, `w=${geo5}`);
  await page.keyboard.press("End");
  await page.waitForTimeout(150);
  const geo6 = await page.evaluate(() => document.querySelector("aside.side-panel").getBoundingClientRect().width);
  check("End snaps to max", geo6 >= geo4 - 6, `w=${geo6}`);

  // --- 6. double-click reset ---
  await div2.dblclick();
  await page.waitForTimeout(150);
  const geo7 = await page.evaluate(() => document.querySelector("aside.side-panel").getBoundingClientRect().width);
  check("double-click resets pane to 420", Math.abs(geo7 - 420) <= 4, `w=${geo7}`);

  // --- 7. switch Docs → Context reuses the same space; no remount of composer ---
  const composerBefore = await page.evaluate(() => {
    const c = document.querySelector(".composer");
    c.dataset.probe = "identity";
    return true;
  });
  await page.getByRole("button", { name: "Toggle context panel" }).click();
  await page.locator("aside[aria-label='Context inspector']").waitFor({ state: "visible", timeout: 5000 });
  const docsGone = (await page.locator("aside[aria-label='Document workspace']").count()) === 0;
  const composerKept = await page.evaluate(() => document.querySelector(".composer")?.dataset.probe === "identity");
  check("Context replaces Docs in same slot", docsGone);
  check("composer DOM identity preserved across panel switch", composerKept && composerBefore);

  // --- 8. pane width preserved across Docs→Context switch ---
  const geo8 = await page.evaluate(() => document.querySelector("aside.side-panel").getBoundingClientRect().width);
  check("pane width survives mode switch", Math.abs(geo8 - 420) <= 4, `w=${geo8}`);

  // --- 9. nav divider drag; sidebar widens; chat takes back pixels on collapse ---
  const navDiv = page.locator(".ws-divider").first();
  const nb = await navDiv.boundingBox();
  await page.mouse.move(nb.x + nb.width / 2, nb.y + 200);
  await page.mouse.down();
  await page.mouse.move(nb.x + nb.width / 2 + 40, nb.y + 200, { steps: 4 });
  await page.mouse.up();
  await page.waitForTimeout(150);
  const navW = await page.evaluate(() => document.querySelector("aside.sidebar").getBoundingClientRect().width);
  check("nav divider drag widens sidebar", navW > 270, `w=${navW}`);

  // --- 10. close pane; chat takes back all pixels; no dead strip ---
  await page.getByRole("button", { name: "Close context panel" }).click();
  await page.waitForTimeout(150);
  const geo9 = await page.evaluate(() => {
    const cc = document.querySelector(".chat-column").getBoundingClientRect();
    const shell = document.querySelector(".app-shell").getBoundingClientRect();
    return { chatRight: cc.right, shellRight: shell.right, paneCount: document.querySelectorAll("aside.side-panel").length };
  });
  check("pane closed", geo9.paneCount === 0);
  check("chat fills to shell right edge", Math.abs(geo9.chatRight - geo9.shellRight) <= 2, `gap=${(geo9.shellRight - geo9.chatRight).toFixed(1)}`);

  // --- 11. Layout menu: change reading width; verify var; reset restores ---
  await page.getByRole("button", { name: "Layout settings" }).click();
  await page.locator(".layout-menu").waitFor({ state: "visible", timeout: 3000 });
  await page.getByRole("button", { name: "Wide", exact: true }).click();
  await page.waitForTimeout(120);
  const rm = await page.evaluate(() => getComputedStyle(document.querySelector(".app-shell")).getPropertyValue("--reading-max").trim());
  check("Layout menu Wide → --reading-max 1080", rm === "1080px", rm);
  await page.getByRole("button", { name: "Reset layout" }).click();
  await page.waitForTimeout(120);
  const rm2 = await page.evaluate(() => getComputedStyle(document.querySelector(".app-shell")).getPropertyValue("--reading-max").trim());
  check("Reset layout restores 860", rm2 === "860px", rm2);
  const chatsStillThere = (await page.locator("aside.sidebar").count()) === 1;
  check("Reset leaves chats/sidebar alone", chatsStillThere);
  await page.keyboard.press("Escape");

  // --- 12. text size change flows to messages ---
  await page.getByRole("button", { name: "Layout settings" }).click();
  await page.locator("#layout-text-size").fill("20");
  await page.waitForTimeout(120);
  const ts = await page.evaluate(() => getComputedStyle(document.querySelector(".app-shell")).getPropertyValue("--ws-text-size").trim());
  check("text size var updates", ts === "20px", ts);
  await page.keyboard.press("Escape");

  // ---------- narrow viewport: pane overlay + mobile ----------
  const mob = await browser.newPage({ viewport: { width: 390, height: 740 }, hasTouch: true });
  await mob.goto(base);
  // sign-in (fresh context)
  await mob.locator("h1:has-text('Sign in')").waitFor({ state: "visible", timeout: 10000 }).catch(() => {});
  if (await mob.locator("#password").isVisible().catch(() => false)) {
    await mob.fill("#password", "ws-verify-123");
    await mob.click("button[type=submit]");
    await mob.waitForLoadState("networkidle");
  }
  const mobConnect = await mob.locator("h1:has-text('Connect a model')").isVisible().catch(() => false);
  if (mobConnect) { await mob.getByRole("button", { name: "Skip for now" }).click(); await mob.waitForLoadState("networkidle"); }
  await mob.locator(".empty-state").waitFor({ state: "visible", timeout: 10000 });
  await mob.getByRole("button", { name: "Toggle documents panel" }).click();
  await mob.locator("aside[aria-label='Document workspace']").waitFor({ state: "visible", timeout: 5000 });
  const mobGeo = await mob.evaluate(() => {
    const pane = document.querySelector("aside.side-panel").getBoundingClientRect();
    return { w: pane.width, left: pane.left, right: pane.right, vw: window.innerWidth };
  });
  check("mobile pane is full-width sheet", Math.abs(mobGeo.w - mobGeo.vw) <= 2 && mobGeo.left <= 1, `w=${mobGeo.w} vw=${mobGeo.vw}`);
  await mob.getByRole("button", { name: "Close document panel" }).click();
  const mobPaneGone = (await mob.locator("aside.side-panel").count()) === 0;
  check("mobile pane closes", mobPaneGone);

  // no page-level horizontal overflow on mobile
  const overflowX = await mob.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check("no horizontal overflow (390px)", overflowX <= 0, `overflow=${overflowX}px`);

  await browser.close();
} catch (e) {
  console.error(e);
  failures++;
} finally {
  server.kill();
  rmSync(dataDir, { recursive: true, force: true });
}
console.log(failures === 0 ? "ALL WORKSPACE CHECKS PASS" : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
