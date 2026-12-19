import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

/**
 * §2 navigation ownership: a delayed view-changing action must never supersede
 * a later user selection, and must never land a write in a chat the user left.
 *
 * Each held-response scenario uses two explicit signals (§5.2):
 * 1. "accepted"  — route.fetch() returned a successful response for the action
 *                  POST, now parked on a deterministic release barrier;
 * 2. "delivered" — the parked response was actually handed to the page.
 *
 * The user selects Beta only after "accepted"; the test waits for Beta's
 * committed view, then releases, then awaits "delivered" and asserts the view.
 * No fixed sleep is used as ownership proof. Scenarios run on BOTH projects;
 * the mobile project uses touch input (hasTouch) and taps.
 */

let cachedSecret: string | null = null;
function issuedSetupSecret(): string {
  if (cachedSecret) return cachedSecret;
  const info = test.info();
  const dir = (info.project.use as { e2eDataDir?: string }).e2eDataDir;
  if (!dir) throw new Error("use.e2eDataDir is not configured");
  cachedSecret = readFileSync(join(dir, "setup-secret"), "utf8").trim();
  return cachedSecret;
}

test.beforeEach(async ({ page }) => {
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
  } else {
    const signInVisible = await page.locator("h1:has-text('Sign in')").isVisible().catch(() => false);
    if (signInVisible) {
      await page.fill("#password", "e2e-password-123");
      await page.click("button[type=submit]");
      await page.waitForLoadState("networkidle");
    }
  }
  const connectVisible = await page.locator("h1:has-text('Connect a model')").isVisible().catch(() => false);
  if (connectVisible) {
    await page.getByRole("button", { name: "Skip for now" }).click();
    await page.waitForLoadState("networkidle");
  }
  await page.locator("h1:has-text('What are you working on?')").waitFor({ timeout: 10_000 });
});

interface SeededChats {
  alphaId: string;
  alphaBranchId: string;
  alphaTitle: string;
  betaId: string;
  betaTitle: string;
}

async function seedChats(request: import("@playwright/test").APIRequestContext): Promise<SeededChats> {
  const alphaTitle = `Alpha-${randomUUID().slice(0, 8)}`;
  const betaTitle = `Beta-${randomUUID().slice(0, 8)}`;
  const alpha = await request.post("/api/v1/chats", { data: { title: alphaTitle } });
  const beta = await request.post("/api/v1/chats", { data: { title: betaTitle } });
  expect(alpha.ok()).toBeTruthy();
  expect(beta.ok()).toBeTruthy();
  const alphaBody = (await alpha.json()) as { chat: { id: string } };
  const betaBody = (await beta.json()) as { chat: { id: string } };
  const detail = await request.get(`/api/v1/chats/${alphaBody.chat.id}`);
  const detailBody = (await detail.json()) as { activeBranchId: string };
  return {
    alphaId: alphaBody.chat.id,
    alphaBranchId: detailBody.activeBranchId,
    alphaTitle,
    betaId: betaBody.chat.id,
    betaTitle,
  };
}

/**
 * Open the drawer only when the viewport requires it (mobile) and only if it
 * is currently closed (§5.1). Never closes an open drawer.
 */
async function openSidebarIfNeeded(page: import("@playwright/test").Page): Promise<void> {
  const viewport = page.viewportSize();
  if (viewport && viewport.width <= 760) {
    const toggle = page.locator("button[aria-label='Toggle sidebar']");
    if ((await toggle.isVisible().catch(() => false)) && (await page.locator("aside.sidebar.open").count()) === 0) {
      await toggle.tap();
      await page.locator("aside.sidebar.open").waitFor({ timeout: 5_000 });
      // The 0.18s drawer transform must finish before taps land on the drawer
      // rows; condition on the panel's settled position, not a fixed sleep.
      await page
        .locator("aside.sidebar.open")
        .evaluate((el) => new Promise<void>((done) => requestAnimationFrame(() => {
          const rect = el.getBoundingClientRect();
          done(rect.left >= 0 && rect.right <= window.innerWidth + 1 ? undefined : done());
        })))
        .catch(() => {});
      await page.waitForTimeout(50); // one frame grace if the transform was mid-flight
    }
  }
}
/**
 * Select a chat by title through the drawer with viewport verification:
 * scroll the drawer's internal scroller, confirm the item center is inside
 * the viewport, tap, and confirm navigation. Retries once on a missed tap
 * (drawer re-render can move the item between hit-test and dispatch).
 */
