import type { FastifyInstance } from "fastify";
import { RunActionRequest } from "@noesis/contracts";
import { validate, notFound, conflict, unprocessable } from "./http.js";
import { redactSecrets } from "../storage/vault.js";
import type { Repository } from "../db/repository.js";
import type { ServerContext } from "../context.js";

/** Run routes: authoritative state, SSE event replay and run actions. */
export function registerRunRoutes(app: FastifyInstance, ctx: ServerContext, repo: Repository): void {
app.get("/api/v1/runs/:id", async (request, reply) => {
  const { id } = request.params as { id: string };
  const run = repo.runs.getRun(id);
  if (!run) return notFound(reply, "Run not found");
  return { run: redactSecrets(run) };
});

app.get("/api/v1/runs/:id/events", async (request, reply) => {
  const { id } = request.params as { id: string };
  const run = repo.runs.getRun(id);
  if (!run) return notFound(reply, "Run not found");
  const lastEventIdHeader = request.headers["last-event-id"];
  const lastEventIdQuery = (request.query as { lastEventId?: string }).lastEventId;
  const raw = typeof lastEventIdHeader === "string" ? lastEventIdHeader : lastEventIdQuery;
  const afterSeq = Number.parseInt(raw ?? "0", 10) || 0;

  reply.header("content-type", "text/event-stream; charset=utf-8");
  reply.header("cache-control", "no-cache");
  reply.header("connection", "keep-alive");
  reply.header("x-accel-buffering", "no");

  const TERMINAL_STATES = new Set(["completed", "partial", "failed", "cancelled"]);
  let cursor = afterSeq;
  let closed = false;
  const close = () => { closed = true; };
  request.raw.on("close", close);

  reply.raw.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });

  const sendFrame = (seq: number, type: string, at: string, payload: unknown): void => {
    reply.raw.write(`id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify({ seq, type, at, payload })}\n\n`);
  };

  // Replay stored events from the cursor before streaming live updates.
  const flush = (): number => {
    const events = repo.runs.listEvents(id, cursor);
    for (const e of events) sendFrame(e.seq, e.type, e.at, JSON.parse(e.payload_json));
    if (events.length > 0) cursor = events[events.length - 1]!.seq;
    return events.length;
  };

  flush();

  const runRow = () => repo.runs.getRun(id);
  // Stream live until terminal; already-terminal runs return after replay.
  let current = runRow();
  if (current && TERMINAL_STATES.has(current.state)) {
    reply.raw.write(`retry: 2000\n\n`);
    reply.raw.end();
    return reply;
  }

  let polls = 0;
  const timer = setInterval(() => {
    try {
      if (closed) { clearInterval(timer); return; }
      flush();
      current = runRow();
      if (!current || TERMINAL_STATES.has(current.state)) {
        // Final flush catches events appended after the last poll.
        flush();
        clearInterval(timer);
        reply.raw.end();
        return;
      }
      polls += 1;
      if (polls % 15 === 0) reply.raw.write(`: keepalive\n\n`);
      if (polls > 7200) { clearInterval(timer); reply.raw.end(); }
    } catch {
      clearInterval(timer);
      reply.raw.end();
    }
  }, 250);

  request.raw.on("close", () => clearInterval(timer));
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
    case "pause":
      if (run.state !== "running") return unprocessable(reply, `Cannot pause from ${run.state}`);
      repo.runs.updateRunState(id, "pausing", run.state_version);
      break;
    case "resume":
      if (run.state !== "paused" && run.state !== "pausing") return unprocessable(reply, `Cannot resume from ${run.state}`);
      repo.runs.updateRunState(id, "running", run.state_version);
      ctx.enqueueRun(id);
      break;
    case "steer":
      if (!body.steerText) return unprocessable(reply, "steerText required");
      repo.runs.appendEventAuto(id, "activity", { summary: `Steering: ${body.steerText}` });
      ctx.db.prepare("UPDATE steps SET status = 'invalidated' WHERE run_id = ? AND status = 'pending'").run(id);
      break;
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
  return { run: redactSecrets(repo.runs.getRun(id)) };
});

}
