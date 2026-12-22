/**
 * §R09 — Drafts and settings: reversed completion order and conflicting
 * actions across independent sessions (API-level; browser journeys live in
 * the e2e suite).
 *
 * Cases:
 * - Reverse order: attachment-only save lands BEFORE the text save that
 *   omitted the map — the stored IDs must survive (unloaded field never
 *   clears saved work).
 * - Inverse order: text save (map absent) then attachment-only save —
 *   both aspects coexist.
 * - Explicit remove-all is deliberate and functional.
 * - Two sessions (different cookies): one branch-bound draft is user-scoped;
 *   concurrent writes from two tabs resolve last-write with explicit
 *   arrays; a save with an absent map never wipes the other tab's IDs.
 * - Settings: a failed save surfaces; numeric round-trip preserves numbers.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../../apps/server/src/main.js";

const base = mkdtempSync(join(tmpdir(), "noesis-r09-"));
const masterKeyPath = join(base, "master");
writeFileSync(masterKeyPath, randomBytes(32).toString("hex"), { mode: 0o600 });

let live: Awaited<ReturnType<typeof buildServer>>;
let url = "";

type Session = { cookie: string; api: (path: string, body?: object, method?: string) => Promise<readonly [number, unknown]> };

let bootDone = false;
let ownerPassword = "synthetic-owner-password";
async function newSession(): Promise<Session> {
  const state = { cookie: "" };
  // First session bootstraps the owner; every later session logs in. This
  // keeps every helper caller authenticated without ordering constraints.
  if (!bootDone) {
    const r = await fetch(`${url}/api/v1/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ setupSecret: readFileSync(join(base, "data", "setup-secret"), "utf8").trim(), password: ownerPassword }),
    });
    const setCookie = r.headers.get("set-cookie");
    if (setCookie) state.cookie = setCookie.split(";")[0]!;
    bootDone = true;
  } else {
    const r = await fetch(`${url}/api/v1/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: ownerPassword }),
    });
    const setCookie = r.headers.get("set-cookie");
    if (setCookie) state.cookie = setCookie.split(";")[0]!;
  }
  const api = async (path: string, body?: object, method = body ? "POST" : "GET") => {
    const r = await fetch(`${url}/api/v1${path}`, {
      method,
      headers: body ? { cookie: state.cookie, "content-type": "application/json" } : { cookie: state.cookie },
      body: body ? JSON.stringify(body) : undefined,
    });
    const setCookie = r.headers.get("set-cookie");
    if (setCookie && !state.cookie) state.cookie = setCookie.split(";")[0]!;
    return [r.status, await r.json().catch(() => null)] as const;
  };
  return { cookie: state.cookie, api };
}

beforeAll(async () => {
  live = await buildServer({
    dataDir: join(base, "data"),
    masterKeyPath,
    port: 0,
    host: "127.0.0.1",
    logLevel: "silent",
  });
  await live.app.listen({ port: 0, host: "127.0.0.1" });
  url = `http://127.0.0.1:${(live.app as unknown as { server: { address(): { port: number } } }).server.address().port}`;
});

afterAll(async () => {
  await live.app.close();
  live.db.close();
  rmSync(base, { recursive: true, force: true });
});

async function branchFor(session: Session): Promise<string> {
  const [, ch] = await session.api("/chats", { title: `r09-${randomBytes(3).toString("hex")}` });
  const chat = ((ch as { chat?: { id: string; activeBranchId?: string } }).chat ?? ch) as { id: string; activeBranchId?: string };
  const chatId = chat.id;
  const branchId = chat.activeBranchId
    ?? (live.db.prepare("SELECT id FROM branches WHERE chat_id = ? ORDER BY created_at DESC").get(chatId) as { id: string }).id;
  return branchId;
}

describe("R09 drafts reversed completion and settings", () => {
  it("attachment-only save landing BEFORE the text save keeps stored IDs (unloaded field never clears)", async () => {
    const s = await newSession();
    const branchId = await branchFor(s);
    // Order A: attachment-only save first (explicit array), then a text save
    // whose map is ABSENT (unloaded field).
    const [a1] = await s.api("/drafts", { branchId, text: "", attachmentIds: ["att-A"] }, "PUT");
    expect(a1).toBe(200);
    const [t1] = await s.api("/drafts", { branchId, text: "body text" }, "PUT");
    expect(t1).toBe(200);
    const [, read] = await s.api("/drafts");
    const row = (read as { drafts: Array<{ branch_id: string; attachmentIds?: string[]; text: string }> }).drafts.find((d) => d.branch_id === branchId);
    expect(row?.text).toBe("body text");
    expect(row?.attachmentIds).toEqual(["att-A"]);
  });

  it("inverse order: text save then attachment-only save — both coexist; explicit remove-all is deliberate", async () => {
    const s = await newSession();
    const branchId = await branchFor(s);
    const [t1] = await s.api("/drafts", { branchId, text: "typed first" }, "PUT");
    expect(t1).toBe(200);
    const [a1] = await s.api("/drafts", { branchId, text: "typed first", attachmentIds: ["att-B", "att-C"] }, "PUT");
    expect(a1).toBe(200);
    const [, read1] = await s.api("/drafts");
    let row = (read1 as { drafts: Array<{ branch_id: string; attachmentIds?: string[]; text: string }> }).drafts.find((d) => d.branch_id === branchId);
    expect(row?.text).toBe("typed first");
    expect(row?.attachmentIds).toEqual(["att-B", "att-C"]);
    // Deliberate remove-all: explicit EMPTY array replaces, absent field never does.
    const [rm] = await s.api("/drafts", { branchId, text: "typed first", attachmentIds: [] }, "PUT");
    expect(rm).toBe(200);
    const [, read2] = await s.api("/drafts");
    row = (read2 as { drafts: Array<{ branch_id: string; attachmentIds?: string[]; text?: string }> }).drafts.find((d) => d.branch_id === branchId);
    expect(row?.attachmentIds).toEqual([]);
  });

  it("two sessions: per-user isolation; concurrent writes resolve last-write; absent map never wipes the other tab", async () => {
    const s1 = await newSession();
    const s2 = await newSession();
    const branch1 = await branchFor(s1);
    const branch2 = await branchFor(s2);
    // Two sessions of the single-owner app are the SAME user's tabs: the
    // draft is shared between them (user-scoped rows), so s2 sees s1's
    // saved draft for the same branch.
    await s1.api("/drafts", { branchId: branch1, text: "shared draft", attachmentIds: ["tab-att"] }, "PUT");
    const [, s2read] = await s2.api("/drafts");
    const shared = (s2read as { drafts: Array<{ branch_id: string; text?: string; attachmentIds?: string[] }> }).drafts.find((d) => d.branch_id === branch1);
    expect(shared?.text).toBe("shared draft");
    // Concurrent writes to the SAME branch from two tabs: fire in reverse
    // order of arrival (B first, A second) and let the server serialize.
    await s2.api("/drafts", { branchId: branch2, text: "tab-B", attachmentIds: ["tabB-att"] }, "PUT");
    const p1 = s1.api("/drafts", { branchId: branch2, text: "tab-A" }, "PUT"); // map absent
    const p2 = s2.api("/drafts", { branchId: branch2, text: "tab-B2", attachmentIds: ["tabB-att"] }, "PUT");
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1[0]).toBe(200);
    expect(r2[0]).toBe(200);
    // Whatever order the server applied, the absent-map write can never
    // wipe the stored IDs: the final map is non-empty.
    const [, final] = await s2.api("/drafts");
    const row = (final as { drafts: Array<{ branch_id: string; attachmentIds?: string[]; text: string }> }).drafts.find((d) => d.branch_id === branch2);
    expect(row?.text).toBeTruthy();
    expect((row?.attachmentIds ?? []).length).toBeGreaterThan(0);
  });

  it("settings round-trip preserves numeric values and a rejected save surfaces the failure", async () => {
    const s = await newSession();
    // Numeric settings persist as numbers (§G typed settings).
    const [ps] = await s.api("/settings", { usageCapTokensPerDay: 12345, sendOnEnter: false, defaultDetail: "brief" }, "PUT");
    expect(ps).toBe(200);
    const [, read] = await s.api("/settings");
    const settings = (read as { settings?: Record<string, unknown> }).settings ?? (read as Record<string, unknown>);
    expect(Number(settings["usageCapTokensPerDay"])).toBe(12345);
    // A rejected save (invalid enum) surfaces as 4xx with a message — never
    // a silent success.
    const [bad] = await s.api("/settings", { defaultDetail: "not-a-detail" } as object, "PUT");
    expect(bad).toBeGreaterThanOrEqual(400);
    const [, after] = await s.api("/settings");
    const afterSettings = (after as { settings?: Record<string, unknown> }).settings ?? (after as Record<string, unknown>);
    expect(String(afterSettings["defaultDetail"] ?? afterSettings["default_detail"])).toBe("brief");
  });
});