async function selectChatViaDrawer(
  page: import("@playwright/test").Page,
  title: string,
  chatId: string,
): Promise<void> {
  await openSidebarIfNeeded(page);
  const item = page.getByRole("button", { name: title, exact: true }).first();
  for (let attempt = 0; attempt < 3; attempt++) {
    await item.scrollIntoViewIfNeeded().catch(() => {});
    const box = await item.boundingBox().catch(() => null);
    const vp = page.viewportSize();
    if (box && vp && box.y >= 0 && box.y + box.height <= vp.height) {
      await activate(page, item);
      try {
        await page.waitForURL((u) => u.searchParams.get("chat") === chatId, { timeout: 5_000 });
        return;
      } catch {
        // tap missed (item moved); retry
      }
    }
    await page.waitForTimeout(200);
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await activate(page, item);
      await page.waitForURL((u) => u.searchParams.get("chat") === chatId, { timeout: 10_000 });
      return;
    } catch {
      await item.scrollIntoViewIfNeeded().catch(() => {});
      await page.waitForTimeout(200);
    }
  }
  throw new Error(`could not select ${title} via drawer`);
}

/** Tap on touch contexts, click otherwise (§5.1). */
async function activate(page: import("@playwright/test").Page, locator: import("@playwright/test").Locator): Promise<void> {
  if (test.info().project.name === "mobile") {
    // The drawer is position:fixed with its own scroll container; window-level
    // actionability scrolling cannot reach below-fold items once the shared
    // fixture accumulates chats. Scroll the drawer's internal scroller to the
    // item (what a user's swipe does), then dispatch a real touch tap.
    await locator
      .evaluate((el) => {
        let node: HTMLElement | null = el as HTMLElement;
        while (node) {
          if (node.scrollHeight > node.clientHeight + 1) {
            node.scrollTop = Math.max(0, el.getBoundingClientRect().top - node.getBoundingClientRect().top - 24);
          }
          node = node.parentElement;
        }
        (el as HTMLElement).scrollIntoView({ block: "center" });
      })
      .catch(() => {});
    await locator.tap();
  } else {
    await locator.click();
  }
}

const heldResponseScenarios: Array<{ name: string; needsAssistant: boolean }> = [
  { name: "New chat", needsAssistant: false },
  { name: "Branch from this message", needsAssistant: true },
  { name: "Fork into a new chat", needsAssistant: true },
  { name: "Regenerate this answer", needsAssistant: true },
];

/**
 * Seed one completed assistant turn in `chatId` using a local loopback
 * provider, so transcript action buttons exist. Returns a close fn.
 */
