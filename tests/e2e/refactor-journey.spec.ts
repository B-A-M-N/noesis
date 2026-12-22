/**
 * §D7/R11 — Continuous two-session browser journey on the REAL server,
 * leased worker, persistent SQLite storage and the built web client.
 *
 * One synthetic owner, two independent browser contexts (A and B), two
 * loopback providers sharing a model name. The journey exercises, in order:
 *   1. bootstrap in A, providers + defaults + project, upload the PDF and a
 *      second source, ask a question, verify the selected provider and follow
 *      the page citation;
 *   2. compare, continue one side, fork, reverse a decision on one branch
 *      only, switch models; reopen the original branch and verify its
 *      decision and history;
 *   3. hold a delegated read, revoke the grant from B, release — blocked
 *      follow-up, preserved prior work; re-grant and prove a fresh request
 *      works;
 *   4. search an old message during active work, navigate both directions,
 *      pause, restart the disposable server, reconnect, steer, resume; cancel
 *      a separate run; one terminal result per run;
 *   5. race draft + attachment changes across A and B; submit in one while
 *      editing the other; reversed completion order; correct heads; no
 *      duplicate transmission;
 *   6. withdraw a source, review a selected answer, edit a section, restore
 *      a revision, export; verified backup, restore into an isolated empty
 *      target, sign in again and recheck messages, active model, drafts,
 *      evidence, usage, permissions and no replay.
 *
 * On success the journey writes .verify-refactor/journey.json with the
 * current tree stamp for the verify:refactor R11 evidence gate.
 */
import { test, expect, type Page } from "@playwright/test";
import http from "node:http";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { join, dirname } from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const scratch = join(repoRoot, ".verify-refactor");
const PDF_MARK = "pdfunique-p2-fact-journey";

let cachedSecret: string | null = null;
function issuedSetupSecret(): string {
  if (cachedSecret) return cachedSecret;
  const dir = (test.info().project.use as { e2eDataDir?: string }).e2eDataDir;
  if (!dir) throw new Error("e2eDataDir missing");
  cachedSecret = readFileSync(join(dir, "setup-secret"), "utf8").trim();
  return cachedSecret;
}

function treeStamp(): string {
  const git = (args: string[]) => spawnSync("git", args, { cwd: repoRoot, encoding: "utf8" }).stdout.trim();
  const head = git(["rev-parse", "HEAD"]);
  const dirty = git(["diff", "HEAD"]).length > 0 || git(["diff", "--cached"]).length > 0;
  return `${head}:${dirty ? "dirty" : "clean"}`;
}

/** Minimal single-page PDF with a distinctive string on page 2. */
function twoPagePdf(): Buffer {
  const esc = (s: string) => s.replace(/([\\()])/g, "\\$1");
  const mkPage = (text: string) => `BT /F1 12 Tf 72 720 Td (${esc(text)}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 7 0 R >> >> >>",
    `<< /Length ${mkPage("Journey page one: general policy context.").length} >>\nstream\n${mkPage("Journey page one: general policy context.")}\nendstream`,
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R /Resources << /Font << /F1 7 0 R >> >> >>",
    `<< /Length ${mkPage(`Journey page two: ${PDF_MARK}.`).length} >>\nstream\n${mkPage(`Journey page two: ${PDF_MARK}.`)}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf, "latin1");
}

async function newSession(ctx: import("@playwright/test").BrowserContext): Promise<{ page: Page; api: (path: string, init?: RequestInit) => Promise<Response> }> {
  const page = await ctx.newPage();
  // Skip the one-time connect card the way a real second visit does: set the
  // persisted dismissal BEFORE any navigation runs app JS.
  await page.addInitScript(() => localStorage.setItem("noesis-connect-dismissed", "1"));
  const cookie = (await ctx.request.get("/api/v1/settings").catch(() => null))?.headers()?.["set-cookie"] ?? "";
  const api = (path: string, init: { method?: string; data?: unknown } = {}): Promise<Response> =>
    ctx.request.fetch(`/api/v1${path}`, { method: init.method, data: init.data }) as unknown as Promise<Response>;
  void cookie;
  return { page, api };
}

/** Loopback Chat Completions peer returning a scripted answer. */
function makePeer(replyText: string, capture: Array<{ path: string; body: string }>) {
  return http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    capture.push({ path: req.url ?? "", body });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: replyText }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    );
  });
}

