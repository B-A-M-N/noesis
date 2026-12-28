/**
 * §R08 — Decision continuity, evidence through document lifecycle, and
 * independent review inputs.
 *
 * - Decisions are real durable rows: an accepted decision persists on its
 *   authorizing branch; a suggestion/clarification CANNOT change it; a
 *   reversal is explicit, branch-local, and keeps the original record.
 * - Evidence edges survive unrelated edits and restores (covered in
 *   review2/round3 suites); this file adds the fork-local supersession and
 *   stale-revision conflict cases with decisions bound to the branch.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { buildServer } from "../../apps/server/src/main.js";

const base = mkdtempSync(join(tmpdir(), "noesis-r08-"));
const masterKeyPath = join(base, "master");
writeFileSync(masterKeyPath, randomBytes(32).toString("hex"), { mode: 0o600 });

let live: Awaited<ReturnType<typeof buildServer>>;
let url = "";
let apiCookie = "";

let fixture: Server;
let fixtureCount = 0;
const provider = createServer(async (req, res) => {
  let b = "";
  for await (const c of req) b += c;
  fixtureCount++;
  const sys = (() => {
    try { return (JSON.parse(b).messages?.[0]?.content as string) ?? ""; } catch { return ""; }
  })();
  const n = sys.includes("You frame engineering") ? 0
    : sys.includes("You choose discriminating checks") ? 1
    : sys.includes("You extract evidence") ? 2
    : sys.includes("You compare viable alternatives") ? 3
    : 4;
  const content = n === 0
    ? JSON.stringify({ userStatements: ["Choose the storage engine"], workingAssumptions: [], hypotheticals: [], requestedOutput: null, focusedQuestion: "Which storage engine?" })
    : n === 1
      ? JSON.stringify({ checks: [{ uncertainty: "U", discriminatingEvidence: "D", expectedSource: "S", boundedAction: "B", expectedImpact: "high", exitCondition: "E" }] })
      : n === 2
        ? JSON.stringify({ evidence: [], inaccessibleSources: [], coverageLimits: ["no primary source; reasoning only"] })
        : n === 3
          ? JSON.stringify({
              alternatives: [
                { name: "sqlite", userFacingBehavior: "embedded", feasibility: "high", existingConstraints: "single writer", operationalBurden: "low", failureRecovery: "journal", migration: "n/a" },
                { name: "postgres", userFacingBehavior: "server", feasibility: "medium", existingConstraints: "needs deploy", operationalBurden: "medium", failureRecovery: "wal", migration: "dump/restore" },
              ],
              recommendation: "sqlite",
              confidence: "medium",
              reversalConditions: ["write concurrency beyond single-writer limits"],
            })
          : JSON.stringify({
              answer: "Recommend sqlite for the current workload.",
              supportedByEvidence: [],
              strongestSupport: "operational fit",
              consequentialUncertainties: [],
              conditions: [],
              coverageSummary: "reasoning only",
              reviewStatus: "omitted",
              observedFacts: [],
              hypotheses: [],
              userSelections: ["accept sqlite"],
              recommendations: ["revisit if write concurrency grows"],
            });
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 50, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`);
});

async function api(path: string, body?: object, method = body ? "POST" : "GET") {
  const r = await fetch(`${url}/api/v1${path}`, {
    method,
    headers: body ? { cookie: apiCookie, "content-type": "application/json" } : { cookie: apiCookie },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = r.headers.get("set-cookie");
  if (setCookie && !apiCookie) apiCookie = setCookie.split(";")[0]!;
  return [r.status, await r.json().catch(() => null)] as const;
}

beforeAll(async () => {
  await new Promise<void>((r) => provider.listen(0, "127.0.0.1", r));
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
  provider.closeAllConnections();
  provider.close();
  rmSync(base, { recursive: true, force: true });
});

let bootstrapped = false;
async function setupTurn(workScope: "investigate" | "review" | "write" = "investigate") {
  if (!bootstrapped) {
    const [bs] = await api("/bootstrap", { setupSecret: readFileSync(join(base, "data", "setup-secret"), "utf8").trim(), password: "synthetic-owner-password" });
    expect(bs).toBe(201);
    bootstrapped = true;
  }
  const [cs, conn] = await api("/connections", {
    kind: "chat_completions", name: "r08", modelIds: ["fx"], defaultModelId: "fx",
    baseUrl: `http://127.0.0.1:${(provider.address() as { port: number }).port}/p`, apiKey: "x",
  });
  const connectionId = (conn as { connection: { id: string } }).connection.id;
  const [, ch] = await api("/chats", { title: "r08" });
  const chatId = (ch as { chat: { id: string } }).chat.id;
  const [ts, turn] = await api(`/chats/${chatId}/turns`, {
    text: "Choose the storage engine",
    connectionId,
    modelId: "fx",
    workScope,
    idempotencyKey: `r08-${randomBytes(6).toString("hex")}`,
    budget: { maxModelCalls: 8, maxToolReads: 0, maxWallClockMs: 60000 },
  });
  const runId = (turn as { runId: string }).runId;
  let state = "";
  for (let i = 0; i < 400; i++) { await sleep(50); state = (live.db.prepare("SELECT state FROM runs WHERE id=?").get(runId) as { state: string }).state; if (["completed", "partial", "failed"].includes(state)) break; }
  expect(["completed", "partial"]).toContain(state);
  return { chatId, runId };
}

describe("R08 decisions and review inputs", () => {
  it("an accepted decision persists with scope, alternatives, constraints and reversal conditions; a suggestion cannot change it; reversal is explicit and branch-local", async () => {
    const { chatId, runId } = await setupTurn();
    const branchId = (live.db.prepare("SELECT branch_id FROM runs WHERE id=?").get(runId) as { branch_id: string }).branch_id;
    // Explicit acceptance (§F): the USER accepted a decision — recorded with
    // full structure. This is distinct from a suggestion.
    const [ds0, d0] = await api("/decisions", {
      branchId,
      authorizingTurnId: runId,
      selectedOption: "sqlite",
      rationale: "Operational fit for single-owner workload",
      alternatives: [
        { option: "postgres", rationale: "rejected: deploy burden exceeds current need" },
      ],
      constraints: ["single writer", "embedded process"],
      reversalConditions: ["write concurrency beyond single-writer limits"],
      affectedClaims: [],
    });
    if (ds0 !== 201) throw new Error(`decisions POST failed: ${JSON.stringify(d0).slice(0, 300)}`);
    void ds0; void d0;
    const [ds, d] = await api("/decisions", {
      branchId,
      authorizingTurnId: runId,
      selectedOption: "sqlite",
      rationale: "Operational fit for single-owner workload",
      alternatives: [
        { option: "postgres", rationale: "rejected: deploy burden exceeds current need" },
      ],
      constraints: ["single writer", "embedded process"],
      reversalConditions: ["write concurrency beyond single-writer limits"],
      affectedClaims: [],
    });
    expect(ds).toBe(201);
    const decisionId = (d as { decision: { id: string } }).decision.id;
    expect(decisionId).toBeTruthy();
    // The durable row carries the full structure.
    const row = live.db.prepare("SELECT * FROM decisions WHERE id = ?").get(decisionId) as Record<string, unknown>;
    expect(row["selected_option"]).toBe("sqlite");
    expect(JSON.parse(row["alternatives_json"] as string)).toHaveLength(1);
    expect(JSON.parse(row["reversal_conditions_json"] as string)).toContain("write concurrency beyond single-writer limits");
    // A suggestion/clarification turn must NOT change the accepted decision:
    // record a hypothetical exploration on the same branch and verify the
    // decision remains active and unchanged.
    const [qs, q] = await api("/decisions", {
      branchId,
      kind: "suggestion",
      authorizingTurnId: runId,
      selectedOption: "postgres",
      rationale: "What if we needed multi-writer?",
      alternatives: [],
      constraints: [],
      reversalConditions: [],
      affectedClaims: [],
    });
    expect(qs).toBe(201);
    const active = live.db.prepare("SELECT selected_option FROM decisions WHERE id = ? AND superseded_by IS NULL").get(decisionId) as { selected_option: string };
    expect(active.selected_option).toBe("sqlite"); // unchanged by the suggestion
    // Explicit reversal: branch-local, keeps the original record intact.
    const [rs, r] = await api(`/decisions/${decisionId}/reverse`, {
      reason: "write concurrency grew beyond single-writer limits",
      authorizingTurnId: runId,
    });
    expect(rs).toBe(200);
    const reversed = live.db.prepare("SELECT selected_option, superseded_by FROM decisions WHERE id = ?").get(decisionId) as { selected_option: string; superseded_by: string | null };
    expect(reversed.selected_option).toBe("sqlite"); // history preserved
    expect(reversed.superseded_by).toBeTruthy(); // supersession recorded
    // The reversal row exists as the superseding record on the same branch.
    const superseding = live.db.prepare("SELECT id, selected_option, rationale FROM decisions WHERE id = ?").get(reversed.superseded_by) as { id: string; selected_option: string; rationale: string } | undefined;
    expect(superseding).toBeTruthy();
    expect(superseding!.rationale).toContain("single-writer");
    // Fork locality: the decision belongs to ITS branch; the sibling fork
    // (created from the same parent) must not inherit the supersession.
    const headMsg = live.db.prepare("SELECT head_message_id FROM branches WHERE id = ?").get(branchId) as { head_message_id: string | null };
    const [fs, fork] = await api(`/chats/${chatId}/branches`, {
      fromMessageId: headMsg.head_message_id,
      idempotencyKey: `r08-fork-${randomBytes(4).toString("hex")}`,
      mode: "fork",
      title: "r08-fork",
    });
    expect(fs).toBe(201);
    const forkBranchId = ((fork as { branch?: { id: string } }).branch ?? fork).id as string;
    const forkRow = live.db.prepare("SELECT COUNT(*) n FROM decisions WHERE branch_id = ? AND superseded_by IS NULL").get(forkBranchId) as { n: number };
    expect(forkRow.n).toBe(0); // decisions are branch-local, not chat-global
    void decisionId;
  });

  it("stale-base revision conflicts with the actual head (409) and the conflict preserves both revisions", async () => {
    const { chatId } = await setupTurn("write");
    // The Write run publishes a decision-record document.
    let docId: string | null = null;
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      const row = live.db.prepare("SELECT id FROM documents WHERE chat_id = ? ORDER BY created_at DESC").get(chatId) as { id: string } | undefined;
      if (row) { docId = row.id; break; }
    }
    expect(docId).toBeTruthy();
    const doc = live.db.prepare("SELECT current_revision FROM documents WHERE id = ?").get(docId!) as { current_revision: number };
    // Re-read the current revision, then submit against a STALE base.
    const [r1] = await api(`/documents/${docId}/revisions`, {
      baseRevision: doc.current_revision,
      author: "user",
      sections: [{ id: "s1", title: "Decision", text: "Chosen sqlite after review." }],
      editRecords: [],
      changeSummary: "editorial touch",
    });
    expect(r1).toBeTruthy();
    // A second writer using the ORIGINAL base must get an explicit 409.
    const stale = doc.current_revision;
    const [conflictRes, conflictBody] = await api(`/documents/${docId}/revisions`, {
      baseRevision: stale,
      author: "user",
      sections: [{ id: "s1", title: "Decision", text: "Overwritten by a stale writer." }],
      editRecords: [],
      changeSummary: "stale",
    });
    expect(conflictRes).toBe(409);
    expect(((conflictBody as { error?: { details?: { actual?: number } } }).error?.details?.actual) ?? 0).toBeGreaterThan(stale);
    // Both surviving revisions retain their own evidence edges (restore
    // paths covered in review2); the stale submission changed nothing.
    const versions = live.db.prepare("SELECT COUNT(*) n FROM document_versions WHERE document_id = ?").get(docId!) as { n: number };
    expect(versions.n).toBeGreaterThanOrEqual(2);
  });

  it("manual save without editRecords carries the base revision's records forward (Phase 6b)", async () => {
    const { chatId } = await setupTurn("write");
    let docId: string | null = null;
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      const row = live.db.prepare("SELECT id FROM documents WHERE chat_id = ? ORDER BY created_at DESC").get(chatId) as { id: string } | undefined;
      if (row) { docId = row.id; break; }
    }
    expect(docId).toBeTruthy();
    const base = live.db.prepare("SELECT current_revision FROM documents WHERE id = ?").get(docId!) as { current_revision: number };
    const baseRecords = JSON.parse(
      (live.db.prepare("SELECT edit_records_json FROM document_versions WHERE document_id = ? AND revision = ?").get(docId!, base.current_revision) as { edit_records_json: string }).edit_records_json,
    ) as unknown[];
    // Seed a KNOWN non-empty record list on the base revision so the
    // carry-forward is observable regardless of what the Write run produced.
    const seeded = baseRecords.length > 0 ? baseRecords : [{ id: "e1", targetPath: "src/a.ts", requiredChange: "seeded record" }];
    live.db
      .prepare("UPDATE document_versions SET edit_records_json = ? WHERE document_id = ? AND revision = ?")
      .run(JSON.stringify(seeded), docId!, base.current_revision);

    // Manual editorial save: NO editRecords field (the DocumentPanel path).
    const [saveRes] = await api(`/documents/${docId}/revisions`, {
      baseRevision: base.current_revision,
      author: "user",
      sections: [{ id: "s1", title: "Decision", text: "Title polish only." }],
      changeSummary: "editorial polish",
    });
    expect([200, 201]).toContain(saveRes);

    const carried = JSON.parse(
      (live.db.prepare("SELECT edit_records_json FROM document_versions WHERE document_id = ? AND revision = ?").get(docId!, base.current_revision + 1) as { edit_records_json: string }).edit_records_json,
    ) as unknown[];
    // The new revision RETAINS the structured records — the old `?? []`
    // default emptied them on every manual save (reviewer §5.3).
    expect(carried).toEqual(seeded);

    // An EXPLICIT empty array is an intentional removal and is honored.
    const [delRes] = await api(`/documents/${docId}/revisions`, {
      baseRevision: base.current_revision + 1,
      author: "user",
      sections: [{ id: "s1", title: "Decision", text: "Records deliberately cleared." }],
      editRecords: [],
      changeSummary: "clear records",
    });
    expect([200, 201]).toContain(delRes);
    const cleared = JSON.parse(
      (live.db.prepare("SELECT edit_records_json FROM document_versions WHERE document_id = ? AND revision = ?").get(docId!, base.current_revision + 2) as { edit_records_json: string }).edit_records_json,
    ) as unknown[];
    expect(cleared).toEqual([]);
  });

  it("topical decisions supersede only their own topic; unrelated ones coexist (Phase 6c)", async () => {
    const { chatId } = await setupTurn("investigate");
    const chatRow = live.db.prepare("SELECT active_branch_id AS b FROM chats WHERE id = ?").get(chatId) as { b: string };
    const branchId = chatRow.b;
    const runs = live.db.prepare("SELECT id FROM runs WHERE branch_id = ? ORDER BY created_at DESC LIMIT 1").all(branchId) as Array<{ id: string }>;
    expect(runs.length).toBeGreaterThan(0);
    const turnId = runs[0]!.id;

    const create = async (selectedOption: string, rationale: string, topic: string | null) => {
      const body: Record<string, unknown> = {
        branchId,
        authorizingTurnId: turnId,
        selectedOption,
        rationale,
      };
      if (topic != null) body.topic = topic;
      const [status, resp] = await api("/decisions", body);
      expect([200, 201]).toContain(status);
      return resp as { decision?: { id?: string } };
    };

    // Two decisions on DIFFERENT topics (both active).
    const storage = await create("Keep SQLite", "single-writer is sufficient", "storage-engine");
    const concurrency = await create("Use conditional create", "avoid duplicate inserts", "write-concurrency");
    expect(storage.decision?.id).toBeTruthy();
    expect(concurrency.decision?.id).toBeTruthy();

    // Supersede the storage topic only.
    const storageV2 = await create("Move to Postgres", "concurrent writers needed", "storage-engine");
    expect(storageV2.decision?.id).toBeTruthy();

    const active = (id: string) =>
      (live.db.prepare("SELECT superseded_by FROM decisions WHERE id = ?").get(id) as { superseded_by: string | null }).superseded_by;
    // Same topic: superseded by the v2 decision.
    expect(active(storage.decision!.id!)).toBe(storageV2.decision!.id);
    // DIFFERENT topic: untouched.
    expect(active(concurrency.decision!.id!)).toBeNull();
    expect(active(storageV2.decision!.id!)).toBeNull();

    // A legacy topic-less acceptance supersedes branch-wide (H-4 ratified:
    // ALL currently-active rows on the branch, not just the newest single
    // row). The key invariant: a TOPICAL supersession (storageV2 above)
    // left the other topic's row untouched — verified before the legacy
    // accept — and only the legacy branch-wide accept sweeps it.
    const legacy = await create("Ship without feature flag", "scope control", null);
    expect(legacy.decision?.id).toBeTruthy();
    const branchActive = live.db
      .prepare("SELECT id, topic FROM decisions WHERE branch_id = ? AND superseded_by IS NULL ORDER BY created_at")
      .all(branchId) as Array<{ id: string; topic: string | null }>;
    // After the branch-wide sweep, only the legacy row itself is active.
    expect(branchActive).toHaveLength(1);
    expect(branchActive[0]!.id).toBe(legacy.decision!.id);
    // And the swept set includes the other topic's row, superseded by the
    // legacy row (multi-row supersession, not newest-only).
    const swept = live.db
      .prepare("SELECT id FROM decisions WHERE branch_id = ? AND superseded_by = ?")
      .all(branchId, legacy.decision!.id) as Array<{ id: string }>;
    expect(swept.map((r) => r.id)).toContain(concurrency.decision!.id);
  });

  it("H-4: reversal rows carry the original topic; topic-scoped accept supersedes the reversal; GET exposes topic", async () => {
    const { chatId } = await setupTurn("investigate");
    const chatRow = live.db.prepare("SELECT active_branch_id AS b FROM chats WHERE id = ?").get(chatId) as { b: string };
    const branchId = chatRow.b;
    const turnId = (live.db.prepare("SELECT id FROM runs WHERE branch_id = ? ORDER BY created_at DESC LIMIT 1").get(branchId) as { id: string }).id;

    // Topic-scoped accept.
    const [s1, v1] = await api("/decisions", { branchId, authorizingTurnId: turnId, selectedOption: "A", rationale: "initial", topic: "cache" });
    expect(s1).toBe(201);
    const decId = (v1 as { decision: { id: string } }).decision.id;

    // Reverse it — the reversal row must inherit "cache".
    const [rs, rev] = await api(`/decisions/${decId}/reverse`, { authorizingTurnId: turnId, reason: "regression found" });
    expect(rs).toBe(200);
    const revId = (rev as { decision: { id: string } }).decision.id;
    const revRow = live.db.prepare("SELECT topic, superseded_by FROM decisions WHERE id = ?").get(revId) as { topic: string | null; superseded_by: string | null };
    expect(revRow.topic).toBe("cache");
    expect(revRow.superseded_by).toBeNull();

    // Re-reverse so the (reversed) row is the active one, then a topic
    // accept supersedes it. (Reversing the reversal restores an accepted
    // row carrying the same topic.)
    const [rs2, rev2] = await api(`/decisions/${revId}/reverse`, { authorizingTurnId: turnId, reason: "re-accept" });
    expect(rs2).toBe(200);
    void rev2;

    // New topic accept: supersedes the current active "cache" row.
    const [s2, v2] = await api("/decisions", { branchId, authorizingTurnId: turnId, selectedOption: "B", rationale: "supersede", topic: "cache" });
    expect(s2).toBe(201);
    const superseded = live.db
      .prepare("SELECT id, topic FROM decisions WHERE branch_id = ? AND topic = 'cache' AND superseded_by = ?")
      .all(branchId, (v2 as { decision: { id: string } }).decision.id) as Array<{ id: string; topic: string }>;
    expect(superseded.length).toBeGreaterThanOrEqual(1);
    expect(superseded.every((r) => r.topic === "cache")).toBe(true);

    // GET DTO exposes topic.
    const [, list] = await api(`/decisions?branchId=${branchId}`);
    const rows = (list as { decisions: Array<{ id: string; topic: string | null }> }).decisions;
    expect(rows.find((r) => r.id === decId)?.topic).toBe("cache");
  });

  it("H-4: a topic-less accept supersedes ALL active decisions on the branch (multi-row)", async () => {
    const { chatId } = await setupTurn("investigate");
    const chatRow = live.db.prepare("SELECT active_branch_id AS b FROM chats WHERE id = ?").get(chatId) as { b: string };
    const branchId = chatRow.b;
    const turnId = (live.db.prepare("SELECT id FROM runs WHERE branch_id = ? ORDER BY created_at DESC LIMIT 1").get(branchId) as { id: string }).id;

    // Two separate topical decisions, both active.
    const [sa, va] = await api("/decisions", { branchId, authorizingTurnId: turnId, selectedOption: "A", rationale: "a", topic: "alpha" });
    const [sb, vb] = await api("/decisions", { branchId, authorizingTurnId: turnId, selectedOption: "B", rationale: "b", topic: "beta" });
    expect(sa).toBe(201);
    expect(sb).toBe(201);
    const aId = (va as { decision: { id: string } }).decision.id;
    const bId = (vb as { decision: { id: string } }).decision.id;
    // Different topics coexist: neither supersedes the other.
    expect((live.db.prepare("SELECT superseded_by FROM decisions WHERE id = ?").get(aId) as { superseded_by: string | null }).superseded_by).toBeNull();
    expect((live.db.prepare("SELECT superseded_by FROM decisions WHERE id = ?").get(bId) as { superseded_by: string | null }).superseded_by).toBeNull();

    // topic-less accept: branch-wide supersession of ALL active rows.
    const [sw, vw] = await api("/decisions", { branchId, authorizingTurnId: turnId, selectedOption: "WIDE", rationale: "branch-wide" });
    expect(sw).toBe(201);
    const wideId = (vw as { decision: { id: string; supersededIds?: string[] } }).decision;
    const nowSuperseded = live.db
      .prepare("SELECT id FROM decisions WHERE branch_id = ? AND superseded_by = ?")
      .all(branchId, wideId.id) as Array<{ id: string }>;
    expect(nowSuperseded.length).toBeGreaterThanOrEqual(2);
    const ids = nowSuperseded.map((r) => r.id);
    expect(ids).toContain(aId);
    expect(ids).toContain(bId);
  });
});