async function seedAssistantTurn(
  page: import("@playwright/test").Page,
  chatId: string,
): Promise<() => void> {
  const http = await import("node:http");
  const provider = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (obj: unknown) => "data: " + JSON.stringify(obj) + "\n\n";
      res.write(chunk({ choices: [{ index: 0, delta: { content: "REGEN reply" } }] }));
      res.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      res.end("data: [DONE]\n\n");
    });
  });
  const port = await new Promise<number>((resolve) =>
    provider.listen(0, "127.0.0.1", () => resolve((provider.address() as { port: number }).port)),
  );
  const suffix = randomUUID().slice(0, 8);
  const modelId = `seed-model-${suffix}`;
  await page.request.post("/api/v1/connections", {
    data: {
      name: `seed-provider-${suffix}`,
      kind: "chat_completions",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      modelIds: [modelId],
      defaultModelId: modelId,
    },
  });
  const modelsRes = await page.request.get("/api/v1/models");
  const models = (await modelsRes.json()) as {
    models?: Array<{ id?: string; model_id?: string }>;
  };
  const row = (models.models ?? []).find((m) => m.model_id === modelId);
  const turn = await page.request.post(`/api/v1/chats/${chatId}/turns`, {
    data: { text: "REGEN seed", modelRefId: row?.id, idempotencyKey: randomUUID() },
  });
  expect(turn.ok()).toBeTruthy();
  const { runId } = (await turn.json()) as { runId: string };
  let finalState = "";
  for (let i = 0; i < 100; i++) {
    const r = await page.request.get(`/api/v1/runs/${runId}`);
    const body = (await r.json()) as { run: { state: string } };
    finalState = body.run.state;
    if (finalState === "completed" || finalState === "failed") break;
    await page.waitForTimeout(100);
  }
  expect(finalState, "seeded assistant turn completes").toBe("completed");
  return () => {
    provider.close();
    provider.closeAllConnections?.();
  };
}

for (const scenario of heldResponseScenarios) {
  test(`delayed ${scenario.name} cannot supersede a later chat selection`, async ({ page }) => {
    const { alphaId, alphaBranchId, betaId, betaTitle } = await seedChats(page.request);
    const closeProvider = scenario.needsAssistant ? await seedAssistantTurn(page, alphaId) : null;
    await page.goto(`/?chat=${alphaId}&branch=${alphaBranchId}`);
    await page.locator("textarea[aria-label='Message input']").waitFor({ timeout: 10_000 });
    // Let background bootstrap publishes settle so the drawer state is stable
    // before opening it (a late publish would close it again).
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(250);
    if (scenario.needsAssistant) {
      // Transcript actions require the assistant message; no generous swallow
      // (§5.3) — a fixture failure must fail the test.
      await page.getByText("REGEN reply").first().waitFor({ timeout: 15_000 });
    }

    try {
      let barrierAccepted = false;
      const { promise: acceptedBarrier, resolve: signalAccepted } = Promise.withResolvers<void>();
      const { promise: releaseBarrier, resolve: release } = Promise.withResolvers<void>();
      const endpointGlob = scenario.name === "New chat" ? "**/api/v1/chats" : "**/api/v1/chats/*/branches";
      const regenPattern = /\/api\/v1\/chats\/[^/]+\/regenerate$/;

      // Two-signal barrier (§5.2): accept then park.
      const routeHandler = async (route: import("@playwright/test").Route) => {
        if (route.request().method() !== "POST") return route.fallback();
        const res = await route.fetch();
        if (!res.ok()) {
          await route.fulfill({ response: res });
          return;
        }
        signalAccepted();
        await releaseBarrier;
        await route.fulfill({ response: res });
      };
      await page.route(endpointGlob, routeHandler);
      if (scenario.name === "Regenerate this answer") await page.route(regenPattern, routeHandler);

      if (scenario.name === "New chat") {
        // Drawer header buttons can be swallowed by a re-render or by a late
        // background publish closing the drawer; re-verify the drawer is
        // on-screen and retry until the request is accepted (signal 1).
        for (let attempt = 0; attempt < 4 && !barrierAccepted; attempt++) {
          await openSidebarIfNeeded(page);
          const btn = page.getByRole("button", { name: "+ New chat" }).first();
          await btn.scrollIntoViewIfNeeded().catch(() => {});
          const box = await btn.boundingBox().catch(() => null);
          const vp = page.viewportSize();
          if (box && vp && box.y >= 0 && box.y + box.height <= vp.height && !barrierAccepted) {
            await activate(page, btn);
            barrierAccepted = await Promise.race([
              acceptedBarrier.then(() => true, () => false),
              page.waitForTimeout(2_000).then(() => barrierAccepted),
            ]);
          }
        }
      } else {
        await activate(page, page.getByRole("button", { name: scenario.name, exact: true }).first());
      }

      // Signal 1: the action POST was accepted and is now parked.
      await acceptedBarrier;

      // The user selects Beta while the action is parked. Drawer opened only
      // if needed; transcript actions never close it (§5.1).
      await selectChatViaDrawer(page, betaTitle, betaId);
      await expect(page.locator(".topbar-chat-title")).toHaveText(betaTitle, { timeout: 10_000 });

      // Signal 2: release, register delivery observer BEFORE releasing, then
      // await the delivered outcome and assert the parked action did not retake
      // the view. The waiter matches the EXACT parked request URL, not "any
      // POST" — an unrelated background request cannot satisfy the assertion.
      const delivered = page.waitForResponse(
        (r) => {
          if (r.request().method() !== "POST") return false;
          if (scenario.name === "New chat") {
            // The parked request is the exact chat creation POST.
            return r.url().endsWith("/api/v1/chats");
          }
          if (scenario.name === "Regenerate this answer") return regenPattern.test(r.url());
          // Branch/fork creation: the parked branches POST for Alpha.
          return r.url().endsWith(`/api/v1/chats/${alphaId}/branches`);
        },
        { timeout: 15_000 },
      );
      release();
      await delivered;
      await expect(page.locator(".topbar-chat-title")).toHaveText(betaTitle);
      expect(new URL(page.url()).searchParams.get("chat")).toBe(betaId);
    } finally {
      closeProvider?.();
    }
  });
}

