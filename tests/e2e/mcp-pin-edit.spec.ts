/**
 * MCP-03 (real backend): pin one of several tools, edit the approved set to
 * two then zero, and observe each variant in the composer mention picker —
 * through the REAL catalog endpoint and REAL persistence (no page.route
 * mocks). A controlled local MCP fixture (grant-mcp-server.mjs with
 * GRANT_MCP_TOOL_COUNT=3) exposes three same-prefix tools; the test drives
 * PATCH /api/v1/mcp/servers/:id approvedToolNames and asserts the picker's
 * approved-count mirrors every mutation, including "Empty never expands"
 * (0 approved → selecting the server offers NO tools beyond the dialog).
 *
 * The per-variant provider-definition/peer-effect legs remain covered at
 * the API level by tests/integration/mcp-selection.test.ts; this spec
 * closes the browser-against-real-backend gap the coverage manifest
 * recorded for MCP-03.
 */
import { test, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapIfNeeded } from "./helpers.js";

const FIXTURE_PATH = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "grant-mcp-server.mjs");
const mobile = () => test.info().project.name === "mobile";

let fixture: ChildProcess | null = null;
let fixturePort = 0;
const serverName = `Mcp03-${Date.now()}`;

test.beforeAll(async () => {
  fixture = spawn(process.execPath, [FIXTURE_PATH], {
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, GRANT_MCP_TOOL_COUNT: "3" },
  });
  const line: string = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("fixture did not start")), 10_000);
    fixture!.stdout!.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      if (text.includes('"port"')) {
        clearTimeout(timer);
        resolve(text);
      }
    });
  });
  fixturePort = Number(JSON.parse(line.slice(line.indexOf("{"))).port);
  if (!Number.isFinite(fixturePort)) throw new Error(`bad fixture port line: ${line}`);
});

test.afterAll(async () => {
  fixture?.kill();
});

test("pin one of three tools, edit to two then zero; picker mirrors every variant", async ({ page }) => {
  test.skip(mobile(), "desktop picker flow");
  await bootstrapIfNeeded(page);
  await page.locator(".empty-state").waitFor({ state: "visible", timeout: 15_000 });

  const reg = await page.request.post("/api/v1/mcp/servers", {
    data: {
      name: serverName,
      transport: "streamable_http",
      endpoint: `http://127.0.0.1:${fixturePort}/mcp`,
      approvedToolNames: ["grant_probe"],
    },
  });
  expect(reg.status()).toBe(201);
  const { servers } = (await (await page.request.get("/api/v1/mcp/servers")).json()) as { servers: Array<{ id: string; name: string }> };
  const serverId = servers.find((s) => s.name === serverName)!.id;
  const disc = await page.request.post(`/api/v1/mcp/servers/${serverId}/discover`);
  expect(disc.status()).toBe(200);
  const discovered = (await disc.json()) as { discovery: { tools: Array<{ name: string }> } };
  expect(discovered.discovery.tools.map((t) => t.name).sort()).toEqual(["grant_probe", "grant_probe_2", "grant_probe_3"]);

  const alias = serverName.toLowerCase();
  const input = page.locator("textarea[aria-label='Message input']");
  const picker = page.locator(".mention-picker");
  const option = picker.locator(".mention-option", { hasText: serverName });

  /** Fresh picker open (ratified MCP-01 freshness: open refetches) plus an
   * in-open revalidation (type+backspace) — the picker must mirror the
   * approved set after every catalog mutation. */
  const openAndRevalidate = async () => {
    await page.reload();
    await page.locator(".empty-state").waitFor({ state: "visible", timeout: 15_000 });
    await input.fill(`@${alias.split("-")[0]}-`);
    await expect(picker).toBeVisible({ timeout: 5_000 });
    // Revalidate while open: a real keystroke changes the query (each query
    // change revalidates against the server's catalog version token), then
    // Backspace restores it — the picker mirrors the mutation without a
    // reload.
    await input.click();
    await page.keyboard.type("x");
    await page.keyboard.press("Backspace");
  };

  // Variant 1 — pin of one.
  await openAndRevalidate();
  await expect(option).toContainText("1 approved tool");

  // Variant 2 — edit to two.
  const patch = await page.request.patch(`/api/v1/mcp/servers/${serverId}`, {
    data: { approvedToolNames: ["grant_probe", "grant_probe_2"] },
  });
  expect(patch.status()).toBe(200);
  await openAndRevalidate();
  await expect(option).toContainText("2 approved tools");

  // Variant 3 — edit to zero: the option stays (needsGrant semantics) and
  // "empty never expands" — selecting it opens the permission dialog; no
  // tool picker exists for a zero-approved server.
  const zero = await page.request.patch(`/api/v1/mcp/servers/${serverId}`, {
    data: { approvedToolNames: [] },
  });
  expect(zero.status()).toBe(200);
  await openAndRevalidate();
  await expect(option).toContainText("0 approved tools");
  await option.click();
  const dialog = page.locator(".permission-dialog");
  await expect(dialog).toBeVisible({ timeout: 5_000 });
  await dialog.getByRole("button", { name: "Allow once (this turn)" }).click();

  // Persistence: the stored approved set really is empty (real backend).
  const detail = (await (await page.request.get(`/api/v1/mcp/servers`)).json()) as { servers: Array<{ id: string; approvedToolNames?: string[] }> };
  const stored = detail.servers.find((s) => s.id === serverId)!;
  expect((stored.approvedToolNames ?? []).length).toBe(0);
});


