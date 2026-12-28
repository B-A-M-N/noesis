import { test, type Page } from "@playwright/test";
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

export async function bootstrapIfNeeded(page: Page): Promise<void> {
  await page.goto("/");
  // Wait for the app to render one of its pre-auth or main screens.
  await page
    .locator("#setup-secret, h1:has-text('Sign in'), h1:has-text('What are you working on?')")
    .first()
    .waitFor({ state: "visible", timeout: 10_000 })
    .catch(() => {});
  const setupVisible = await page.locator("#setup-secret").isVisible().catch(() => false);
  if (setupVisible) {
    // Fresh install: create the owner.
    await page.fill("#setup-secret", issuedSetupSecret());
    await page.fill("#password", "e2e-password-123");
    await page.fill("#confirm", "e2e-password-123");
    await page.click("button[type=submit]");
    await page.waitForLoadState("networkidle");
    // Post-setup "Connect a model" screen: wait for either screen, then skip.
    await page
      .locator("h1:has-text('Connect a model'), h1:has-text('What are you working on?')")
      .first()
      .waitFor({ state: "visible", timeout: 10_000 })
      .catch(() => {});
    const connectVisible = await page.locator("h1:has-text('Connect a model')").isVisible().catch(() => false);
    if (connectVisible) {
      await page.getByRole("button", { name: "Skip for now" }).click();
      await page.waitForLoadState("networkidle");
    }
    return;
  }
  // Already bootstrapped but this context has no session: sign in.
  const signInVisible = await page.locator("h1:has-text('Sign in')").isVisible().catch(() => false);
  if (signInVisible) {
    await page.fill("#password", "e2e-password-123");
    await page.click("button[type=submit]");
    await page.waitForLoadState("networkidle");
  }
  // Either path may land on "Connect a model" (no connections yet in a fresh
  // browser context); skip it so tests reach the main app. The screen can
  // appear LATE (connectionsLoaded resolves after the first h1 check) —
  // poll until the main app screen is stable with no Connect screen.
  for (let i = 0; i < 5; i++) {
    await page
      .locator("h1:has-text('Connect a model'), h1:has-text('What are you working on?')")
      .first()
      .waitFor({ state: "visible", timeout: 10_000 })
      .catch(() => {});
    const connectVisible = await page.locator("h1:has-text('Connect a model')").isVisible().catch(() => false);
    if (!connectVisible) break;
    await page.getByRole("button", { name: "Skip for now" }).click();
    await page.waitForLoadState("networkidle");
  }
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
      await page.locator("aside.sidebar.open").waitFor({ state: "visible", timeout: 5_000 }).catch(() => {});
      await page
        .getByRole("button", { name: "Settings", exact: true })
        .waitFor({ state: "visible", timeout: 5_000 })
        .catch(() => {});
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
