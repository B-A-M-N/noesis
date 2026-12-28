import type { FastifyInstance } from "fastify";
import { RunActionRequest } from "@noesis/contracts";
import { projectRunBehavioralPolicy } from "../runs/behavioral-view.js";
import { validate, notFound, conflict, unprocessable } from "./http.js";
import { writeSseFrame, MAX_SSE_TICKS } from "./sse-write.js";
import { redactSecrets } from "../storage/vault.js";
import type { Repository } from "../db/repository.js";
import type { ServerContext } from "../context.js";

/** Run routes: authoritative state, SSE event replay and run actions. */
export function registerRunRoutes(app: FastifyInstance, ctx: ServerContext, repo: Repository): void {
/**
 * The ONE RunView mapper (F): camelCase fields matching the shared schema,
 * parsed budget/consumption, numeric stateVersion, allowlisted public fields
 * only — frozen prompt data and internal lease fields never leave the server.
 */
function toRunView(runIn: unknown): Record<string, unknown> {
  const run = runIn as Record<string, unknown>;
  const parseJson = (v: unknown, fallback: unknown): unknown => {
    try {
      return typeof v === "string" ? JSON.parse(v) : (v ?? fallback);
    } catch {
      return fallback;
    }
  };
  const view: Record<string, unknown> = {
    id: run.id,
    chatId: run.chat_id,
    branchId: run.branch_id,
    parentMessageId: run.parent_message_id,
    state: run.state,
    stateVersion: run.state_version,
    workScope: run.work_scope,
    connectionId: run.connection_id,
    modelId: run.model_id,
    budget: parseJson(run.budget_json, {}),
    consumed: parseJson(run.consumed_json, {}),
    error: run.error ?? null,
    createdAt: run.created_at,
    startedAt: run.started_at,
    finishedAt: run.finished_at,
    assistantMessageId: run.assistant_message_id,
    parentRunId: run.parent_run_id,
    rootRunId: run.root_run_id,
    objective: run.objective ?? null,
    resultExcerpt: run.result_excerpt ?? null,
  };
  // §behavioral: accepted snapshot + integrity/drift verdicts, projected by
  // the shared helper so this view and the binding-scoped Aviarchy detail
  // can never drift apart.
  Object.assign(view, projectRunBehavioralPolicy(run));
  return view;
}

app.get("/api/v1/runs/:id", async (request, reply) => {
  const { id } = request.params as { id: string };
  const run = repo.runs.getRun(id);
  if (!run) return notFound(reply, "Run not found");
  return { run: toRunView(redactSecrets(run)) };
});

app.get("/api/v1/runs/:id/events", async (request, reply) => {
  const { id } = request.params as { id: string };
  const run = repo.runs.getRun(id);
  if (!run) return notFound(reply, "Run not found");
  const lastEventIdHeader = request.headers["last-event-id"];
  const lastEventIdQuery = (request.query as { lastEventId?: string }).lastEventId;
  const raw = typeof lastEventIdHeader === "string" ? lastEventIdHeader : lastEventIdQuery;
  const afterSeq = Number.parseInt(raw ?? "0", 10) || 0;

  // Take over the raw response BEFORE writing headers: without hijack(),
  // Fastify still considers this reply pending and can try to finalize it
  // after the handler returns. x-accel-buffering rides in writeHead —
  // header() values set earlier were discarded by the raw writeHead call.
  reply.hijack();
  reply.raw.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });

  const TERMINAL_STATES = new Set(["completed", "partial", "failed", "cancelled"]);
  let cursor = afterSeq;
  let closed = false;
  let finish: (() => void) | null = null;
  const close = () => { closed = true; finish?.(); };
  request.raw.on("close", close);

  // H-2: backpressure-safe frame writes via the shared helper — the replay
  // loop awaits drain instead of fire-and-forget writes, and no listeners
  // accumulate across frames.
  const sendFrame = (seq: number, type: string, at: string, payload: unknown): Promise<void> =>
    writeSseFrame(reply.raw, request.raw, () => closed, seq, type, at, payload);

  // Replay stored events from the cursor before streaming live updates.
  // A terminal run can hold thousands of events; one bounded page per poll
  // made a 3,000-event replay need seven separate connections. Drain ALL
  // pending pages in sequence before closing, respecting write backpressure
  // and disconnects, so one connection delivers the complete replay.
  const flush = async (): Promise<number> => {
    let count = 0;
    for (;;) {
      if (closed) break;
      const events = repo.runs.listEvents(id, cursor);
      if (events.length === 0) break;
      for (const e of events) await sendFrame(e.seq, e.type, e.at, JSON.parse(e.payload_json));
      cursor = events[events.length - 1]!.seq;
      count += events.length;
      // Yield between pages so the socket can flush and a disconnect is
      // observed rather than drowning the stream.
      if (events.length >= 500) await new Promise((r) => setImmediate(r));
    }
    return count;
  };

  await flush();

  const runRow = () => repo.runs.getRun(id);
  // Stream live until terminal; already-terminal runs return after replay.
  let current = runRow();
  if (current && TERMINAL_STATES.has(current.state)) {
    reply.raw.write(`retry: 2000\n\n`);
    reply.raw.end();
    return reply;
  }

  // Event-driven streaming (audit Perf-4): the bus notification flushes
  // immediately after each commit; the 5s timer is only a keepalive/safety
  // net (state transitions that append no event, or a missed wake). This
  // replaces the former unconditional 250 ms SQLite poll (~8 queries/sec
  // per stream) and drops live delta latency from ~125 ms to <2 ms.
  let ended = false;
  let ticks = 0;
  let keepalive: NodeJS.Timeout | null = null;
  // H-2: bounded stream lifetime (30 min at 5 s ticks) — a paused run must
  // not hold the socket forever; clients reconnect with Last-Event-ID.
  finish = (): void => {
    if (ended) return;
    ended = true;
    unsubscribe?.();
    if (keepalive != null) clearInterval(keepalive);
    reply.raw.end();
  };
  let flushing = false;
  let pending = false;
  const onWake = (): void => {
    if (closed || ended || flushing) {
      pending = flushing;
      return;
    }
    flushing = true;
    void (async () => {
      try {
        await flush();
        current = runRow();
        if (!current || TERMINAL_STATES.has(current.state)) await flush();
      } catch {
        finish();
        return;
      }
      flushing = false;
      if (pending && !closed && !ended) {
        pending = false;
        onWake();
        return;
      }
      current = runRow();
      if (closed || ended) return;
      if (!current || TERMINAL_STATES.has(current.state)) {
        // Final flush catches events appended after the last wake.
        await flush().catch(() => {});
        finish();
      }
    })();
  };
  const unsubscribe = repo.runs.eventBus.subscribe(id, onWake);
  // Recurring fallback (audit round-3): a one-shot timer re-armed nothing,
  // so a single missed wake idled the stream forever. Every 5 s this both
  // re-checks state (catching missed/cross-process wakes — the bus is
  // in-process only) and emits a real SSE keepalive comment so proxies do
  // not reap an idle stream.
  keepalive = setInterval(() => {
    // Fix 4 (audit): a destroyed/ended socket ends the stream instead of
    // letting the write throw on every tick.
    if (closed || ended || reply.raw.destroyed || reply.raw.writableEnded) {
      finish();
      return;
    }
    ticks += 1;
    if (ticks >= MAX_SSE_TICKS) {
      finish();
      return;
    }
    try {
      reply.raw.write(": keepalive\n\n");
    } catch {
      finish();
      return;
    }
    onWake();
  }, 5000);
  keepalive.unref?.();
  // Initial check: an already-terminal run (or one that terminates between
  // replay and subscription) must end the stream, not idle on keepalives.
  current = runRow();
  if (!current || TERMINAL_STATES.has(current.state)) {
    await flush();
    finish();
    return reply;
  }

  return reply;
});

