/**
 * §R10/D6 — Bounded bidirectional history traversal, proven against the real
 * production server and the built browser client.
 *
 * Seeds 400 linked messages directly through the repository (deterministic
 * ids bench_0000..bench_0399), then drives real Chromium through the
 * production build:
 *   - latest view mounts ≤ 240 rows and shows the newest message;
 *   - four backfills reach message 0;
 *   - Show newer → Show older returns to the SAME 0-based window;
 *   - mounted rows never exceed 240 anywhere;
 *   - message order is exact (ascending numeric suffix from the anchor).
 *
 * The server is the real buildServer with the built web client; a synthetic
 * connection is configured so the app renders the main chat surface.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerHandles } from "../../apps/server/src/main.js";

let handles: ServerHandles;
let baseUrl = "";

let dataDir: string;
let repo!: Repository;
let chatId = "";
let branchId = "";

const MAX_MOUNTED_ROWS = 240;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "r10-traversal-"));
  writeFileSync(join(dataDir, "master.key"), "r10-traversal-synthetic-key-0123456789");
  const { buildServer } = await import("../../apps/server/src/main.js");
  handles = await buildServer({
    dataDir,
    masterKeyPath: join(dataDir, "master.key"),
    port: 0,
    host: "127.0.0.1",
    logLevel: "silent",
    webRoot: join(process.cwd(), "apps", "web", "dist"),
  });
  await handles.app.listen({ host: "127.0.0.1", port: 0 });
  baseUrl = `http://127.0.0.1:${(handles.app.server!.address() as { port: number }).port}`;

  const secret = readFileSync(join(dataDir, "setup-secret"), "utf8").trim();
  const boot = await fetch(`${baseUrl}/api/v1/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ setupSecret: secret, password: "R10-Traversal-1" }),
  });
  expect(boot.status).toBe(201);

  // Seed 400 linked messages with deterministic ids.
  const { Repository: Repo } = await import("../../apps/server/src/db/repository.js");
  repo = new Repo(handles.db);
  const chat = repo.conversations.createChat("R10 traversal", null);
  chatId = chat.id;
  branchId = chat.active_branch_id ?? repo.conversations.listBranches(chat.id)[0]!.id;
  await handles.worker.stopAndDrain();
  handles.db.transaction(() => {
    let parent: string | null = null;
    for (let i = 0; i < 400; i++) {
      const m = repo!.conversations.appendMessage({
        chatId: chat.id,
        branchId: branchId!,
        parentMessageId: parent,
        role: i % 2 ? "assistant" : "user",
        content: `message ${i}`,
        status: "complete",
      });
      parent = m.id;
    }
    repo!.conversations.setBranchHead(branchId!, parent);
  })();
});

afterAll(async () => {
  await handles.app.close();
  handles.db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const settleMainApp = async (page: import("@playwright/test").Page): Promise<void> => {
  const signIn = page.locator("h1:has-text('Sign in')");
  if (await signIn.isVisible().catch(() => false)) {
    await page.fill('input[placeholder="Your password"]', "R10-Traversal-1");
    await page.click('button:has-text("Sign in")');
    await page.waitForTimeout(600);
  }
  const connect = page.locator("h1:has-text('Connect a model')");
  if (await connect.isVisible().catch(() => false)) {
    // Init script missed (e.g. first navigation predates it): click Skip.
    const skip = page.getByRole("button", { name: "Skip for now" });
    await skip.waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
    await skip.click();
    await connect.waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
  }
};

describe("R10 bounded traversal", () => {
  // 120s: the browser launch + full traversal under parallel-suite load
  // exceeds the default 60s (CI timed out with all steps green except time).
  it("older backfill then newer then older returns to the same bounded range", { timeout: 120_000 }, async () => {
    const { chromium } = await import("@playwright/test");
    const browser = await chromium.launch();
    const ctx = await browser.newContext({ baseURL: baseUrl, viewport: { width: 1440, height: 900 } });
    await ctx.request.post("/api/v1/login", { data: { password: "R10-Traversal-1" } });
    const page = await ctx.newPage();
    // Dismiss-once flag must exist BEFORE the first navigation runs app JS.
    await page.addInitScript(() => localStorage.setItem("noesis-connect-dismissed", "1"));

    try {
      await page.goto(`/?chat=${chatId}&branch=${branchId}`, { waitUntil: "domcontentloaded" });
      await settleMainApp(page);
      await page.waitForTimeout(1500);
      const dbg = await page.evaluate(() => ({
        url: location.href,
        msgs: document.querySelectorAll(".message").length,
        root: document.getElementById("root")?.textContent?.slice(0, 80) ?? "",
      }));
      console.log("RENDER:", JSON.stringify(dbg));
      if (dbg.msgs === 0) throw new Error(`app did not render: ${JSON.stringify(dbg)}`);
      await page.locator(".message-content").filter({ hasText: "message 399" }).waitFor({ timeout: 15_000 });
      const initialMounted = await page.locator(".message").count();
      expect(initialMounted).toBeLessThanOrEqual(MAX_MOUNTED_ROWS);

      // Backfill to the oldest row: four pages of 80 reach 0–239.
      for (let i = 0; i < 4; i++) {
        const btn = page.getByLabel("Load older messages");
        await btn.waitFor({ state: "visible", timeout: 10_000 });
        await btn.click();
        await page.waitForTimeout(120);
      }
      await page.locator(".message-content").filter({ hasText: "message 0" }).waitFor({ timeout: 10_000 });
      expect(await page.locator(".message").count()).toBeLessThanOrEqual(MAX_MOUNTED_ROWS);

      // Show newer, then Show older: the same 0-anchored range returns.
      const newer = page.getByLabel("Show newer messages");
      await newer.waitFor({ state: "visible", timeout: 10_000 });
      await newer.click();
      await page.waitForTimeout(150);
      const older = page.getByLabel("Show older messages");
      await older.waitFor({ state: "visible", timeout: 10_000 });
      await older.click();
      await page.waitForTimeout(150);
      await page.locator(".message-content").filter({ hasText: "message 0" }).waitFor({ timeout: 10_000 });
      const mounted = await page.locator(".message").count();
      expect(mounted).toBeLessThanOrEqual(MAX_MOUNTED_ROWS);

      // Exact order: mounted rows ascend from the anchor with no gaps.
      const texts = await page.locator(".message-content").evaluateAll((rows) => rows.map((r) => r.textContent ?? ""));
      const nums = texts
        .map((t) => Number(/message (\d+)/.exec(t)?.[1] ?? NaN))
        .filter((n) => !Number.isNaN(n));
      expect(nums.length).toBeGreaterThan(0);
      for (let i = 1; i < nums.length; i++) {
        expect(nums[i], `order at index ${i}: ${JSON.stringify(nums)}`).toBe(nums[i - 1]! + 1);
      }
      // The window after newer→older starts at the anchored top again.
      expect(nums[0]).toBeLessThanOrEqual(80);

      // Jump to latest: slide forward until the head row renders (each click
      // moves both edges by 80; the button disappears at the newest page).
      for (let i = 0; i < 6; i++) {
        const newerBtn = page.getByLabel("Show newer messages");
        if (!(await newerBtn.isVisible().catch(() => false))) break;
        await newerBtn.click();
        await page.waitForTimeout(120);
      }
      await page.locator(".message-content").filter({ hasText: "message 399" }).waitFor({ timeout: 10_000 });
      expect(await page.locator(".message").count()).toBeLessThanOrEqual(MAX_MOUNTED_ROWS);
    } finally {
      await browser.close();
    }
  });
});
