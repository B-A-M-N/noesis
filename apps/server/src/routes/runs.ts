import type { FastifyInstance } from "fastify";
import { RunActionRequest, AcceptedBehavioralPolicy } from "@noesis/contracts";
import { verifyAcceptedPolicy } from "@noesis/runtime";
import { validate, notFound, conflict, unprocessable } from "./http.js";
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
  // §behavioral: the accepted policy snapshot — which profile governed the
  // run, whether the user selected it, and the composed module list. Read
  // from the frozen input; absent (null) on legacy runs.
  const frozen = parseJson(run.frozen_input_json, null) as Record<string, unknown> | null;
  const policy = frozen && typeof frozen === "object" && "behavioralPolicy" in frozen
    ? frozen["behavioralPolicy"]
    : null;
  view["behavioralPolicy"] = policy ?? null;
  // Review P1 (acceptance audit): surface the integrity/drift verdict in run
  // metadata. Integrity is the execution-boundary gate (a tampered snapshot
  // never ran); registry drift is INFORMATIONAL — a legitimate module
  // definition change does not invalidate an intact frozen snapshot.
  const parsedPolicy = policy ? AcceptedBehavioralPolicy.safeParse(policy) : null;
  if (parsedPolicy?.success) {
    const verification = verifyAcceptedPolicy(parsedPolicy.data);
    view["behavioralPolicyVerification"] = {
      intact: verification.intact,
      tampered: verification.tampered,
      tamperedStage: verification.tamperedStage,
      registryDrift: verification.registryDrift,
    };
  } else if (policy) {
    view["behavioralPolicyVerification"] = { intact: false, tampered: "base", tamperedStage: null, registryDrift: false, structurallyInvalid: true };
  }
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
  const close = () => { closed = true; };
  request.raw.on("close", close);

  const sendFrame = (seq: number, type: string, at: string, payload: unknown): void => {
    reply.raw.write(`id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify({ seq, type, at, payload })}\n\n`);
  };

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
      for (const e of events) sendFrame(e.seq, e.type, e.at, JSON.parse(e.payload_json));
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

  let polls = 0;
  // Serialized polling: overlapping async flush() calls (setInterval with a
  // long replay in flight) could write the same page twice — sendFrame has
  // no idempotency once two cursors advance independently. Each next tick
  // is scheduled only after the previous flush finishes.
  let timer: NodeJS.Timeout | null = null;
  const scheduleNext = (): void => {
    if (closed) return;
    timer = setTimeout(scheduleTick, 250);
  };
  const scheduleTick = async (): Promise<void> => {
    try {
      if (closed) return;
      await flush();
      if (closed) return;
      current = runRow();
      if (!current || TERMINAL_STATES.has(current.state)) {
        // Final flush catches events appended after the last poll.
        await flush();
        reply.raw.end();
        return;
      }
      polls += 1;
      if (polls % 15 === 0) reply.raw.write(`: keepalive\n\n`);
      if (polls > 7200) { reply.raw.end(); return; }
      scheduleNext();
    } catch {
      reply.raw.end();
    }
  };
  void scheduleTick();

  request.raw.on("close", () => {
    closed = true;
    if (timer) { clearTimeout(timer); timer = null; }
  });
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