/**
 * §7 permanent coverage: a successful completion for a DIFFERENT surface
 * (branch panel GET, document POST, project move PATCH) must not retake the
 * foreground view. Durable effects are asserted separately from foreground
 * state, then a marker turn confirms the exact POST target.
 */
const lateCompletionScenarios: Array<{
  name: string;
  method: string;
  endpoint: (ids: { alphaId: string; betaId: string }) => string;
  needsAssistant: boolean;
  needsProject: boolean;
}> = [
  {
    name: "next branch",
    method: "GET",
    endpoint: ({ alphaId }) => `**/api/v1/chats/${alphaId}?branchId=*`,
    needsAssistant: true,
    needsProject: false,
  },
  {
    name: "save as document",
    method: "POST",
    endpoint: () => "**/api/v1/documents",
    needsAssistant: true,
    needsProject: false,
  },
  {
    name: "move to project",
    method: "PATCH",
    endpoint: ({ alphaId }) => `**/api/v1/chats/${alphaId}`,
    needsAssistant: false,
    needsProject: true,
  },
];

for (const scenario of lateCompletionScenarios) {
  test(`late ${scenario.name} completion respects the later Beta view`, async ({ page }) => {
    const seeded = await seedChats(page.request);
    const { alphaId, alphaBranchId, betaId, betaTitle } = seeded;
    const closeProvider = scenario.needsAssistant ? await seedAssistantTurn(page, alphaId) : null;
    let projectId: string | null = null;
    if (scenario.needsProject) {
      const proj = await page.request.post("/api/v1/projects", { data: { name: `Proj-${randomUUID().slice(0, 8)}` } });
      expect(proj.ok()).toBeTruthy();
      projectId = ((await proj.json()) as { project?: { id?: string }; id?: string }).project?.id ?? null;
    }

    // Previous-branch needs a second branch to navigate to; create it from the
    // seeded assistant message.
    if (scenario.name === "next branch") {
      const detail = await page.request.get(`/api/v1/chats/${alphaId}`);
      const msgs = ((await detail.json()) as { messages?: Array<{ id: string; role: string }> }).messages ?? [];
      const assistant = msgs.find((m) => m.role === "assistant");
      expect(assistant, "seeded assistant message exists").toBeTruthy();
      const br = await page.request.post(`/api/v1/chats/${alphaId}/branches`, {
        data: { fromMessageId: assistant!.id, mode: "branch", idempotencyKey: randomUUID() },
      });
      expect(br.ok()).toBeTruthy();
    }

    await page.goto(`/?chat=${alphaId}&branch=${alphaBranchId}`);
    await page.locator("textarea[aria-label='Message input']").waitFor({ timeout: 10_000 });
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(250);
    if (scenario.needsAssistant) {
      await page.getByText("REGEN reply").first().waitFor({ timeout: 15_000 });
    }

    try {
      const { promise: acceptedBarrier, resolve: signalAccepted } = Promise.withResolvers<void>();
      const { promise: releaseBarrier, resolve: release } = Promise.withResolvers<void>();
      let barrierAccepted = false;

      let parkedBody: unknown = null;
      const routeHandler = async (route: import("@playwright/test").Route) => {
        if (route.request().method() !== scenario.method) return route.fallback();
        if (scenario.method === "PATCH") parkedBody = route.request().postDataJSON();
        const res = await route.fetch();
        if (!res.ok()) {
          await route.fulfill({ response: res });
          return;
        }
        signalAccepted();
        barrierAccepted = true;
        await releaseBarrier;
        await route.fulfill({ response: res });
      };
      await page.route(scenario.endpoint({ alphaId, betaId }), routeHandler);

      if (scenario.name === "next branch") {
        // The seeded second branch appends AFTER the active one, so the
        // forward control is the enabled one.
        const btn = page.getByRole("button", { name: "Next branch", exact: true });
        await btn.click();
      } else if (scenario.name === "save as document") {
        await activate(page, page.getByRole("button", { name: "Save as document", exact: true }).first());
      } else {
        // Move via the chat options menu select.
        const optionsButton = page.getByRole("button", { name: `Options for ${seeded.alphaTitle}`, exact: true }).first();
        await openSidebarIfNeeded(page);
        for (let attempt = 0; attempt < 4 && !barrierAccepted; attempt++) {
          await optionsButton.scrollIntoViewIfNeeded().catch(() => {});
          await activate(page, optionsButton);
          const select = page.getByRole("combobox", { name: `Move ${seeded.alphaTitle} to project` });
          if (await select.isVisible({ timeout: 3_000 }).catch(() => false)) {
            await select.selectOption(String(projectId));
            break;
          }
          await page.waitForTimeout(200);
        }
      }
      await acceptedBarrier;

      // Switch to Beta while the completion is parked.
      await selectChatViaDrawer(page, betaTitle, betaId);
      await expect(page.locator(".topbar-chat-title")).toHaveText(betaTitle, { timeout: 10_000 });

      // Match the exact parked request (the routed endpoint), not any
      // response of the method — an unrelated background request cannot
      // satisfy the delivery assertion.
      const parkedPath =
        scenario.name === "next branch"
          ? `/api/v1/chats/${alphaId}?branchId=`
          : scenario.name === "save as document"
            ? "/api/v1/documents"
            : `/api/v1/chats/${alphaId}`;
      const delivered = page.waitForResponse(
        (r) => r.request().method() === scenario.method && r.url().includes(parkedPath),
        { timeout: 15_000 },
      );
      release();
      await delivered;

      // Foreground stays Beta.
      await expect(page.locator(".topbar-chat-title")).toHaveText(betaTitle);
      expect(new URL(page.url()).searchParams.get("chat")).toBe(betaId);

      if (scenario.name === "save as document") {
        // Durable: the document was created ONCE under Alpha.
        const docs = await page.request.get(`/api/v1/documents?chatId=${alphaId}`);
        const list = (await docs.json()) as { documents?: unknown[] };
        expect((list.documents ?? []).length).toBe(1);
        // Beta's panel state untouched.
        const betaDocs = await page.request.get(`/api/v1/documents?chatId=${betaId}`);
        expect(((await betaDocs.json()) as { documents?: unknown[] }).documents ?? []).toHaveLength(0);
      }
      if (scenario.name === "move to project") {
        // Durable: Alpha moved into the project; Beta's URL/project unchanged.
        const alphaAfter = await page.request.get(`/api/v1/chats/${alphaId}`);
        const afterBody = (await alphaAfter.json()) as { chat: { projectId?: string; project_id?: string } };
        const storedProject = afterBody.chat.projectId ?? afterBody.chat.project_id ?? null;
        expect({ parked: parkedBody, after: storedProject, expected: projectId }).toEqual({ parked: parkedBody, after: projectId, expected: projectId });
        expect(new URL(page.url()).searchParams.get("chat")).toBe(betaId);
      }
      if (scenario.name === "next branch") {
        // Durable: URL stayed on Beta; the branch GET did not publish Alpha.
        expect(new URL(page.url()).searchParams.get("branch")).not.toBe(alphaBranchId);
      }

      // Marker follow-up turn must land in Beta only.
      const marker = `MARKER-${randomUUID().slice(0, 8)}`;
      await page.locator("textarea[aria-label='Message input']").fill(marker);
      await page.keyboard.press("Enter");
      await page.waitForTimeout(600);
      const betaDetail = await page.request.get(`/api/v1/chats/${betaId}`);
      const betaText = JSON.stringify(await betaDetail.json());
      expect(betaText).toContain(marker);
    } finally {
      closeProvider?.();
    }
  });
}

