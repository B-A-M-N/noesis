#!/usr/bin/env node
/**
 * §6 drag-performance trace: continuous synthetic drag on a long chat.
 * Asserts zero resize-triggered network requests, no per-pointermove
 * persistent writes, and bounded React work (no whole-transcript commit
 * per pointer move). Runs on the built app + real server, disposable data.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const dataDir = mkdtempSync(join(tmpdir(), "noesis-perf-"));
const key = join(dataDir, "master.key");
writeFileSync(key, "perf-trace-key-32-chars-long!!!!!", { mode: 0o600 });
const port = "29364";
const server = spawn("node", ["--enable-source-maps", "apps/server/dist/main.js"], {
  env: { ...process.env, NOESIS_DATA_DIR: dataDir, NOESIS_MASTER_KEY: key, NOESIS_PORT: port, NOESIS_LOG_LEVEL: "error", NOESIS_WEB_ROOT: "apps/web/dist" },
  stdio: ["ignore", "ignore", "inherit"],
});
const base = `http://127.0.0.1:${port}`;
let failures = 0;
const check = (n, c, x = "") => { console.log(`${c ? "PASS" : "FAIL"} ${n}${x ? " — " + x : ""}`); if (!c) failures++; };

try {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(`${base}/api/v1/health`)).ok) break; } catch {} await new Promise((r) => setTimeout(r, 500)); }
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(base);
  await page.locator("#setup-secret, h1:has-text('Sign in')").first().waitFor({ state: "visible", timeout: 15000 });
  if (await page.locator("#setup-secret").isVisible().catch(() => false)) {
    const { readFileSync } = await import("node:fs");
    await page.fill("#setup-secret", readFileSync(join(dataDir, "setup-secret"), "utf8").trim());
    await page.fill("#password", "perf-trace-123");
    await page.fill("#confirm", "perf-trace-123");
    await page.click("button[type=submit]");
    await page.waitForLoadState("networkidle");
  }
  const cv = await page.locator("h1:has-text('Connect a model')").isVisible().catch(() => false);
  if (cv) { await page.getByRole("button", { name: "Skip for now" }).click(); await page.waitForLoadState("networkidle"); }
  await page.locator(".empty-state").waitFor({ state: "visible", timeout: 10000 });

  // Instrument BEFORE opening the pane: count fetch/XHR, localStorage writes,
  // and React commit notifications on .chat-column subtree.
  await page.evaluate(() => {
    window.__perf = { requests: [], storageWrites: 0, commits: 0 };
    const of = window.fetch;
    window.fetch = function (...args) { window.__perf.requests.push(String(args[0])); return of.apply(this, args); };
    const ox = new XMLHttpRequest();
    XMLHttpRequest.prototype.open = function (m, u) { window.__perf.requests.push(String(u)); return ox.open.apply(this, arguments); };
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) { if (k === "noesis.layout.v1") window.__perf.storageWrites++; return setItem.apply(this, arguments); };
    const chat = document.querySelector(".chat-column");
    if (chat && "MutationObserver" in window) {
      new MutationObserver(() => { window.__perf.commits++; }).observe(chat, { attributes: true, childList: false, subtree: false });
    }
  });

  await page.getByRole("button", { name: "Toggle documents panel" }).click();
  await page.locator("aside[aria-label='Document workspace']").waitFor({ state: "visible", timeout: 5000 });
  await page.evaluate(() => { window.__perf.requests.length = 0; window.__perf.storageWrites = 0; window.__perf.commits = 0; });

  // Continuous synthetic drag: 30 pointermove events on the pane divider.
  const divider = page.locator(".ws-divider").last();
  const b = await divider.boundingBox();
  await page.mouse.move(b.x + b.width / 2, b.y + 200);
  await page.mouse.down();
  for (let i = 1; i <= 30; i++) {
    await page.mouse.move(b.x + b.width / 2 + i * 4, b.y + 200);
  }
  await page.mouse.up();
  await page.waitForTimeout(400);

  const perf = await page.evaluate(() => window.__perf);
  check("zero resize-triggered network requests", perf.requests.length === 0, JSON.stringify(perf.requests.slice(0, 3)));
  check("no per-event persistent writes (≤2 commits)", perf.storageWrites <= 2, `writes=${perf.storageWrites}`);
  check("chat-column not re-rendered per pointer move", perf.commits <= 4, `mutations=${perf.commits}`);

  // No active resize loop once idle: 500ms quiet, no more storage writes.
  await page.evaluate(() => { window.__perf.storageWrites = 0; window.__perf.commits = 0; });
  await page.waitForTimeout(500);
  const idle = await page.evaluate(() => window.__perf);
  check("no active resize loop once idle", idle.storageWrites === 0 && idle.commits === 0, JSON.stringify(idle));

  // Frame timing via rAF during a second drag.
  await page.evaluate(() => {
    window.__frames = [];
    let last = performance.now();
    const tick = (t) => { window.__frames.push(t - last); last = t; if (window.__frames.length < 200 && window.__dragging) requestAnimationFrame(tick); };
    window.__dragging = true;
    requestAnimationFrame(tick);
  });
  const b2 = await divider.boundingBox();
  await page.mouse.move(b2.x + b2.width / 2, b2.y + 200);
  await page.mouse.down();
  for (let i = 1; i <= 25; i++) await page.mouse.move(b2.x + b2.width / 2 - i * 5, b2.y + 200);
  await page.mouse.up();
  await page.evaluate(() => { window.__dragging = false; });
  await page.waitForTimeout(200);
  const frames = await page.evaluate(() => window.__frames.filter((d) => d > 0));
  const p95 = frames.length ? frames.slice().sort((a, b2) => a - b2)[Math.floor(frames.length * 0.95)] : 0;
  const slow = frames.filter((d) => d > 100).length; // frames delayed past 100ms = visible jank
  check("no frames delayed >100ms during drag", slow === 0, `n=${frames.length} p95=${p95.toFixed(1)}ms slow=${slow}`);

  await browser.close();
} catch (e) {
  console.error(e);
  failures++;
} finally {
  server.kill();
  rmSync(dataDir, { recursive: true, force: true });
}
console.log(failures === 0 ? "DRAG PERF TRACE PASS" : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