app.post("/api/v1/runs/:id/actions", async (request, reply) => {
  const { id } = request.params as { id: string };
  const body = validate(RunActionRequest, request.body, reply);
  if (!body) return;
  const run = repo.runs.getRun(id);
  if (!run) return notFound(reply, "Run not found");
  if (run.state_version !== body.expectedStateVersion) return conflict(reply, "State version mismatch", { expected: body.expectedStateVersion, actual: run.state_version });

  switch (body.action) {
    // §R06 durable run control. A pause command is REQUESTED here and honored
    // at the next safe stage boundary inside the executor, which persists the
    // checkpoint (next stage, consumed budget, active time, command seq)
    // transactionally before releasing the lease and marking the run paused.
    // Steer enqueues a command with a client-supplied dedup ID; the executor
    // applies each command exactly once at the next eligible stage. Resume
    // re-enqueues a paused run after fresh authority checks.
    case "pause": {
      if (run.state !== "running" && run.state !== "queued") {
        return unprocessable(reply, `Run is ${run.state}; only a running or queued run can pause`);
      }
      ctx.db.prepare(
        `INSERT INTO run_control (run_id, paused, next_stage_index, active_elapsed_ms, command_seq, updated_at)
         VALUES (?, 1, 0, 0, 0, ?)
         ON CONFLICT(run_id) DO UPDATE SET paused = 1, updated_at = excluded.updated_at`,
      ).run(id, new Date().toISOString());
      return { ok: true, action: "pause", message: "Pause requested; the run stops at the next safe stage boundary" };
    }
    case "resume": {
      const ctrl = ctx.db.prepare("SELECT * FROM run_control WHERE run_id = ?").get(id) as { paused: number } | undefined;
      if (!ctrl || !ctrl.paused) return unprocessable(reply, "Run is not paused");
      if (run.state !== "paused") return unprocessable(reply, `Run is ${run.state}; only a paused run can resume`);
      // Re-enqueue through the same accepted intent; the worker revalidates
      // lease, connection revision, dependencies and budget on claim.
      ctx.db.prepare("UPDATE run_control SET paused = 0, updated_at = ? WHERE run_id = ?").run(new Date().toISOString(), id);
      ctx.db.prepare("UPDATE runs SET state = 'queued', state_version = state_version + 1 WHERE id = ? AND state = 'paused'").run(id);
      // Immediate wake (matches the Aviarchy resume route): without it the
      // run stalls up to one full 500 ms fallback poll after a resume.
      ctx.enqueueRun?.(id);
      return { ok: true, action: "resume", message: "Run re-queued; it resumes from its checkpoint after fresh authorization" };
    }
    case "steer": {
      if (run.state !== "running" && run.state !== "paused") {
        return unprocessable(reply, `Run is ${run.state}; steering applies to running or paused runs`);
      }
      // The contract carries steerText; the client supplies a command ID via
      // a header so repeated submissions of the same direction deduplicate.
      const text = body.steerText;
      const commandId = (request.headers["x-noesis-command-id"] as string | undefined)?.trim();
      if (!commandId || !text || typeof text !== "string") {
        return unprocessable(reply, "Steer requires steerText and the x-noesis-command-id header; the ID deduplicates repeated submissions");
      }
      const seqRow = ctx.db.prepare("SELECT COALESCE(MAX(seq),0) AS n FROM run_commands WHERE run_id = ?").get(id) as { n: number } | undefined;
      const seq = (seqRow?.n ?? 0) + 1;
      // run_commands.id is a GLOBAL primary key: a bare client command ID
      // collided across runs and the second steer was silently swallowed
      // as a duplicate. Scope the stored key to the run.
      const scopedId = `${id}:${commandId}`;
      try {
        ctx.db.prepare(
          "INSERT INTO run_commands (id, run_id, seq, action, payload_json, applied, created_at) VALUES (?, ?, ?, 'steer', ?, 0, ?)",
        ).run(scopedId, id, seq, JSON.stringify({ text }), new Date().toISOString());
      } catch (err) {
        // Only a true key collision is an idempotent replay; a disk/FK
        // error masquerading as "already accepted" dropped the steer
        // without any record.
        const msg = err instanceof Error ? err.message : "";
        if (msg.includes("UNIQUE") || msg.includes("PRIMARY KEY")) {
          return { ok: true, action: "steer", message: "Command already accepted; it will be applied exactly once" };
        }
        throw err;
      }
      return { ok: true, action: "steer", message: "Direction queued; it applies at the next eligible stage" };
    }
    case "cancel": {
      const res = repo.runs.cancelRunAtomic(id, run.state_version, "cancelled by user");
      if (!res.ok) {
        if (res.reason === "already_terminal") {
          return conflict(reply, "Run already reached a terminal state", { actual: run.state });
        }
        return conflict(reply, "State version mismatch");
      }
      // Abort any in-flight provider stream the worker holds for this run or its children.
      ctx.cancelRun(id);
      const childIds = ctx.db
        .prepare("SELECT id FROM runs WHERE parent_run_id = ? OR root_run_id = ?")
        .all(id, id) as Array<{ id: string }>;
      for (const c of childIds) {
        if (c.id !== id) ctx.cancelRun(c.id);
      }
      break;
    }
    case "extend_budget": {
      if (!body.acknowledged) return unprocessable(reply, "Budget extension requires explicit acknowledgment");
      const consumed = JSON.parse(run.consumed_json) as Record<string, number>;
      const budget = JSON.parse(run.budget_json) as Record<string, number>;
      if (body.budgetExtension?.maxModelCalls != null) budget["maxModelCalls"] = body.budgetExtension.maxModelCalls;
      if (body.budgetExtension?.maxToolReads != null) budget["maxToolReads"] = body.budgetExtension.maxToolReads;
      if (body.budgetExtension?.maxWallClockMs != null) budget["maxWallClockMs"] = body.budgetExtension.maxWallClockMs;
      ctx.db.prepare("UPDATE runs SET budget_json = ?, consumed_json = ? WHERE id = ?").run(JSON.stringify(budget), JSON.stringify(consumed), id);
      break;
    }
    case "select_answer":
      if (!body.selectedMessageId) return unprocessable(reply, "selectedMessageId required");
      repo.conversations.setBranchHead(run.branch_id, body.selectedMessageId);
      repo.conversations.updateChat(run.chat_id, { activeBranchId: run.branch_id });
      break;
  }
  const updated = repo.runs.getRun(id);
  return updated ? { run: toRunView(redactSecrets(updated)) } : { run: null };
});

}