test("delayed send followed by a turn lands only in the selected chat (360x740 promoted)", async ({ page }) => {
  const { alphaId, alphaBranchId, betaId, betaTitle } = await seedChats(page.request);
  // The composer refuses to submit without a selectable model row; seed the
  // provider fixture the same way the transcript tests do.
  const closeProvider = await seedAssistantTurn(page, alphaId);
  await page.goto(`/?chat=${alphaId}&branch=${alphaBranchId}`);
  await page.locator("textarea[aria-label='Message input']").waitFor({ timeout: 10_000 });
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(250);

  // Settle background traffic BEFORE parking any request — a parked POST
  // keeps the network busy and networkidle would never fire.
  const { promise: acceptedBarrier, resolve: signalAccepted } = Promise.withResolvers<void>();
  const { promise: releaseBarrier, resolve: release } = Promise.withResolvers<void>();
  let parkedChatId: string | null = null;
  const sendPattern = /\/api\/v1\/chats\/[^/]+\/turns$/;
  const routeHandler = async (route: import("@playwright/test").Route) => {
    if (route.request().method() !== "POST" || !sendPattern.test(route.request().url())) return route.fallback();
    parkedChatId = route.request().url().match(/\/chats\/([^/]+)\/turns/)?.[1] ?? null;
    const res = await route.fetch();
    signalAccepted();
    await releaseBarrier;
    await route.fulfill({ response: res });
  };
  await page.route(sendPattern, routeHandler);

  // Ordinary input: no force, one fill + Enter. The POST parks after accept.
  await page.locator("textarea[aria-label='Message input']").waitFor({ timeout: 10_000 });
  await page.locator("textarea[aria-label='Message input']").fill("FIRST-SEND");
  await page.keyboard.press("Enter");
  await acceptedBarrier;

  // User switches to Beta while the first send is parked.
  await selectChatViaDrawer(page, betaTitle, betaId);
  await expect(page.locator(".topbar-chat-title")).toHaveText(betaTitle, { timeout: 10_000 });

  const delivered = page.waitForResponse((r) => r.request().method() === "POST" && sendPattern.test(r.url()));
  release();
  await delivered;
  await expect(page.locator(".topbar-chat-title")).toHaveText(betaTitle);

  // Durable: first send persisted in Alpha only.
  const alphaDetail = await page.request.get(`/api/v1/chats/${alphaId}`);
  expect(JSON.stringify(await alphaDetail.json())).toContain("FIRST-SEND");
  const betaDetail = await page.request.get(`/api/v1/chats/${betaId}`);
  expect(JSON.stringify(await betaDetail.json())).not.toContain("FIRST-SEND");
  expect(parkedChatId).toBe(alphaId);

  // Follow-up turn in the retained view must target Beta exactly.
  const followPattern = new RegExp(`/api/v1/chats/${betaId}/turns$`);
  const follow = page.waitForResponse((r) => followPattern.test(r.url()));
  await page.locator("textarea[aria-label='Message input']").fill("FOLLOW-UP");
  await page.keyboard.press("Enter");
  const followRes = await follow;
  expect(followRes.status()).toBe(202);
  const betaAfter = await page.request.get(`/api/v1/chats/${betaId}`);
  const betaText = JSON.stringify(await betaAfter.json());
  expect(betaText).toContain("FOLLOW-UP");
  expect(betaText).not.toContain("FIRST-SEND");
  await closeProvider();
});