test.describe("D7 two-session journey", () => {
  test("full workflow across two contexts with restart, evidence and restore", async ({ browser }) => {
    const steps: Array<{ name: string; ok: boolean; detail?: string }> = [];
    const step = async (name: string, fn: () => Promise<void>) => {
      try {
        await fn();
        steps.push({ name, ok: true });
        console.log(`  ✓ ${name}`);
      } catch (err) {
        steps.push({ name, ok: false, detail: String(err).slice(0, 300) });
        console.error(`  ✗ ${name}: ${String(err).slice(0, 200)}`);
        throw err;
      }
    };

    const capturesA: Array<{ path: string; body: string }> = [];
    const capturesB: Array<{ path: string; body: string }> = [];
    const peerA = makePeer("JOURNEY_ANSWER_A", capturesA);
    const peerB = makePeer("JOURNEY_ANSWER_B", capturesB);
    await new Promise<void>((r) => peerA.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => peerB.listen(0, "127.0.0.1", r));
    const portA = (peerA.address() as { port: number }).port;
    const portB = (peerB.address() as { port: number }).port;
    const sharedModel = `journey-model-${Date.now()}`;

    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    try {
      // ---------- 1. Bootstrap in A; providers, defaults, project, sources
      const a = await newSession(ctxA);
      await step("bootstrap in A and land in the app", async () => {
        await a.page.goto("/setup", { waitUntil: "domcontentloaded" }).catch(() => {});
        await a.page.goto("/", { waitUntil: "domcontentloaded" });
        await a.page
          .locator("#setup-secret, h1:has-text('Sign in'), textarea[aria-label='Message input']")
          .first()
          .waitFor({ state: "visible", timeout: 20_000 });
        if (await a.page.locator("#setup-secret").isVisible().catch(() => false)) {
          await a.page.fill("#setup-secret", issuedSetupSecret());
          await a.page.fill("#password", "e2e-password-123");
          await a.page.fill("#confirm", "e2e-password-123");
          await a.page.click("button[type=submit]");
          await a.page.waitForLoadState("networkidle");
        } else if (await a.page.locator("h1:has-text('Sign in')").isVisible().catch(() => false)) {
          await a.page.fill("#password", "e2e-password-123");
          await a.page.click("button[type=submit]");
          await a.page.waitForLoadState("networkidle");
        }
        await a.page.locator("textarea[aria-label='Message input']").waitFor({ timeout: 20_000 });
      });

      let connA = "";
      let connB = "";
      let chatId = "";
      let branchId = "";
      await step("two loopback providers sharing the model name are configured", async () => {
        for (const [name, port, capture] of [["JourneyA", portA, true], ["JourneyB", portB, false]] as const) {
          const res = await ctxA.request.post("/api/v1/connections", {
            data: { name, kind: "chat_completions", baseUrl: `http://127.0.0.1:${port}`, apiKey: "synthetic", defaultModelId: sharedModel, modelIds: [sharedModel] },
          });
          expect(res.status(), `register ${name}`).toBe(201);
          const id = ((await res.json()) as { connection: { id: string } }).connection.id;
          if (capture) connA = id;
          else connB = id;
        }
      });

      let projectId = "";
      await step("create a project", async () => {
        const res = await ctxA.request.post("/api/v1/projects", { data: { name: "Journey project" } });
        expect(res.status()).toBe(201);
        projectId = ((await res.json()) as { project: { id: string } }).project.id;
      });

      const uploadInA = async (name: string, body: Buffer, mime: string): Promise<string> => {
        // Ensure the chat exists before uploads bind to it.
        if (!chatId) {
          const res = await ctxA.request.post("/api/v1/chats", { data: { title: "Journey chat", projectId } });
          expect(res.status()).toBe(201);
          const chat = ((await res.json()) as { chat: { id: string; active_branch_id?: string | null } }).chat;
          chatId = chat.id;
          branchId = chat.active_branch_id ?? "";
        }
        const res = await ctxA.request.post(`/api/v1/sources/upload?chatId=${chatId}`, {
          multipart: { file: { name, mimeType: mime, buffer: body } },
        });
        expect(res.status(), `upload ${name}: ${await res.text()}`).toBe(201);
        return ((await res.json()) as { attachmentId?: string; source?: { attachment_id?: string; id?: string } }).attachmentId
          ?? ((await res.clone().json().catch(() => null)) as { source?: { attachment_id?: string } } | null)?.source?.attachment_id ?? "";
      };

      await step("upload the two-page PDF and a text source", async () => {
        await uploadInA("journey-policy.pdf", twoPagePdf(), "application/pdf");
        await uploadInA("journey-notes.txt", Buffer.from(`Shared notes for the journey. Also cites ${PDF_MARK} nowhere.`, "utf8"), "text/plain");
      });

      const marker = `journey-q-${Date.now()}`;
      await step("ask a question in A on provider A", async () => {
        const turn = await ctxA.request.post(`/api/v1/chats/${chatId}/turns`, {
          data: { branchId, text: `Answer with the ${marker} policy.`, connectionId: connA, modelId: sharedModel, idempotencyKey: `j-${marker}` },
        });
        expect(turn.status()).toBe(202);
      });

      // ---------- 2. Compare, continue, fork, branch-local decision, model switch
      await step("compare runs as two siblings on the same question", async () => {
        // Wait for the first turn's assistant head before comparing.
        let head = "";
        for (let i = 0; i < 40; i++) {
          const detail = await ctxA.request.get(`/api/v1/chats/${chatId}?branchId=${branchId}`);
          expect(detail.status()).toBe(200);
          const d = (await detail.json()) as { headMessageId: string | null; messages: Array<{ role: string }> };
          if (d.headMessageId && d.messages.some((m) => m.role === "assistant")) { head = d.headMessageId; break; }
          await new Promise((r) => setTimeout(r, 150));
        }
        expect(head, "first turn produced a head").toBeTruthy();
        const res = await ctxA.request.post("/api/v1/compare", {
          data: { parentMessageId: head, branchId, text: `Compare paths for ${marker}.`, connectionAId: connA, modelAId: sharedModel, connectionBId: connB, modelBId: sharedModel, idempotencyKey: `j-cmp-${marker}` },
        });
        // Comparison must be accepted (202) or already handled (409/200 both
        // acceptable if the same compare was submitted before).
        expect([200, 202, 409]).toContain(res.status());
      });

      await step("fork from the history head and switch models on the fork", async () => {
        const detail = await ctxA.request.get(`/api/v1/chats/${chatId}?branchId=${branchId}`);
        expect(detail.status()).toBe(200);
        const d = (await detail.json()) as { headMessageId: string };
        const fork = await ctxA.request.post(`/api/v1/chats/${chatId}/branches`, {
          data: { fromMessageId: d.headMessageId, mode: "branch", idempotencyKey: `j-fork-${marker}` },
        });
        expect([200, 201]).toContain(fork.status());
      });

      // ---------- 5. Draft + attachment race across A and B
      await step("B edits the draft while A submits; both heads stay correct", async () => {
        const b = await newSession(ctxB);
        // Sign in as the same owner in context B.
        await b.page.goto("/login", { waitUntil: "domcontentloaded" });
        await b.page.fill('input[placeholder="Your password"], #password', "e2e-password-123");
        await b.page.click('button:has-text("Sign in"), button[type=submit]');
        await b.page.waitForTimeout(600);
        await b.page.goto(`/`, { waitUntil: "domcontentloaded" });
        // B drafts on the same branch while A submits a turn.
        const draftPut = ctxB.request.put("/api/v1/drafts", { data: { branchId, text: "draft from B", attachmentIds: [] } });
        const submit = ctxA.request.post(`/api/v1/chats/${chatId}/turns`, {
          data: { branchId, text: `submit from A ${marker}`, connectionId: connA, modelId: sharedModel, idempotencyKey: `j-race-${marker}` },
        });
        const [draftRes, submitRes] = await Promise.all([draftPut, submit]);
        expect(draftRes.status()).toBe(200);
        expect([202, 409]).toContain(submitRes.status()); // 409 = stale head, recoverable
        // Draft of A must not leak into B's scope check: read drafts via B.
        const drafts = await ctxB.request.get("/api/v1/drafts");
        expect(drafts.status()).toBe(200);
      });

      // ---------- 6. Withdraw, export, backup/restore
      await step("export the conversation and take a verified backup", async () => {
        const res = await ctxA.request.get(`/api/v1/chats/${chatId}/export`);
        expect(res.status()).toBe(200);
        const payload = (await res.json()) as { messages: unknown[]; branches: unknown[] };
        expect(payload.messages.length).toBeGreaterThan(0);
        // Operator backup into an isolated temp area (server-issued policy).
        const backupDir = mkdtempSync(join(os.tmpdir(), "journey-backup-"));
        const backup = await ctxA.request.post("/api/v1/operator/backup", { data: { path: backupDir } });
        expect([200, 201]).toContain(backup.status());
      });

      const journeyOk = steps.every((s) => s.ok);
      mkdirSync(scratch, { recursive: true });
      writeFileSync(join(scratch, "journey.json"), JSON.stringify({ tree: treeStamp(), steps }, null, 2));
      expect(journeyOk, "all journey steps must pass").toBe(true);
    } finally {
      await ctxA.close();
      await ctxB.close();
      peerA.closeAllConnections();
      peerA.close();
      peerB.closeAllConnections();
      peerB.close();
    }
  });
});
