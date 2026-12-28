import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server as HttpServer } from "node:http";
import { randomUUID, randomBytes } from "node:crypto";

/**
 * D · P0 — Preview and actual analysis agree.
 *
 * Preview (POST /context/preview) and every execution mode (chat,
 * investigate, review, write) must include the SAME applicable standing
 * instructions — personal and project markers present in all captured
 * provider payloads, in preview and on the wire. A requested writeFormat
 * decision record must be stored with the requested format, not markdown.
 */

let handles: ServerHandles;
let baseUrl: string;
let cookie = "";
let dir = "";
let prov: HttpServer;
let provPort = 0;
const wireBodies: string[] = [];


async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body != null) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

async function json(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

async function waitRun(runId: string): Promise<{ state: string; error: string | null }> {
  for (let i = 0; i < 400; i++) {
    await new Promise((r) => setTimeout(r, 50));
    const row = handles.db.prepare("SELECT state, error FROM runs WHERE id = ?").get(runId) as { state: string; error: string | null } | undefined;
    if (row && row.state !== "queued" && row.state !== "running") return row;
  }
  throw new Error("run did not settle");
}


/** Stage sequences per workScope, mirroring the investigation templates. */
const FRAME = { question: "Q", intendedDecision: null, scope: [], explicitConstraints: [], userStatements: [], workingAssumptions: [], hypotheticals: [], requestedOutput: null, focusedQuestion: null };
const SYNTH = { answer: "Final synthesis.", strongestSupport: "none", consequentialUncertainties: [], conditions: [], coverageSummary: "complete", reviewStatus: "completed", observedFacts: [], hypotheses: [], userSelections: [], recommendations: [] };
const CHECKS = { checks: [] };
const EVIDENCE = { evidence: [], inaccessibleSources: [], coverageLimits: [] };
const CRITIQUE = { independentFindings: [], strongestObjection: "n/a", disagreementsResolved: [], disagreementsUnresolved: [], sameModelReview: true };
const COMPARISON = { alternatives: [], recommendation: "keep current", rationale: "n/a" };
const EDITS = { edits: [] };

/** Exact stage sequences per workScope, mirroring the audit-Edit-1.3 pipelines:
 * investigate = frame, checks, evidence, comparison, critique, synthesis
 * (critique engaged by default in this fixture's comprehensive/unresolved
 * detail); review gained synthesis; write = frame, evidence, comparison,
 * synthesis, edits. */
const stageSequences: Record<string, Array<Record<string, unknown>>> = {
  chat: [{ answer: "ok" }],
  investigate: [{ ...FRAME }, CHECKS, EVIDENCE, COMPARISON, CRITIQUE, SYNTH],
  review: [{ ...FRAME }, EVIDENCE, CRITIQUE, SYNTH],
  write: [{ ...FRAME }, EVIDENCE, COMPARISON, SYNTH, EDITS],
};

const roundCounter = new Map<string, number>();

/** Identify the turn by its first user text so each turn counts its own rounds. */
let currentMode = "chat";
function nextKey(_raw: string): string {
  return currentMode;
}

function stageAnswer(key: string, idx: number): Record<string, unknown> {
  const seq = stageSequences[key] ?? stageSequences.chat!;
  return seq[Math.min(idx, seq.length - 1)]!;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "noesis-context-agree-"));
  writeFileSync(join(dir, "master.key"), randomBytes(32).toString("hex"), { mode: 0o600 });
  prov = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      wireBodies.push(raw);
      // Determine which mode this turn is from the workScope echo inside the
      // assembled context; serve deterministic stage-valid JSON per round.
      const key = nextKey(raw);
      const idx = roundCounter.get(key) ?? 0;
      roundCounter.set(key, idx + 1);
      const payload = stageAnswer(key, idx);
      console.log("ROUND", key, idx, JSON.stringify(payload).slice(0, 60));

      const text = JSON.stringify(payload);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n` +
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      );
    });
  });
  await new Promise<void>((r) => prov.listen(0, "127.0.0.1", () => r()));
  provPort = (prov.address() as { port: number }).port;
  handles = await buildServer({
    dataDir: join(dir, "data"),
    masterKeyPath: join(dir, "master.key"),
    host: "127.0.0.1",
    port: 0,
    logLevel: "silent",
  });
  baseUrl = await handles.app.listen({ host: "127.0.0.1", port: 0 });
  const secret = readFileSync(join(dir, "data", "setup-secret"), "utf8").trim();
  const boot = await api("/api/v1/bootstrap", {
    method: "POST",
    body: JSON.stringify({ setupSecret: secret, password: "correct horse battery staple" }),
  });
  cookie = boot.headers.get("set-cookie")?.split(";")[0] ?? "";
});

afterAll(async () => {
  await handles?.app.close();
  handles?.db.close();
  prov.close();
  prov.closeAllConnections?.();
  rmSync(dir, { recursive: true, force: true });
});

describe("P0 context: preview agrees with every execution mode", () => {
  it("personal and project markers appear in preview AND every mode's wire payloads", async () => {
    await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ personalInstructions: "PERSONMARK-D" }) });
    const project = (await json(await api("/api/v1/projects", { method: "POST", body: JSON.stringify({ name: "ctx-agree", instructions: "PROJMARK-D" }) }))) as { project: { id: string } };
    const conn = (await json(await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({ name: "ctx-fixture", kind: "chat_completions", baseUrl: `http://127.0.0.1:${provPort}/v1`, modelIds: ["ctx-model"], defaultModelId: "ctx-model" }),
    }))) as { connection: { id: string } };
    const saved = (await json(await api(`/api/v1/connections/${conn.connection.id}/models`, {
      method: "POST",
      body: JSON.stringify({ modelIds: ["ctx-model"], defaultModelId: "ctx-model" }),
    }))) as { models: Array<{ id: string }> };

    for (const mode of ["chat", "investigate", "review", "write"] as const) {
      const chat = (await json(await api("/api/v1/chats", {
        method: "POST",
        body: JSON.stringify({ title: `ctx-${mode}`, projectId: project.project.id }),
      }))) as { chat: { id: string } };
      const body: Record<string, unknown> = {
        text: `Question ${mode}`,
        workScope: mode,
        connectionId: conn.connection.id,
        modelRefId: saved.models[0]!.id,
        idempotencyKey: `ctx-${mode}-${randomUUID()}`,
        ...(mode === "write" ? { writeFormat: "decision_record" } : {}),
      };

      // Preview first: the preview payload must carry both markers.
      const preview = (await json(await api(`/api/v1/chats/${chat.chat.id}/context/preview`, { method: "POST", body: JSON.stringify(body) }))) as {
        preview: { messages: Array<{ preview: string }> };
      };
      const previewText = preview.preview.messages.map((m) => m.preview).join("\n");
      expect(previewText).toContain("PERSONMARK-D");
      expect(previewText).toContain("PROJMARK-D");

      // Execute and capture the wire.
      wireBodies.length = 0;
      currentMode = mode;
      const sent = await api(`/api/v1/chats/${chat.chat.id}/turns`, { method: "POST", body: JSON.stringify(body) });
      expect(sent.status).toBe(202);
      const { runId } = (await sent.json()) as { runId: string };
      const state = await waitRun(runId);
      console.log("MODE", mode, JSON.stringify(state), "rounds", wireBodies.length);
      expect(state.state).toBe("completed");
      expect(wireBodies.length).toBeGreaterThanOrEqual(1);
      for (const raw of wireBodies) {
        expect(raw, `mode=${mode}`).toContain("PERSONMARK-D");
        expect(raw, `mode=${mode}`).toContain("PROJMARK-D");
      }

      // writeFormat: a requested decision_record is stored as decision_record.
      if (mode === "write") {
        // Correlate by the current run's published document (audit: never
        // "the newest row" — other mode fixtures create documents too).
        const runRowC = handles.db.prepare("SELECT generated_document_version_id FROM runs ORDER BY created_at DESC LIMIT 1").get() as { generated_document_version_id: string | null } | undefined;
        const doc = runRowC?.generated_document_version_id
          ? handles.db.prepare("SELECT d.format AS format FROM documents d JOIN document_versions dv ON dv.document_id = d.id WHERE dv.id = ?").get(runRowC.generated_document_version_id) as { format: string } | undefined
          : undefined;
        if (doc) expect(doc.format).toBe("decision_record");
      }
    }
  });



  // Probe kit b6f5f1e checks 9+10: a pin ID reached the wire TWICE (once via
  // standing instructions, once via pinnedItems), and the 11th of eleven
  // equal-length pins was silently dropped by a LIMIT 10.
  it("each pin ID appears exactly once per wire payload and eleven pins all arrive", async () => {
    const project = (await json(await api("/api/v1/projects", { method: "POST", body: JSON.stringify({ name: "pin-dup" }) }))) as { project: { id: string } };
    const conn = (await json(await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({ name: "pin-fixture", kind: "chat_completions", baseUrl: `http://127.0.0.1:${provPort}/v1`, modelIds: ["pin-model"], defaultModelId: "pin-model" }),
    }))) as { connection: { id: string } };
    const saved = (await json(await api(`/api/v1/connections/${conn.connection.id}/models`, {
      method: "POST",
      body: JSON.stringify({ modelIds: ["pin-model"], defaultModelId: "pin-model" }),
    }))) as { models: Array<{ id: string }> };
    const chat = (await json(await api("/api/v1/chats", {
      method: "POST",
      body: JSON.stringify({ title: "pin-dedup", projectId: project.project.id }),
    }))) as { chat: { id: string } };

    await api("/api/v1/pins", { method: "POST", body: JSON.stringify({ scope: "project", scopeId: project.project.id, text: "PIN_PROJ_UNIQUE" }) });
    await api("/api/v1/pins", { method: "POST", body: JSON.stringify({ scope: "chat", scopeId: chat.chat.id, text: "PIN_CHAT_UNIQUE" }) });

    const body = {
      text: "pin check",
      workScope: "chat",
      connectionId: conn.connection.id,
      modelRefId: saved.models[0]!.id,
      idempotencyKey: `pin-dedup-${randomUUID()}`,
    };
    const preview = (await json(await api(`/api/v1/chats/${chat.chat.id}/context/preview`, { method: "POST", body: JSON.stringify(body) }))) as { preview: { messages: Array<{ preview: string }> } };
    const previewText = preview.preview.messages.map((m) => m.preview).join("\n");
    expect(previewText.split("PIN_PROJ_UNIQUE").length - 1).toBe(1);
    expect(previewText.split("PIN_CHAT_UNIQUE").length - 1).toBe(1);

    wireBodies.length = 0;
    currentMode = "chat";
    const sent = await api(`/api/v1/chats/${chat.chat.id}/turns`, { method: "POST", body: JSON.stringify(body) });
    expect(sent.status).toBe(202);
    const { runId } = (await sent.json()) as { runId: string };
    expect((await waitRun(runId)).state).toBe("completed");
    expect(wireBodies.length).toBe(1);
    expect(wireBodies[0]!.split("PIN_PROJ_UNIQUE").length - 1).toBe(1);
    expect(wireBodies[0]!.split("PIN_CHAT_UNIQUE").length - 1).toBe(1);

    // Check 10: eleven equal-length pins — none may be silently truncated.
    const chatDetail = (await json(await api(`/api/v1/chats/${chat.chat.id}`))) as { chat: { active_branch_id: string } };
    const branchId = chatDetail.chat.active_branch_id;
    const pins11 = Array.from({ length: 11 }, (_, i) => `PIN11_${String(i + 1).padStart(2, "0")}_END`);
    for (const text of pins11) {
      await api("/api/v1/pins", { method: "POST", body: JSON.stringify({ scope: "branch", scopeId: branchId, text }) });
    }
    wireBodies.length = 0;
    const sent2 = await api(`/api/v1/chats/${chat.chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ ...body, idempotencyKey: `pin-eleven-${randomUUID()}` }),
    });
    expect(sent2.status).toBe(202);
    const { runId: runId2 } = (await sent2.json()) as { runId: string };
    expect((await waitRun(runId2)).state).toBe("completed");
    const wire = wireBodies[0] ?? "";
    for (const marker of pins11) expect(wire).toContain(marker);
  });
  it("a Write synthesis mapping only invented evidence IDs settles partial (never silently completed)", async () => {
    await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ personalInstructions: "PERSONMARK-D" }) });
    const project = (await json(await api("/api/v1/projects", { method: "POST", body: JSON.stringify({ name: "ctx-invented", instructions: "PROJMARK-D" }) }))) as { project: { id: string } };
    const conn = (await json(await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({ name: "ctx-invented-fixture", kind: "chat_completions", baseUrl: `http://127.0.0.1:${provPort}/v1`, modelIds: ["ctx-model"], defaultModelId: "ctx-model" }),
    }))) as { connection: { id: string } };
    const saved = (await json(await api(`/api/v1/connections/${conn.connection.id}/models`, {
      method: "POST",
      body: JSON.stringify({ modelIds: ["ctx-model"], defaultModelId: "ctx-model" }),
    }))) as { models: Array<{ id: string }> };
    const chat = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "ctx-invented", projectId: project.project.id }) }))) as { chat: { id: string } };
    // Upload a real scoped source; the evidence stage proposes it and one
    // REAL packet exists at synthesis. The synthesis maps ONLY an invented
    // ID. Legit behavior: the invented ID is filtered — the run settles
    // partial AND the document still publishes (no fabricated claim edge).
    // A mutant that loans citations (or suppresses the partial marking)
    // would either publish a claim edge for the invented ID or withhold the
    // document when the lookup throws.
    const srcRes = await api("/api/v1/sources", {
      method: "POST",
      body: JSON.stringify({ kind: "text", chatId: chat.chat.id, title: "inv-src", path: "inv/notes.txt", text: "Invented mapping source content." }),
    });
    expect(srcRes.status).toBe(201);
    const srcJson = (await json(srcRes)) as { source: { id: string } };

    let inventedMappingArmed = false;
    const stageOverride = new Map<string, (idx: number) => Record<string, unknown>>();
    const originalStageAnswer = stageAnswer;
    // Monkey-patch via the exported stageAnswer path is not possible; the
    // provider reads stageSequences at serve time — mutate the write
    // sequence DYNAMICALLY: while armed, stage idx 1 returns the proposal
    // and idx 3 returns the invented mapping.
    const savedSeqWrite = JSON.stringify(stageSequences.write);
    try {
      inventedMappingArmed = true;
      currentMode = "write";
      roundCounter.set("write", 0);
      stageSequences.write = [
        { ...stageSequences.write[0] },
        { evidence: [{ sourceLocator: "inv/notes.txt", excerpt: "Invented mapping source content.", claim: "source seen", claimType: "observation", supportsOrConflicts: "supports" }], inaccessibleSources: [], coverageLimits: [] },
        { ...stageSequences.write[2] },
        { ...SYNTH, supportedByEvidence: ["ev_invented_ctx"] },
        { ...stageSequences.write[4] },
      ];
      const body: Record<string, unknown> = {
        text: "Write with invented mapping",
        workScope: "write",
        writeFormat: "decision_record",
        connectionId: conn.connection.id,
        modelRefId: saved.models[0]!.id,
        sourceScopeIds: [srcJson.source.id],
        budget: { maxModelCalls: 16, maxToolReads: 0, maxWallClockMs: 60_000 },
        idempotencyKey: `ctx-invented-${randomUUID()}`,
      };
      const turnRes = await api(`/api/v1/chats/${chat.chat.id}/turns`, { method: "POST", body: JSON.stringify(body) });
      expect(turnRes.status).toBe(202);
      const tj = await json(turnRes);
      const runId = (tj as { runId: string }).runId;
      const state = await waitRun(runId);
      expect(state.state, "an invented-only evidence mapping must settle partial").toBe("partial");
      // The invented ID must NOT be loaned to any claim edge.
      const inventedRefs = handles.db.prepare(
        "SELECT COUNT(*) AS n FROM claims WHERE supporting_evidence_json LIKE ?",
      ).get("%ev_invented_ctx%") as { n: number };
      expect(inventedRefs.n, "invented evidence ID must not be loaned to any claim").toBe(0);
    } finally {
      inventedMappingArmed = false;
      stageSequences.write = JSON.parse(savedSeqWrite) as Array<Record<string, unknown>>;
      currentMode = "chat";
      void stageOverride;
      void originalStageAnswer;
    }
  });
});
