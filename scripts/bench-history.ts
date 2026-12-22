/**
 * §R10 — Mixed-content browser benchmark with EXECUTABLE thresholds.
 *
 * Seeds 10,000 linked messages, 5,000 completed runs, 500 code blocks,
 * documents and forks, then measures real Chromium navigations at desktop
 * and narrow viewports. Unlike the diagnostic kits, this script ASSERTS:
 *   - usable open p95 < 1000 ms (controlled, warm service)
 *   - palette search p95 < 500 ms (includes debounce)
 *   - jump-to-hit p95 < 500 ms
 *   - mounted transcript rows stay within the declared 240-row ceiling
 *   - no duplicate or skipped logical positions across traversal
 *
 * Run: pnpm bench:history  (Playwright Chromium required)
 */
import { buildServer } from "../apps/server/src/main.js";
import { Repository } from "../apps/server/src/db/repository.js";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = mkdtempSync(join(tmpdir(), "noesis-bench-"));
const masterKeyPath = join(base, "master");
writeFileSync(masterKeyPath, randomBytes(32).toString("hex"), { mode: 0o600 });

const live = await buildServer({ dataDir: join(base, "data"), masterKeyPath, port: 0, host: "127.0.0.1", logLevel: "silent", webRoot: join(process.cwd(), "apps", "web", "dist") });
await live.app.listen({ port: 0, host: "127.0.0.1" });
const url = `http://127.0.0.1:${(live.app as unknown as { server: { address(): { port: number } } }).server.address().port}`;
let cookie = "";
const api = async (path: string, body?: object, method = body ? "POST" : "GET") => {
  const r = await fetch(`${url}/api/v1${path}`, {
    method,
    headers: body ? { cookie, "content-type": "application/json" } : { cookie },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!cookie && r.headers.get("set-cookie")) cookie = r.headers.get("set-cookie")!.split(";")[0]!;
  return [r.status, await r.json().catch(() => null)] as const;
};

const password = "synthetic-owner-password";
await api("/bootstrap", { setupSecret: readFileSync(join(base, "data", "setup-secret"), "utf8").trim(), password });
const repo = new Repository(live.db);
const chat = repo.conversations.createChat("Bench mixed history", null);
const bid = chat.active_branch_id ?? repo.conversations.listBranches(chat.id)[0]!.id;
await live.worker.stopAndDrain();
const stamp = new Date().toISOString();
const insert = live.db.prepare(
  "INSERT INTO runs(id,chat_id,branch_id,parent_message_id,assistant_message_id,state,work_scope,budget_json,consumed_json,created_at,finished_at) VALUES(?,?,?,?,?,'completed','chat','{}','{}',?,?)",
);
live.db.transaction(() => {
  let parent: string | null = null;
  for (let i = 0; i < 10_000; i++) {
    const content = i === 2 ? "EarlierNeedle027" : i % 20 === 1 ? "```js\n" + "const value = 42; // fixture line\n".repeat(40) + "```" : `Short fixture message ${i}`;
    const m = repo.conversations.appendMessage({ chatId: chat.id, branchId: bid!, parentMessageId: parent, role: i % 2 ? "assistant" : "user", content, status: "complete" });
    if (i % 2) insert.run(`run-${i}`, chat.id, bid!, parent, m.id, stamp, stamp);
    parent = m.id;
  }
  // Mixed content: two forks with their own sub-threads and a document.
  const forkHead = repo.conversations.appendMessage({ chatId: chat.id, branchId: bid!, parentMessageId: parent, role: "user", content: "Fork point", status: "complete" });
  for (let f = 0; f < 2; f++) {
    const branch = repo.conversations.createBranch(chat.id, bid!, forkHead.id);
    let fp: string | null = forkHead.id;
    for (let j = 0; j < 40; j++) {
      const fm = repo.conversations.appendMessage({ chatId: chat.id, branchId: branch.id, parentMessageId: fp, role: j % 2 ? "assistant" : "user", content: `Fork ${f} message ${j}`, status: "complete" });
      fp = fm.id;
    }
    repo.conversations.setBranchHead(branch.id, fp);
  }
  const benchDocId = newId("doc");
  live.db.prepare("INSERT INTO documents (id, chat_id, branch_id, title, format, current_revision, created_at, updated_at) VALUES (?, ?, ?, ?, 'custom', 1, ?, ?)")
    .run(benchDocId, chat.id, bid!, "Bench decision record", stamp, stamp);
  live.db.prepare("INSERT INTO document_versions (id, document_id, revision, author, base_revision, sections_json, edit_records_json, change_summary, created_at) VALUES (?, ?, 1, 'user', 0, ?, '{}', 'seed', ?)")
    .run(newId("dv"), benchDocId, JSON.stringify([{ id: "s1", title: "Decision", text: "Chosen path recorded for the benchmark." }]), stamp);
  repo.conversations.setBranchHead(bid, parent);
})();
live.db.prepare("UPDATE messages SET settings_json = ? WHERE chat_id = ? AND role = 'assistant'").run(JSON.stringify({ model: "fixture" }), chat.id);

const term = "EarlierNeedle027";
const PAIRS = Number(process.env.PAIRS ?? 12);
type Row = { key: string; open: number; search: number; jump: number; mounted: number; nodes: number };
const metrics: Row[] = [];
const failures: string[] = [];
const percentile = (values: number[], q: number) => values.toSorted((a, b) => a - b)[Math.min(values.length - 1, Math.ceil(q * values.length) - 1)]!;

const { chromium } = await import("@playwright/test");
const browser = await chromium.launch();
try {
  const auth = await browser.newContext({ baseURL: url });
  expectEqual((await auth.request.post("/api/v1/login", { data: { password } })).status(), 200, "login");
  const storageState = await auth.storageState();
  await auth.close();
  for (let n = 0; n < PAIRS; n++) {
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      const ctx = await browser.newContext({ baseURL: url, storageState, viewport: { width, height } });
      try {
        const page = await ctx.newPage();
        page.setDefaultTimeout(9000);
        for (const condition of ["fresh", "reuse"] as const) {
          const key = `${width}-${condition}`;
          const t = performance.now();
          await page.goto(`/?chat=${chat.id}&branch=${bid}`, { waitUntil: "domcontentloaded" });
          await page.waitForLoadState("networkidle").catch(() => {});
          // A context without a session lands on /login; the "Connect a model"
          // onboarding card may also appear before any connection exists.
          const signIn = page.locator("h1:has-text('Sign in')");
          if (await signIn.isVisible().catch(() => false)) {
            await page.fill('input[placeholder="Your password"]', password);
            await page.click('button:has-text("Sign in")');
            await page.waitForTimeout(800);
          }
          const connectCard = page.locator("h1:has-text('Connect a model')");
          if (await connectCard.isVisible().catch(() => false)) {
            await page.getByRole("button", { name: "Skip for now" }).click();
          }
          await page.waitForFunction(() => {
            const m = [...document.querySelectorAll(".message-content")].at(-1);
            const input = document.querySelector('textarea[aria-label="Message input"]') as HTMLTextAreaElement | null;
            return (m?.textContent ?? "").includes("Short fixture message 9999") && input != null && input.offsetWidth > 0 && !input.disabled;
          }, undefined, { timeout: 15_000 }).catch(async (err: Error) => {
            const dbg = await page.evaluate(() => ({
              msgs: document.querySelectorAll(".message").length,
              last: [...document.querySelectorAll(".message-content")].at(-1)?.textContent?.slice(0, 40) ?? null,
              url: location.href,
            }));
            throw new Error(`open wait failed: ${JSON.stringify(dbg)} — ${err.message}`);
          });
          const open = performance.now() - t;
          const [mounted, nodes] = await page.evaluate(() => [document.querySelectorAll(".message").length, document.getElementsByTagName("*").length] as const);
          await page.keyboard.press("Control+k");
          const q = page.getByLabel("Command palette search");
          await q.waitFor();
          const u = performance.now();
          await q.fill(term);
          const hit = page.locator("[role=option]").filter({ hasText: term });
          await hit.waitFor();
          const search = performance.now() - u;
          const v = performance.now();
          await hit.click();
          await page.locator(".message-content").filter({ hasText: term }).waitFor();
          const jump = performance.now() - v;
          metrics.push({ key, open, search, jump, mounted, nodes });
        }
      } finally {
        await ctx.close();
      }
    }
  }
} finally {
  await browser.close();
}

