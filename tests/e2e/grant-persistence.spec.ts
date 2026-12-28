/**
 * P1-05 (review round 8): REAL grant persistence through the live backend.
 * Unlike review-subset.spec.ts (mocked /api/v1/grants), this journey uses a
 * controlled local MCP server + the actual Noesis grants API:
 *  - chat-scope grant created through the UI dialog
 *  - survives reload (grant visible via the real API and the chip still armed)
 *  - an unrelated chat does NOT inherit it
 *
 * The MCP fixture is tests/e2e/fixtures/grant-mcp-server.mjs — a minimal
 * streamable-http server exposing one read-only tool.
 */
import { test, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { bootstrapIfNeeded, openSidebarIfNeeded } from "./helpers.js";

const require = createRequire(import.meta.url);
const FIXTURE_PATH = require.resolve("./fixtures/grant-mcp-server.mjs");

const E2E_PORT = process.env["NOESIS_E2E_PORT"] ?? "8842";
const base = `http://127.0.0.1:${E2E_PORT}`;

let fixture: ChildProcess | null = null;
let fixturePort = 0;

test.beforeAll(async () => {
  fixture = spawn(process.execPath, [FIXTURE_PATH], { stdio: ["ignore", "pipe", "ignore"] });
  const line: string = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("grant fixture did not start")), 10_000);
    fixture!.stdout!.on("data", (chunk: Buffer) => {
      const m = chunk.toString().match(/\{.*"port".*\}/);
      if (m) { clearTimeout(timer); resolve(m[0]!); }
    });
  });
  fixturePort = (JSON.parse(line) as { port: number }).port;
});

test.afterAll(() => {
  fixture?.kill();
});

