import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The playwright config creates ONE private fixture directory per run and
// passes its path to workers via the project's use.e2eDataDir. Tests read
// the issued secret from THAT directory — never scan shared /tmp state,
// whose random directory names have no relationship to the current run.
// Shared across tests because bootstrap happens once per server run.
let cachedSecret: string | null = null;
export function issuedSetupSecret(): string {
  if (cachedSecret) return cachedSecret;
  const info = test.info();
  const dir = (info.project.use as { e2eDataDir?: string }).e2eDataDir;
  if (!dir) throw new Error("use.e2eDataDir is not configured; cannot locate the issued setup secret");
  cachedSecret = readFileSync(join(dir, "setup-secret"), "utf8").trim();
  return cachedSecret;
}

/**
 * The ONE authoritative readiness signal: a successful authenticated API
 * request from the browser's own cookie context. Heading/networkidle
 * heuristics proved racy (reviewer §7.1): the page can render the main
 * screen before the server accepts the session, so protected requests
 * intermittently 401. This probe fails loudly instead of swallowing.
 */
export async function expectAuthenticatedSession(page: Page): Promise<void> {
  const res = await page.request.get("/api/v1/session");
  if (res.status() !== 200) {
    throw new Error(
      `session readiness failed: GET /api/v1/session returned ${res.status()} — ` +
        `the browser context holds no server-recognized session (reviewer §7.1)`,
    );
  }
  const body = (await res.json()) as { state?: string };
  if (body.state !== "authenticated") {
    throw new Error(`session readiness failed: /api/v1/session state=${body.state ?? "unknown"}, expected "authenticated"`);
  }
}

export async function bootstrapIfNeeded(page: Page): Promise<void> {
  await page.goto("/");
  // Wait for the app to render one of its pre-auth or main screens.
  // An already-signed-in context with ZERO connections shows "Connect a
  // model" instead of the composer: without this branch the helper timed out
  // waiting for #setup-secret / 'Sign in' / 'What are you working on?'.
  const first = page
    .locator("#setup-secret, h1:has-text('Sign in'), h1:has-text('What are you working on?'), h1:has-text('Connect a model')")
    .first();
  await first.waitFor({ state: "visible", timeout: 10_000 });
  const setupVisible = await page.locator("#setup-secret").isVisible();
  if (setupVisible) {
    // Fresh install: create the owner.
    await page.fill("#setup-secret", issuedSetupSecret());
    await page.fill("#password", "e2e-password-123");
    await page.fill("#confirm", "e2e-password-123");
    await page.click("button[type=submit]");
    // Skip-screen handling first (visual), then the authoritative probe.
    await page
      .locator("h1:has-text('Connect a model'), h1:has-text('What are you working on?')")
      .first()
      .waitFor({ state: "visible", timeout: 10_000 });
    const connectVisible = await page.locator("h1:has-text('Connect a model')").isVisible();
    if (connectVisible) {
      await page.getByRole("button", { name: "Skip for now" }).click();
    }
    await expectAuthenticatedSession(page);
    // Fall through: a fresh bootstrap must get the SAME composer-ready
    // guarantee as a sign-in run. Returning here skipped it.
  }
  // Already bootstrapped but this context has no session: sign in.
  const signInVisible = await page.locator("h1:has-text('Sign in')").isVisible();
  if (signInVisible) {
    await page.fill("#password", "e2e-password-123");
    await page.click("button[type=submit]");
  }
  // Either path may land on "Connect a model" (no connections yet in a fresh
  // browser context); skip it so tests reach the main app. The screen can
  // appear LATE (connectionsLoaded resolves after the first h1 check) —
  // poll until the main app screen is stable with no Connect screen.
  for (let i = 0; i < 5; i++) {
    await page
      .locator("h1:has-text('Connect a model'), h1:has-text('What are you working on?')")
      .first()
      .waitFor({ state: "visible", timeout: 10_000 });
    const connectVisible = await page.locator("h1:has-text('Connect a model')").isVisible();
    if (!connectVisible) break;
    await page.getByRole("button", { name: "Skip for now" }).click();
  }
  await expectAuthenticatedSession(page);
  // Review A3 (first-run readiness): the h1 check above settles on the
  // FIRST heading; a connection result resolving after it can still swap
  // the view to onboarding. Settle on the main app surface itself: wait
  // until no Connect heading is present AND the composer is actionable —
  // one deterministic wait instead of tests polling late swaps.
  // The onboarding screen may legitimately be absent already; if it IS
  // present it must clear. Swallowing this wait hid the exact race the
  // browser run captured (workspace swapped to onboarding after the first
  // heading check), so assert on the composer instead: it only renders when
  // discovery has resolved AND no onboarding screen is showing.
  await page.locator("textarea[aria-label='Message input']").waitFor({ state: "visible", timeout: 15_000 });
  expect(await page.locator("h1:has-text('Connect a model')").count()).toBe(0);
}

// On narrow viewports the sidebar is a drawer; open it before touching its controls.
export async function openSidebarIfNeeded(page: Page): Promise<void> {
  const viewport = page.viewportSize();
  if (viewport && viewport.width <= 760) {
    if ((await page.locator("aside.sidebar.open").count()) > 0) return;
    const toggle = page.locator("button[aria-label='Toggle sidebar']");
    if (await toggle.isVisible().catch(() => false)) {
      await toggle.click();
      // Wait for the drawer to actually OPEN (the .open class + the settings
      // control becoming hit-testable) instead of a fixed 250 ms sleep —
      // under load the drawer transition outlives the sleep and the next
      // click lands on the backdrop.
      // Fail loudly: swallowing these let the next click land on the backdrop
      // and produced misleading downstream failures.
      await page.locator("aside.sidebar.open").waitFor({ state: "visible", timeout: 5_000 });
      await page.getByRole("button", { name: "Settings", exact: true }).waitFor({ state: "visible", timeout: 5_000 });
    }
  }
}

/** Select a section from either the persistent sidebar or the mobile drawer. */
export async function selectSettingsSection(page: Page, name: string): Promise<void> {
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.waitFor({ state: "visible" });
  const nav = dialog.getByRole("navigation", { name: "Settings sections" });
  if (!(await nav.isVisible())) {
    await dialog.getByRole("button", { name: "Sections", exact: true }).click();
  }
  await nav.getByRole("button", { name, exact: true }).click();
  await dialog.getByRole("main", { name, exact: true }).waitFor({ state: "visible" });
}
