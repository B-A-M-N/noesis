import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import http from "node:http";

let cachedSecret: string | null = null;
function issuedSetupSecret(): string {
  if (cachedSecret) return cachedSecret;
  const info = test.info();
  const dir = (info.project.use as { e2eDataDir?: string }).e2eDataDir;
  if (!dir) throw new Error("use.e2eDataDir is not configured");
  cachedSecret = readFileSync(join(dir, "setup-secret"), "utf8").trim();
  return cachedSecret;
}

function attachErrorGuards(page: import("@playwright/test").Page) {
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
  });
  return {
    assertClean: () => expect(errors).toEqual([]),
  };
}

async function bootstrapIfNeeded(page: import("@playwright/test").Page): Promise<void> {
  await page.goto("/");
  await page
    .locator("#setup-secret, h1:has-text('Sign in'), h1:has-text('What are you working on?')")
    .first()
    .waitFor({ state: "visible", timeout: 10_000 })
    .catch(() => {});
  const setupVisible = await page.locator("#setup-secret").isVisible().catch(() => false);
  if (setupVisible) {
    await page.fill("#setup-secret", issuedSetupSecret());
    await page.fill("#password", "e2e-password-123");
    await page.fill("#confirm", "e2e-password-123");
    await page.click("button[type=submit]");
    await page.waitForLoadState("networkidle");
    await page
      .locator("h1:has-text('Connect a model'), h1:has-text('What are you working on?')")
      .first()
      .waitFor({ state: "visible", timeout: 10_000 })
      .catch(() => {});
    const skip = page.getByRole("button", { name: "Skip for now" });
    if (await skip.isVisible().catch(() => false)) {
      await skip.click();
      await page.waitForLoadState("networkidle");
    }
    return;
  }
  const signInVisible = await page.locator("h1:has-text('Sign in')").isVisible().catch(() => false);
  if (signInVisible) {
    await page.fill("#password", "e2e-password-123");
    await page.click("button[type=submit]");
    await page.waitForLoadState("networkidle");
  }
  const skip = page.getByRole("button", { name: "Skip for now" });
  if (await skip.isVisible().catch(() => false)) {
    await skip.click();
    await page.waitForLoadState("networkidle");
  }
}

async function openSidebarIfNeeded(page: import("@playwright/test").Page): Promise<void> {
  const sidebarOpen = await page.locator("aside.sidebar.open").isVisible().catch(() => false);
  if (sidebarOpen) return;
  const toggle = page.getByRole("button", { name: /Toggle sidebar/i });
  if (await toggle.isVisible().catch(() => false)) {
    await toggle.click();
  }
}

