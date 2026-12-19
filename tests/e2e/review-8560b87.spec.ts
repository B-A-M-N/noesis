import { test, expect } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

let cachedSecret: string | null = null;
function issuedSetupSecret(): string {
  if (cachedSecret) return cachedSecret;
  const info = test.info();
  const dir = (info.project.use as { e2eDataDir?: string }).e2eDataDir;
  if (!dir) throw new Error("use.e2eDataDir is not configured");
  cachedSecret = readFileSync(join(dir, "setup-secret"), "utf8").trim();
  return cachedSecret;
}

async function ensureAuthed(page: import("@playwright/test").Page): Promise<void> {
  await page.goto("/");
  await page
    .locator("#setup-secret, h1:has-text('Sign in'), h1:has-text('Connect a model'), textarea[aria-label='Message input']")
    .first()
    .waitFor({ state: "visible", timeout: 10_000 })
    .catch(() => {});
  if (await page.locator("#setup-secret").isVisible().catch(() => false)) {
    await page.fill("#setup-secret", issuedSetupSecret());
    await page.fill("#password", "e2e-password-123");
    await page.fill("#confirm", "e2e-password-123");
    await page.click("button[type=submit]");
    await page.waitForLoadState("networkidle");
  } else if (await page.locator("h1:has-text('Sign in')").isVisible().catch(() => false)) {
    await page.fill("#password", "e2e-password-123");
    await page.click("button[type=submit]");
    await page.waitForLoadState("networkidle");
  }
  if (await page.locator("h1:has-text('Connect a model')").isVisible().catch(() => false)) {
    await page.getByRole("button", { name: "Skip for now" }).click();
    await page.waitForLoadState("networkidle");
  }
}

async function openSidebarIfMobile(page: import("@playwright/test").Page): Promise<void> {
  const vp = page.viewportSize();
  if (vp && vp.width <= 768) {
    if ((await page.locator("aside.sidebar.open").count()) === 0) {
      await page.getByRole("button", { name: "Toggle sidebar", exact: true }).click();
      await page.locator("aside.sidebar.open").waitFor({ state: "visible" });
    }
  }
}