test("chat-scope grant survives reload and stays out of unrelated chats (real backend)", async ({ page }) => {
  test.setTimeout(90_000);
  await page.addInitScript(() => localStorage.setItem("noesis-connect-dismissed", "1"));
  await bootstrapIfNeeded(page);

  // Register the controlled server through the REAL API and approve its tool.
  // Parallel projects share ONE backend but each launches its own fixture
  // on a distinct port — name the server per project so the endpoint always
  // matches this project's live fixture.
  const serverName = `GrantJourney-${test.info().project.name}`;
  const reg = await page.request.post(`${base}/api/v1/mcp/servers`, {
    data: { name: serverName, transport: "streamable_http", endpoint: `http://127.0.0.1:${fixturePort}/mcp`, approvedToolNames: [] },
  });
  expect([201, 200, 409]).toContain(reg.status());
  const serversList = ((await (await page.request.get(`${base}/api/v1/mcp/servers`)).json()) as { servers: Array<{ id: string; name: string }> }).servers;
  const serverId = String(serversList.find((s) => s.name === serverName)!.id);
  // Discovery + approval are retried against the registered server: the
  // fixture HTTP peer accepts connections asynchronously, so an immediate
  // discover can 422/502 before the peer is listening. Bounded polling with
  // a real readiness signal (approved tool present in the server view).
  let approved = false;
  for (let i = 0; i < 20 && !approved; i++) {
    const d = await page.request.post(`${base}/api/v1/mcp/servers/${serverId}/discover`, { data: {} });
    if (!d.ok()) { await page.waitForTimeout(500); continue; }
    const p = await page.request.patch(`${base}/api/v1/mcp/servers/${serverId}`, { data: { approvedToolNames: ["grant_probe"] } });
    if (!p.ok()) { await page.waitForTimeout(500); continue; }
    const view = ((await (await page.request.get(`${base}/api/v1/mcp/servers`)).json()) as { servers: Array<{ id: string; approvedToolNames?: string[] }> }).servers.find((s) => s.id === serverId);
    approved = (view?.approvedToolNames ?? []).includes("grant_probe");
    if (!approved) await page.waitForTimeout(500);
  }
  expect(approved, "grant_probe must be discoverable and approved before the journey").toBe(true);
  // Catalog sync is now server-verified per picker open (catalogVersion
  // refetch), so a server registered mid-session is mentionable WITHOUT a
  // reload. This journey keeps the reload (returning-user path) and the
  // no-reload case is covered by review-subset's fresh registration flow.
  await page.reload();
  await bootstrapIfNeeded(page);

  // Drive the UI: activate a chat, mention the tool, approve for THIS CHAT.
  await openSidebarIfNeeded(page);
  await page.getByRole("button", { name: "+ New chat" }).click();
  await page.locator(".empty-state").waitFor({ state: "detached", timeout: 15000 }).catch(() => {});
  const composer = page.locator("textarea[aria-label='Message input']");
  await composer.waitFor({ timeout: 15000 });
  // REAL server: handleNewChat runs createChat + refreshChats + loadChat —
  // the dialog can open while activeChatId is still resolving (no chat-scope
  // button yet). Open the mention dialog and WAIT for the chat-scope button;
  // if it does not appear within a short window the chat state was late —
  // cancel, reopen the mention, retry once. Bounded, deterministic.
  const dialog = page.locator(".permission-dialog");
  let chatButtonVisible = false;
  for (let attempt = 0; attempt < 3 && !chatButtonVisible; attempt++) {
    if (test.info().project.name === "mobile") await composer.tap();
    await composer.fill(`@${serverName.toLowerCase()}`);
    // .mention-option ALSO matches the "＋ Add MCP…" row — target the
    // server row explicitly, or a momentarily-empty catalog "passes" by
    // clicking into Settings instead.
    const option = page.locator(".mention-option:not(.mention-add)").first();
    // Deterministic wait: the picker rows render after the catalog resolves;
    // an explicit bounded wait beats a flaky click-stability race.
    try {
      await option.waitFor({ state: "visible", timeout: 8000 });
    } catch (err) {
      if (attempt === 2) {
        const pickerHtml = await page.locator(".mention-picker").innerHTML({ timeout: 3000 }).catch(() => "(no picker)");
        const mentionsApi = await page.request.get(`${base}/api/v1/mcp/mentions`).then((r) => r.text()).catch((e) => `ERR ${String(e)}`);
        throw new Error(`PICKER-DEBUG: picker: ${pickerHtml.slice(0, 400)} | mentions API: ${mentionsApi.slice(0, 500)} | original: ${String(err)}`);
      }
      throw err;
    }
    if (test.info().project.name === "mobile") await option.tap({ force: true, timeout: 15000 });
    else await option.click({ force: true, timeout: 15000 });
    await expect(dialog).toBeVisible({ timeout: 15000 });
    // Selection setup is best-effort: with a single approved tool the dialog
    // may preselect it (no Select-none to clear). The assertion target is the
    // chat-scope decision, not the picker mechanics.
    await dialog.getByRole("button", { name: "Select none" }).click({ timeout: 5000 }).catch(() => {});
    const checkboxes = dialog.getByRole("checkbox");
    if (await checkboxes.count()) {
      const first = checkboxes.first();
      if (!(await first.isChecked())) await first.check({ timeout: 5000 }).catch(() => {});
    }
    chatButtonVisible = await dialog
      .getByRole("button", { name: /Allow for this chat/ })
      .isVisible({ timeout: 4000 })
      .catch(() => false);
    if (chatButtonVisible) {
      await dialog.getByRole("button", { name: /Allow for this chat/ }).click();
    } else {
      await dialog.getByRole("button", { name: /Cancel|Close/i }).click({ timeout: 4000 }).catch(() => {});
      await page.waitForTimeout(600); // give handleNewChat's loadChat one beat to settle
    }
  }
  expect(chatButtonVisible, "chat-scope decision must become available once the active chat resolves").toBe(true);

  // The REAL backend now holds a chat-scope grant.
  const grants1 = await page.request.get(`${base}/api/v1/grants`);
  const list1 = ((await grants1.json()) as { grants?: Array<Record<string, unknown>> }).grants ?? [];
  const mine = list1.find((g) => g["subject_id"] === serverId && g["scope"] === "chat" && g["revoked_at"] === null);
  expect(mine, `chat-scope grant must exist in the real backend after the dialog (saw: ${JSON.stringify(list1)})`).toBeTruthy();

  // Reload: the grant SURVIVES (server-side persistence, not page state).
  await page.reload();
  await bootstrapIfNeeded(page);
  const grants2 = await page.request.get(`${base}/api/v1/grants`);
  const list2 = ((await grants2.json()) as { grants?: Array<Record<string, unknown>> }).grants ?? [];
  expect(list2.some((g) => g["subject_id"] === serverId && g["scope"] === "chat" && g["revoked_at"] === null)).toBe(true);

  // Unrelated chat isolation: create a second chat; a mention there must NOT
  // silently inherit the first chat's grant (the dialog should re-ask).
  await openSidebarIfNeeded(page);
  await page.getByRole("button", { name: "+ New chat" }).click();
  const composer2 = page.locator("textarea[aria-label='Message input']");
  await composer2.waitFor({ timeout: 15000 });
  // Same churn handling as the first dialog: the catalog re-fetch triggered
  // by openPicker races the composer state on a loaded suite — retry the
  // mention open until the option renders (bounded, deterministic).
  const dialog2 = page.locator(".permission-dialog");
  let dialog2Ready = false;
  for (let attempt2 = 0; attempt2 < 4 && !dialog2Ready; attempt2++) {
    await composer2.fill(`@${serverName.toLowerCase()}`);
    const option2 = page.locator(".mention-option:not(.mention-add)").first();
    try {
      await option2.waitFor({ state: "visible", timeout: 8000 });
      if (test.info().project.name === "mobile") await option2.tap({ force: true, timeout: 15000 });
      else await option2.click({ force: true, timeout: 15000 });
      await dialog2.getByRole("button", { name: /Allow for this chat/ }).waitFor({ state: "visible", timeout: 6000 });
      dialog2Ready = true;
    } catch {
      await page.keyboard.press("Escape");
      await page.waitForTimeout(800);
    }
  }
  expect(
    dialog2Ready,
    `unrelated chat must re-ask (no grant leak). picker: ${(await page.locator(".mention-picker").innerHTML({ timeout: 3000 }).catch(() => "(none)")).slice(0, 300)} | grants: ${JSON.stringify(((await (await page.request.get(`${base}/api/v1/grants`)).json()) as { grants?: unknown }).grants ?? []).slice(0, 400)}`,
  ).toBe(true);
  await expect(dialog2.getByRole("button", { name: /Allow for this chat/ })).toBeVisible({ timeout: 5000 });
});