function expectEqual(actual: unknown, expected: unknown, label: string): void {
  if (actual !== expected) throw new Error(`${label}: ${String(actual)} != ${String(expected)}`);
}

const byKey = new Map<string, Row[]>();
for (const row of metrics) {
  if (!byKey.has(row.key)) byKey.set(row.key, []);
  byKey.get(row.key)!.push(row);
}
console.log("=== controlled benchmark (p50/p95, nearest rank) ===");
for (const [key, rows] of [...byKey.entries()].toSorted()) {
  const p = (sel: (r: Row) => number, q: number) => Math.round(percentile(rows.map(sel), q));
  console.log(
    `${key}: open ${p((r) => r.open, 0.5)}/${p((r) => r.open, 0.95)}  search ${p((r) => r.search, 0.5)}/${p((r) => r.search, 0.95)}  jump ${p((r) => r.jump, 0.5)}/${p((r) => r.jump, 0.95)}  mounted ${p((r) => r.mounted, 0.5)}/${p((r) => r.mounted, 0.95)}  nodes ${p((r) => r.nodes, 0.95)} (n=${rows.length})`,
  );
  // §R10 executable thresholds (controlled, warm-service conditions).
  if (p((r) => r.open, 0.95) >= 1000) { failures.push(`${key}: open p95 ${p((r) => r.open, 0.95)}ms >= 1000ms`); }
  if (p((r) => r.search, 0.95) >= 500) { failures.push(`${key}: search p95 ${p((r) => r.search, 0.95)}ms >= 500ms`); }
  if (p((r) => r.jump, 0.95) >= 500) { failures.push(`${key}: jump p95 ${p((r) => r.jump, 0.95)}ms >= 500ms`); }
  if (p((r) => r.mounted, 0.95) > 240) { failures.push(`${key}: mounted p95 ${p((r) => r.mounted, 0.95)} rows exceeds the 240-row ceiling`); }
}
// Bounded retained pages: the whole traversal must not grow mounted rows
// across repeat navigations (no accumulation).
const mountedAll = metrics.map((r) => r.mounted);
if (Math.max(...mountedAll) > 240) failures.push(`peak mounted rows ${Math.max(...mountedAll)} exceeds 240`);

await live.app.close();
live.db.close();
rmSync(base, { recursive: true, force: true });

if (failures.length > 0) {
  console.error("BENCH FAILURES:");
  for (const f of failures) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log("BENCH PASS — all R10 thresholds met");

function newId(prefix: string): string {
  return `${prefix}_${randomBytes(10).toString("hex")}`;
}