test.describe("8560b87 review E2E regressions", () => {
  let provider: Server;
  let providerPort = 0;
  const wires: Array<Record<string, unknown>> = [];

  test.beforeAll(async () => {
    provider = createServer(async (q, s) => {
      let body = "";
      for await (const c of q) body += c;
      wires.push(JSON.parse(body) as Record<string, unknown>);
      s.writeHead(200, { "content-type": "text/event-stream" });
      const content = body.includes("TWENTY_LINE_CODE")
        ? "```ts\n" + Array.from({ length: 20 }, (_, i) => `let x${i} = ${i}`).join("\n") + "\n```"
        : "OBSERVED_8560";
      s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
      s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      s.end("data: [DONE]\n\n");
    });
    await new Promise<void>((r) => provider.listen(0, "127.0.0.1", () => r()));
    const addr = provider.address();
    providerPort = typeof addr === "object" && addr ? addr.port : 0;
  });

  test.afterAll(async () => {
    provider.close();
    provider.closeAllConnections();
  });

  async function apiJson(page: import("@playwright/test").Page, path: string, payload?: unknown) {
    const res =
      payload !== undefined
        ? await page.request.post(`/api/v1/${path}`, { data: payload })
        : await page.request.get(`/api/v1/${path}`);
    expect(res.status(), `${path} status`).toBeLessThan(400);
    return res.json();
  }

  async function waitRun(page: import("@playwright/test").Page, runId: string) {
    for (let i = 0; i < 120; i++) {
      const { run } = await apiJson(page, `runs/${runId}`);
      if (["completed", "partial", "failed", "cancelled"].includes(run.state)) return run;
      await page.waitForTimeout(30);
    }
    throw new Error(`Run ${runId} timed out`);
  }

  test("navigation race, quick-switch draft flush, typing during 202, preset persistence & project scope", async ({ page }) => {
    await ensureAuthed(page);
    const { connection } = await apiJson(page, "connections", {
      name: `nav-${randomUUID().slice(0, 6)}`,
      kind: "chat_completions",
      baseUrl: `http://127.0.0.1:${providerPort}`,
      modelIds: ["model-A"],
      defaultModelId: "model-A",
    });

    const alphaTitle = `Alpha_${randomUUID().slice(0, 6)}`;
    const betaTitle = `Beta_${randomUUID().slice(0, 6)}`;
    const projName = `Proj_${randomUUID().slice(0, 6)}`;
    const presetName = `Preset_${randomUUID().slice(0, 6)}`;

    const { chat: chatA } = await apiJson(page, "chats", { title: alphaTitle });
    const { chat: chatB } = await apiJson(page, "chats", { title: betaTitle });
    await apiJson(page, "projects", { name: projName });
    await apiJson(page, "prompt-presets", { name: presetName, content: "PRESET_BODY_8560" });
    const branchA = (await apiJson(page, `chats/${chatA.id}`)).activeBranchId as string;

    const input = page.getByLabel("Message input", { exact: true });
    await page.goto(`/?chat=${chatA.id}&branch=${branchA}`);
    await input.waitFor({ state: "visible" });

    // 1. Preset-only insertion persists across reload.
    await page.getByRole("button", { name: "Prompt presets", exact: true }).click();
    await page.getByRole("button", { name: presetName, exact: true }).click();
    await expect(input).toHaveValue(/PRESET_BODY_8560/);
    await page.waitForTimeout(700);
    await page.goto(`/?chat=${chatA.id}&branch=${branchA}`);
    await input.waitFor({ state: "visible" });
    await expect(input).toHaveValue(/PRESET_BODY_8560/);

    // 2. Quick switch before 500ms debounce flushes Alpha's draft.
    await input.fill("FLUSHED_ALPHA_DRAFT");
    await openSidebarIfMobile(page);
    await page.getByRole("button", { name: new RegExp(betaTitle) }).first().click();
    await page.waitForURL((u) => u.searchParams.get("chat") === chatB.id);
    await page.waitForTimeout(400);
    const draftsRes = await apiJson(page, "drafts");
    const savedA = draftsRes.drafts.find((d: { branch_id: string; text: string }) => d.branch_id === branchA);
    expect(savedA?.text).toBe("FLUSHED_ALPHA_DRAFT");

    // 3. Entering an empty project clears the previous branch's draft synchronously.
    await page.goto(`/?chat=${chatA.id}&branch=${branchA}`);
    await input.waitFor({ state: "visible" });
    await expect(input).toHaveValue("FLUSHED_ALPHA_DRAFT");
    await openSidebarIfMobile(page);
    await page.locator(".project-item .title", { hasText: projName }).first().click();
    await page.waitForURL((u) => u.searchParams.get("project") != null && !u.searchParams.get("chat"));
    await expect(input).toHaveValue("");

    // 4. Typing newer text while an earlier send's 202 is withheld preserves and persists the newer draft.
    const { chat: chatC } = await apiJson(page, "chats", { title: `TypeAhead_${randomUUID().slice(0, 6)}` });
    const branchC = (await apiJson(page, `chats/${chatC.id}`)).activeBranchId as string;
    await page.goto(`/?chat=${chatC.id}&branch=${branchC}`);
    await input.waitFor({ state: "visible" });
    const modelsRes = await apiJson(page, "models");
    const modelRow = modelsRes.models.find((m: { connection_id: string; model_id: string }) => m.connection_id === connection.id && m.model_id === "model-A");
    await page.getByLabel("Model", { exact: true }).selectOption(modelRow.id);

    let release!: () => void;
    let seen!: (status: number) => void;
    const held = new Promise<void>((r) => (release = r));
    const processed = new Promise<number>((r) => (seen = r));
    await page.route(`**/chats/${chatC.id}/turns`, async (route) => {
      const res = await route.fetch();
      seen(res.status());
      await held;
      await route.fulfill({ response: res });
    });
    await input.fill("FIRST_SENT");
    const turnResp = page.waitForResponse((r) => r.url().endsWith("/turns") && r.request().method() === "POST");
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    expect(await processed).toBe(202);
    try {
      await input.fill("SECOND_UNSENT_DRAFT");
    } finally {
      release();
    }
    await turnResp;
    await page.getByText("OBSERVED_8560", { exact: true }).first().waitFor({ state: "visible" });
    await page.waitForTimeout(700);
    await expect(input).toHaveValue("SECOND_UNSENT_DRAFT");
    const cDraft = (await apiJson(page, "drafts")).drafts.find((d: { branch_id: string }) => d.branch_id === branchC);
    expect(cDraft?.text).toBe("SECOND_UNSENT_DRAFT");
  });

  test("branch model continuity, Settings tab isolation & subagent default, Document conflict guard, and mobile surface", async ({ page }) => {
    await ensureAuthed(page);
    const { connection: conn } = await apiJson(page, "connections", {
      name: `surface-${randomUUID().slice(0, 6)}`,
      kind: "chat_completions",
      baseUrl: `http://127.0.0.1:${providerPort}`,
      modelIds: ["model-A", "local:8b"],
      defaultModelId: "model-A",
    });

    // 1. Branch model continuity on fresh load.
    const { chat } = await apiJson(page, "chats", { title: `ModelPath_${randomUUID().slice(0, 6)}` });
    const seed = await apiJson(page, `chats/${chat.id}/turns`, {
      text: "TWENTY_LINE_CODE",
      connectionId: conn.id,
      modelId: "local:8b",
      idempotencyKey: randomUUID(),
    });
    await waitRun(page, seed.runId);
    await page.goto(`/?chat=${chat.id}&branch=${seed.branchId}`);
    await page.locator(".code-line-numbers").first().waitFor({ state: "visible" });
    const picker = page.getByLabel("Model", { exact: true });
    await expect(picker.locator("option:checked")).toContainText("local:8b");

    // 2. Code gutter alignment & popover reachability (desktop + 360px phone).
    const hit = async (loc: import("@playwright/test").Locator) =>
      loc.first().evaluate((el) => {
        const r = el.getBoundingClientRect();
        const x = r.x + r.width / 2;
        const y = r.y + r.height / 2;
        return el.contains(document.elementFromPoint(x, y));
      });
    const metrics = await page.evaluate(() =>
      [".code-line-numbers", ".code-block pre"].map((s) => {
        const el = document.querySelector(s)!;
        const c = getComputedStyle(el);
        return [parseFloat(c.lineHeight), parseFloat(c.paddingTop), (el as HTMLElement).innerText.trim().split("\n").length];
      }),
    );
    expect(metrics[0]).toEqual(metrics[1]);
    await page.locator(".reasoning-trigger").click();
    expect(await hit(page.getByLabel("Reasoning effort", { exact: true }))).toBe(true);
    await page.locator(".reasoning-trigger").click();
    await page.locator(".scope-trigger").click();
    expect(await hit(page.getByRole("dialog", { name: "Work scope" }).getByRole("button"))).toBe(true);
    await page.locator(".scope-trigger").click();

    // 3. Document 409 Reload latest protects unsaved draft behind confirmation dialog.
    const docResp = page.waitForResponse((r) => r.url().endsWith("/documents") && r.request().method() === "POST");
    await page.getByRole("button", { name: "Save as document", exact: true }).first().click();
    const doc = (await (await docResp).json()).document;
    const sec = page.getByLabel("Section 1 text", { exact: true });
    await sec.waitFor({ state: "visible" });
    await sec.fill("UNSAVED_CONFLICT_WORK");
    await apiJson(page, `documents/${doc.id}/revisions`, {
      baseRevision: 1,
      author: "user",
      changeSummary: "Concurrent",
      sections: [{ title: "One", text: "REMOTE_REV_2" }],
    });
    await page.getByRole("button", { name: "Save revision", exact: true }).click();
    await page.getByRole("button", { name: /^Reload latest\b/ }).waitFor({ state: "visible" });
    let dialogSeen = false;
    page.once("dialog", async (d) => {
      dialogSeen = true;
      await d.dismiss();
    });
    await page.getByRole("button", { name: /^Reload latest\b/ }).click();
    expect(dialogSeen).toBe(true);
    await expect(sec).toHaveValue("UNSAVED_CONFLICT_WORK");
    await page.getByRole("button", { name: "Close document panel", exact: true }).click();

    // 4. Settings tab isolation & owner subagent default.
    await openSidebarIfMobile(page);
    await page.getByRole("button", { name: "Settings", exact: true }).first().click();
    await page.getByRole("button", { name: "Subagents", exact: true }).click();
    await page.getByLabel("Enable subagents by default for new turns").check();
    await page.getByRole("button", { name: "Save subagent preferences", exact: true }).click();
    await page.getByText("Subagent preferences saved.", { exact: true }).waitFor({ state: "visible" });
    await page.locator("#sub-max").selectOption("1");
    await page.getByRole("button", { name: "Memory & Presets", exact: true }).click();
    const pName = `IsoPreset_${randomUUID().slice(0, 6)}`;
    await page.getByLabel("Preset name").fill(pName);
    await page.getByLabel("Preset content").fill("ISO_CONTENT");
    await page.getByRole("button", { name: "Save preset", exact: true }).click();
    await page.getByRole("button", { name: `Delete preset ${pName}`, exact: true }).waitFor({ state: "visible" });
    await page.getByRole("button", { name: "Subagents", exact: true }).click();
    await expect(page.locator("#sub-max")).toHaveValue("1");
    await page.getByRole("button", { name: "Close settings", exact: true }).click();

    await page.reload();
    await page.getByLabel("Message input", { exact: true }).waitFor({ state: "visible" });
    const subBtn = page.getByRole("button", { name: /^Subagents:/i }).first();
    await expect(subBtn).toHaveAttribute("aria-pressed", "true");

    // Reset subagents default back to false so other tests in the shared E2E server aren't affected.
    await apiJson(page, "settings", undefined);
    await page.request.put("/api/v1/settings", { data: { subagents: { enabledByDefault: false, maxChildren: 2 } } });
  });
});