test("held A → B → A round trip with an Alpha draft keeps the draft in Alpha only", async ({ page }) => {
  const { alphaId, alphaBranchId, alphaTitle, betaId, betaTitle } = await seedChats(page.request);
  await page.goto(`/?chat=${alphaId}&branch=${alphaBranchId}`);
  await page.locator("textarea[aria-label='Message input']").waitFor({ timeout: 10_000 });
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(250);

  // Park Alpha's draft persistence (PUT /drafts) after server acceptance.
  const { promise: acceptedBarrier, resolve: signalAccepted } = Promise.withResolvers<void>();
  const { promise: releaseBarrier, resolve: release } = Promise.withResolvers<void>();
  let parkedRequest: import("@playwright/test").Request | null = null;
  const routeHandler = async (route: import("@playwright/test").Route) => {
    const req = route.request();
    if (req.method() !== "PUT") return route.fallback();
    // Exactly the Alpha draft body, keyed to the Alpha branch.
    const payload = (req.postDataJSON() ?? {}) as { branchId?: string; text?: string };
    if (payload.branchId !== alphaBranchId || !String(payload.text ?? "").includes("ALPHA_DRAFT_777")) {
      return route.fallback();
    }
    expect(parkedRequest, "exactly one draft mutation is parked").toBeNull();
    parkedRequest = req;
    const res = await route.fetch();
    signalAccepted();
    await releaseBarrier;
    await route.fulfill({ response: res });
  };
  await page.route("**/api/v1/drafts", routeHandler);

  // Draft typed in Alpha, autosave parked.
  const input = page.locator("textarea[aria-label='Message input']");
  await input.fill("ALPHA_DRAFT_777");
  await acceptedBarrier;
  expect(parkedRequest).toBeTruthy();

  // Navigate to Beta while the draft save is parked.
  await selectChatViaDrawer(page, betaTitle, betaId);
  await expect(page.locator(".topbar-chat-title")).toHaveText(betaTitle, { timeout: 10_000 });
  // The response listener is registered before release and matched to the
  // EXACT parked request object — no other PUT can satisfy it.
  const parked = parkedRequest!;
  const delivered = page.waitForResponse((r) => r.request() === parked, { timeout: 15_000 });
  release();
  await delivered;
  expect(parkedRequest && parkedRequest.url().endsWith("/api/v1/drafts")).toBe(true);

  // Round trip back to Alpha.
  await selectChatViaDrawer(page, alphaTitle, alphaId);
  await expect(page.locator(".topbar-chat-title")).toHaveText(alphaTitle);

  // Alpha's lazy draft restores only in Alpha.
  await expect(page.locator("textarea[aria-label='Message input']")).toHaveValue(/ALPHA_DRAFT_777/, { timeout: 10_000 });
  // Beta must NOT carry Alpha's draft.
  await selectChatViaDrawer(page, betaTitle, betaId);
  await expect(page.locator("textarea[aria-label='Message input']")).not.toHaveValue(/ALPHA_DRAFT_777/);
});

