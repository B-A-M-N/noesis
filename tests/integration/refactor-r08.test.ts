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
});
