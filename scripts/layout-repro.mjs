#!/usr/bin/env node
/**
 * Disposable reproduction of the centering defect at HEAD (e605d07):
 * the empty-state cluster is left-aligned against the sidebar because the
 * .chat-column flex rules target the stale .workspace-chat selector.
 *
 * Serves apps/web/dist (built) + a proxy to the server on :8787 via a
 * pass-through Noesis web root; instead, simply boot the real server with
 * NOESIS_WEB_ROOT=apps/web/dist like the e2e config does.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const dataDir = mkdtempSync(join(tmpdir(), "noesis-layout-"));
const masterKeyPath = join(dataDir, "master.key");
writeFileSync(masterKeyPath, "layout-repro-key-32-chars-long!!!", { mode: 0o600 });

const port = process.env.NOESIS_PORT ?? "29361";
const server = spawn("node", ["--enable-source-maps", "apps/server/dist/main.js"], {
  env: {
    ...process.env,
    NOESIS_DATA_DIR: dataDir,
    NOESIS_MASTER_KEY: masterKeyPath,
    NOESIS_PORT: port,
    NOESIS_LOG_LEVEL: "error",
    NOESIS_WEB_ROOT: "apps/web/dist",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
server.stdout.on("data", (d) => process.env.LAYOUT_DEBUG && console.log("[srv]", String(d)));
server.stderr.on("data", (d) => process.stderr.write(String(d)));

const base = `http://127.0.0.1:${port}`;
let api;
try {
  const { chromium } = await import("@playwright/test");
  api = chromium;
} catch (e) {
  console.error("playwright import failed", e);
  process.exit(1);
}

let exitCode = 0;
try {
  // health wait
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${base}/api/v1/health`);
      if (r.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }

  const browser = await api.launch();
  const page = await browser.newPage({ viewport: { width: 2048, height: 1152 } });
  await page.goto(base);
  // Bootstrap owner
  await page
    .locator("#setup-secret, h1:has-text('Sign in'), h1:has-text('What are you working on?')")
    .first()
    .waitFor({ state: "visible", timeout: 15000 });
  if (await page.locator("#setup-secret").isVisible().catch(() => false)) {
    // read issued secret from dataDir
    const { readFileSync } = await import("node:fs");
    const secret = readFileSync(join(dataDir, "setup-secret"), "utf8").trim();
    await page.fill("#setup-secret", secret);
    await page.fill("#password", "layout-repro-123");
    await page.fill("#confirm", "layout-repro-123");
    await page.click("button[type=submit]");
    await page.waitForLoadState("networkidle");
  }
  // skip connect screen
  const connectVisible = await page.locator("h1:has-text('Connect a model')").isVisible().catch(() => false);
  if (connectVisible) {
    await page.getByRole("button", { name: "Skip for now" }).click();
    await page.waitForLoadState("networkidle");
  }
  await page.locator(".empty-state").waitFor({ state: "visible", timeout: 10000 });

  const measure = () =>
    page.evaluate(() => {
      const es = document.querySelector(".empty-state");
      const rc = document.querySelector(".reading-column");
      const cc = document.querySelector(".chat-column");
      const ci = document.querySelector(".composer-inner");
      const split = document.querySelector(".workspace-split");
      const esBox = es.getBoundingClientRect();
      const esCenter = esBox.left + esBox.width / 2;
      const ccBox = cc.getBoundingClientRect();
      const ccCenter = ccBox.left + ccBox.width / 2;
      const ciBox = ci.getBoundingClientRect();
      return {
        splitWidth: split.getBoundingClientRect().width,
        chatColumnWidth: ccBox.width,
        emptyStateCenter: esCenter,
        chatColumnCenter: ccCenter,
        composerCenter: ciBox.left + ciBox.width / 2,
        readingColumnWidth: rc.getBoundingClientRect().width,
        chatColumnFlex: getComputedStyle(cc).flex,
        esDelta: Math.abs(esCenter - ccCenter),
        compDelta: Math.abs(ciBox.left + ciBox.width / 2 - ccCenter),
      };
    });

  const before = await measure();
  console.log("BEFORE (buggy):", JSON.stringify(before, null, 2));
  if (before.esDelta > 2 || before.compDelta > 2 || before.chatColumnFlex === "0 1 auto") exitCode = 1;

  await browser.close();
} catch (e) {
  console.error(e);
  exitCode = 2;
} finally {
  server.kill();
  rmSync(dataDir, { recursive: true, force: true });
}
console.log(exitCode === 0 ? "centering OK" : "centering DEFECT reproduced (exit 1)");
process.exit(exitCode);
