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
    await page.getByLabel("Message input", { exact: true }).waitFor({ state: "visible", timeout: 10_000 });
    return;
  }
  const signInVisible = await page.locator("h1:has-text('Sign in')").isVisible().catch(() => false);
  if (signInVisible) {
    await page.fill("#password", "e2e-password-123");
    await page.click("button[type=submit]");
    await page
      .locator("h1:has-text('Connect a model'), h1:has-text('What are you working on?')")
      .first()
      .waitFor({ state: "visible", timeout: 10_000 })
      .catch(() => {});
  }
  const skip = page.getByRole("button", { name: "Skip for now" });
  if (await skip.isVisible().catch(() => false)) {
    await skip.click();
    await page.waitForLoadState("networkidle");
  }
  await page.getByLabel("Message input", { exact: true }).waitFor({ state: "visible", timeout: 10_000 });
}

test.describe("WebUI polish: phone geometry, hit-testing, theme code contrast, and code copy", () => {
  test("360x740 phone geometry (header<=56, composer<=120, remaining>=560), hit-test, and dark/light code contrast + copy", async ({ page }) => {
    const codeSnippet = "const key = sameDraft && pending\n  ? pending.key\n  : crypto.randomUUID();";
    const markdownAnswer = `Here is the fix:\n\n\`\`\`typescript\n${codeSnippet}\n\`\`\`\n\nVerify with a long identifier \`very_long_unbroken_identifier_for_horizontal_overflow_testing_1234567890\`.`;

    const mock = http.createServer(async (req, res) => {
      for await (const _ of req) {
        // drain
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: markdownAnswer }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      );
    });
    await new Promise<void>((r) => mock.listen(0, "127.0.0.1", r));
    const port = (mock.address() as { port: number }).port;

    try {
      await bootstrapIfNeeded(page);
      const pageErrors: string[] = [];
      page.on("pageerror", (e) => pageErrors.push(e.message));

      const longModel = `anthropic/claude-sonnet-4-5-long-catalog-id:${Date.now()}`;
      await page.request.post("/api/v1/connections", {
        data: {
          name: "PolishPeer",
          kind: "chat_completions",
          baseUrl: `http://127.0.0.1:${port}`,
          apiKey: "synthetic",
          defaultModelId: longModel,
          modelIds: [longModel],
        },
      });

      await page.setViewportSize({ width: 360, height: 740 });
      await page.reload();
      await page.waitForLoadState("networkidle");

      const modelsList = ((await (await page.request.get("/api/v1/models")).json()) as {
        models: Array<{ id: string; model_id: string }>;
      }).models;
      const targetRef = modelsList.find((m) => m.model_id === longModel)!.id;
      await page.getByLabel("Model", { exact: true }).selectOption(targetRef);

      const input = page.getByLabel("Message input", { exact: true });
      await input.fill("Why does retrying the first message sometimes return a 409 in a long title conversation?");
      await input.press("Enter");
      await expect(page.locator(".code-block pre").first()).toBeVisible({ timeout: 10_000 });

      // 1. Verify 360x740 phone geometry budgets!
      const metrics = await page.evaluate(() => {
        const header = document.querySelector("header.topbar")!.getBoundingClientRect();
        const composer = document.querySelector(".composer-bar")!.getBoundingClientRect();
        return {
          headerHeight: Math.round(header.height),
          composerHeight: Math.round(composer.height),
          remainingHeight: Math.round(window.innerHeight - header.height - composer.height),
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        };
      });
      expect(metrics.headerHeight).toBeLessThanOrEqual(56);
      expect(metrics.composerHeight).toBeLessThanOrEqual(120);
      expect(metrics.remainingHeight).toBeGreaterThanOrEqual(560);
      expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth);

      // 2. Verify required header & composer controls fit inside [0, 360] and pass center hit-test!
      for (const selector of [
        'button[aria-label="Toggle sidebar"]',
        'select[aria-label="Model"]',
        'button[aria-label="Toggle context panel"]',
        'textarea[aria-label="Message input"]',
        'button[aria-label="Send message"]',
      ]) {
        const hit = await page.evaluate((sel) => {
          const el = document.querySelector(sel);
          if (!el) return { found: false, inBounds: false, hitOk: false };
          const r = el.getBoundingClientRect();
          const inBounds = r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight;
          const topEl = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          const hitOk = Boolean(topEl && (topEl === el || el.contains(topEl)));
          return { found: true, inBounds, hitOk };
        }, selector);
        expect(hit, `Control ${selector}`).toEqual({ found: true, inBounds: true, hitOk: true });
      }

      // 3. Verify WCAG contrast (>= 4.5:1) of code block foreground vs background in BOTH dark and light themes!
      const measureCodeContrast = async () =>
        page.evaluate(() => {
          const pre = document.querySelector(".code-block pre") as HTMLElement;
          const code = pre.querySelector("code") as HTMLElement;
          const parseRgb = (s: string) => {
            const m = s.match(/\d+/g)?.map(Number) ?? [0, 0, 0];
            return m.slice(0, 3) as [number, number, number];
          };
          const lum = ([r, g, b]: [number, number, number]) => {
            const a = [r, g, b].map((v) => {
              const c = v / 255;
              return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
            });
            return 0.2126 * a[0]! + 0.7152 * a[1]! + 0.0722 * a[2]!;
          };
          const fg = parseRgb(getComputedStyle(code).color);
          const bg = parseRgb(getComputedStyle(pre).backgroundColor);
          const l1 = lum(fg);
          const l2 = lum(bg);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        });

      // Set dark theme explicitly and measure
      await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
      expect(await measureCodeContrast()).toBeGreaterThanOrEqual(4.5);

      // Set light theme explicitly and measure (was 1.35:1 before fix!)
      await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
      expect(await measureCodeContrast()).toBeGreaterThanOrEqual(4.5);

      // 4. Verify line numbers are aria-hidden and Copy code copies exact raw code text preserving newlines (no line numbers!)
      await expect(page.locator(".code-line-numbers").first()).toHaveAttribute("aria-hidden", "true");
      await expect(page.locator(".code-line-numbers").first()).toHaveText("1\n2\n3");
      await page.evaluate(() => {
        (window as unknown as { __copiedText?: string }).__copiedText = "";
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: async (txt: string) => {
              (window as unknown as { __copiedText?: string }).__copiedText = txt;
            },
          },
        });
      });
      await page.getByRole("button", { name: /Copy typescript code/i }).click();
      const copied = await page.evaluate(() => (window as unknown as { __copiedText?: string }).__copiedText ?? "");
      expect(copied.trim()).toBe(codeSnippet);
      expect(copied).not.toMatch(/^1\s/);

      // 5. Verify Run details toggle shows recorded model at desktop width (1440x900) after reload
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.reload();
      await page.waitForLoadState("networkidle");
      const runDetailsBtn = page.getByRole("button", { name: "Run details", exact: true }).first();
      await expect(runDetailsBtn).toBeVisible();
      await runDetailsBtn.click();
      await expect(page.locator(".details-grid").first()).toContainText(longModel);

      expect(pageErrors).toEqual([]);
    } finally {
      mock.close();
      mock.closeAllConnections();
    }
  });
});