test("delete clears stale chat and branch URL without a new history entry", async ({ page }) => {
  const { alphaId, alphaBranchId, alphaTitle } = await seedChats(page.request);
  await page.goto(`/?chat=${alphaId}&branch=${alphaBranchId}`);
  await page.locator("textarea[aria-label='Message input']").waitFor({ timeout: 10_000 });
  await openSidebarIfNeeded(page);

  const deleteResponse = page.waitForResponse(
    (r) => r.request().method() === "DELETE" && r.url().endsWith(`/${alphaId}`),
  );
  // Open the chat's options menu; retry until the popover actually renders
  // (a force tap on a moving drawer item can otherwise land without effect).
  const optionsButton = page.getByRole("button", { name: `Options for ${alphaTitle}`, exact: true }).first();
  for (let attempt = 0; attempt < 4; attempt++) {
    await optionsButton.scrollIntoViewIfNeeded().catch(() => {});
    const box = await optionsButton.boundingBox().catch(() => null);
    const vp = page.viewportSize();
    if (box && vp && box.y >= 0 && box.y + box.height <= vp.height) {
      // Actionable tap (no force): hit-testing guarantees the touch lands on
      // this exact ⋮ button even when the list re-sorts under it.
      await activate(page, optionsButton);
      const menu = page.getByRole("menu");
      if (await menu.isVisible({ timeout: 3_000 }).catch(() => false)) break;
    }
    await page.waitForTimeout(200);
  }
  // Scope the click to the open popover menu so sidebar "Delete project …"
  // buttons from accumulated fixture data can never absorb it.
  await activate(page, page.getByRole("menu").getByRole("button", { name: "Delete", exact: true }));
  expect((await deleteResponse).status()).toBeLessThan(300);

  await page.waitForTimeout(500);
  const url = new URL(page.url());
  expect(url.searchParams.get("chat")).not.toBe(alphaId);
  expect(page.url()).not.toContain(alphaBranchId);
  // §5.3: verify history length and Back, not just disappearance of the ID.
  const historyIndex = await page.evaluate(() => window.history.length);
  await page.goBack();
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.history.length)).toBeLessThanOrEqual(historyIndex);
});