test.describe("WebUI completions: archived projects, chat move, Sign out, Compare UI, and Document conflict Save as copy", () => {
  test("Archive & restore project, move chat to project, and Sign out -> Sign in", async ({ page }) => {
    await bootstrapIfNeeded(page);
    const guard = attachErrorGuards(page);

    const projName = `ArchiveProj-${Date.now()}`;
    const chatTitle = `MoveChat-${Date.now()}`;

    await openSidebarIfNeeded(page);
    await page.getByRole("button", { name: "New project", exact: true }).click();
    await page.getByLabel("Project name", { exact: true }).fill(projName);
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await expect(page.getByRole("button", { name: new RegExp(projName) }).first()).toBeVisible();

    // Archive project -> open Archived -> verify Archived projects list -> Restore project
    await page.getByRole("button", { name: `Archive project ${projName}`, exact: true }).click();
    await page.getByRole("button", { name: "Archived", exact: true }).click();
    const restoreProjBtn = page.getByRole("button", { name: `Restore project ${projName}`, exact: true });
    await expect(restoreProjBtn).toBeVisible();
    await restoreProjBtn.click();
    await expect(page.getByRole("button", { name: new RegExp(projName) }).first()).toBeVisible();

    // Create a personal chat and move it into the restored project via chat options menu
    await page.request.post("/api/v1/chats", { data: { title: chatTitle } });
    await page.reload();
    await page.waitForLoadState("networkidle");
    await openSidebarIfNeeded(page);
    await page.getByRole("button", { name: `Options for ${chatTitle}`, exact: true }).click();
    const moveSelect = page.getByLabel(`Move ${chatTitle} to project`, { exact: true });
    await expect(moveSelect).toBeVisible();
    await moveSelect.selectOption({ label: projName });

    // Sign out via visible Sign out button -> Sign in screen appears -> sign back in
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(page.locator("h1:has-text('Sign in')")).toBeVisible();
    await page.fill("#password", "e2e-password-123");
    await page.click("button[type=submit]");
    await page.waitForLoadState("networkidle");
    await expect(page.getByLabel("Message input", { exact: true })).toBeVisible();

    guard.assertClean();
  });

  test("Compare two connections via UI and DocumentPanel 409 conflict Save as copy", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    const makePeer = (replyText: string) =>
      http.createServer(async (req, res) => {
        for await (const _ of req) {
          // drain
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: replyText }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        );
      });

    const leftPeer = makePeer("LEFT_COMPARE_ANSWER");
    const rightPeer = makePeer("RIGHT_COMPARE_ANSWER");
    await new Promise<void>((r) => leftPeer.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => rightPeer.listen(0, "127.0.0.1", r));
    const leftPort = (leftPeer.address() as { port: number }).port;
    const rightPort = (rightPeer.address() as { port: number }).port;

    try {
      await bootstrapIfNeeded(page);
      const leftModel = `cmp-left-${Date.now()}`;
      const rightModel = `cmp-right-${Date.now()}`;

      await page.request.post("/api/v1/connections", {
        data: {
          name: `LeftConn-${Date.now()}`,
          kind: "chat_completions",
          baseUrl: `http://127.0.0.1:${leftPort}`,
          apiKey: "synthetic",
          defaultModelId: leftModel,
          modelIds: [leftModel],
        },
      });
      await page.request.post("/api/v1/connections", {
        data: {
          name: `RightConn-${Date.now()}`,
          kind: "chat_completions",
          baseUrl: `http://127.0.0.1:${rightPort}`,
          apiKey: "synthetic",
          defaultModelId: rightModel,
          modelIds: [rightModel],
        },
      });

      await page.reload();
      await page.waitForLoadState("networkidle");

      // Select left model and send initial turn
      const modelsList = ((await (await page.request.get("/api/v1/models")).json()) as {
        models: Array<{ id: string; model_id: string }>;
      }).models;
      const leftRef = modelsList.find((m) => m.model_id === leftModel)!.id;
      const rightRef = modelsList.find((m) => m.model_id === rightModel)!.id;
      await page.getByLabel("Model", { exact: true }).selectOption(leftRef);

      const input = page.getByLabel("Message input", { exact: true });
      await input.fill("Compare this question");
      await input.press("Enter");
      await expect(page.getByText("LEFT_COMPARE_ANSWER").first()).toBeVisible({ timeout: 10_000 });

      // Trigger Compare UI on the user message
      await page.getByRole("button", { name: "Compare two models", exact: true }).first().click();
      await expect(page.getByLabel("Compare two models panel", { exact: true })).toBeVisible();
      await page.getByLabel("Compare left model", { exact: true }).selectOption(leftRef);
      await page.getByLabel("Compare right model", { exact: true }).selectOption(rightRef);
      const cmpRespP = page.waitForResponse((r) => r.url().endsWith("/compare") && r.request().method() === "POST");
      await page.getByRole("button", { name: "Run compare", exact: true }).click();
      const cmpResp = await cmpRespP;
      expect(cmpResp.status()).toBe(200);
      const cmpData = (await cmpResp.json()) as { runs: Array<{ branchId: string; runId: string }> };
      expect(cmpData.runs).toHaveLength(2);
      expect(cmpData.runs[0]!.branchId).not.toBe(cmpData.runs[1]!.branchId);

      // Verify DocumentPanel 409 conflict shows actual revision r2 and Save as copy preserves edits
      await page.getByRole("button", { name: "Toggle documents panel", exact: true }).click();
      await page.getByRole("button", { name: "+ New document", exact: true }).click();
      const secText = page.getByLabel("Section 1 text", { exact: true });
      await expect(secText).toBeVisible();

      // Simulate a concurrent revision from another tab (r1 -> r2)
      const docsList = ((await (await page.request.get("/api/v1/documents")).json()) as {
        documents: Array<{ id: string; current_revision: number }>;
      }).documents;
      const docId = docsList[0]!.id;
      const bgRev = await page.request.post(`/api/v1/documents/${docId}/revisions`, {
        data: {
          baseRevision: 1,
          author: "user",
          sections: [{ title: "Draft", text: "Updated by tab 2" }],
          changeSummary: "Tab 2 edit",
        },
      });
      expect(bgRev.status()).toBe(200);

      // Edit locally and click Save revision -> server returns 409 (actual=2)
      await secText.fill("My unsaved local edits");
      const conflictP = page.waitForResponse((r) => r.url().includes(`/documents/${docId}/revisions`) && r.request().method() === "POST");
      await page.getByRole("button", { name: "Save revision", exact: true }).click();
      expect((await conflictP).status()).toBe(409);

      // Verify actual conflicting revision r2 is shown and Save as copy creates a new doc with local edits
      await expect(page.getByRole("button", { name: "Reload latest (r2)", exact: true })).toBeVisible();
      const copyBtn = page.getByRole("button", { name: "Save as copy", exact: true });
      await expect(copyBtn).toBeVisible();
      await copyBtn.click();
      await expect(page.getByText("Saved edits as a new copy.")).toBeVisible();
      await expect(page.getByLabel("Section 1 text", { exact: true })).toHaveValue("My unsaved local edits");

      // Note: 409 was intentional fault injection; ensure zero pageerrors occurred.
      expect(pageErrors).toEqual([]);
    } finally {
      leftPeer.close();
      leftPeer.closeAllConnections();
      rightPeer.close();
      rightPeer.closeAllConnections();
    }
  });
});