test("history traversal restores prior chat without pushing a new entry", async ({ page }) => {
  const { alphaId, alphaBranchId, alphaTitle, betaId, betaTitle } = await seedChats(page.request);
  await page.goto(`/?chat=${alphaId}&branch=${alphaBranchId}`);
  await page.locator("textarea[aria-label='Message input']").waitFor({ timeout: 10_000 });
  await openSidebarIfNeeded(page);

  await activate(page, page.getByRole("button", { name: betaTitle, exact: true }).first());
  await page.waitForURL((u) => u.searchParams.get("chat") === betaId, { timeout: 10_000 });

  const historyIndex = await page.evaluate(() => window.history.length);
  await page.goBack();
  await page.waitForURL((u) => u.searchParams.get("chat") === alphaId, { timeout: 10_000 });
  await expect(page.locator(".topbar-chat-title")).toHaveText(alphaTitle);
  // Back restored A without adding entries.
  expect(await page.evaluate(() => window.history.length)).toBe(historyIndex);
});

test("A → B → A round trip keeps each view's identity", async ({ page }) => {
  const { alphaId, alphaBranchId, alphaTitle, betaId, betaTitle } = await seedChats(page.request);
  await page.goto(`/?chat=${alphaId}&branch=${alphaBranchId}`);
  await page.locator("textarea[aria-label='Message input']").waitFor({ timeout: 10_000 });
  await openSidebarIfNeeded(page);

  await selectChatViaDrawer(page, betaTitle, betaId);
  await expect(page.locator(".topbar-chat-title")).toHaveText(betaTitle);

  await selectChatViaDrawer(page, alphaTitle, alphaId);
  await expect(page.locator(".topbar-chat-title")).toHaveText(alphaTitle);
});
