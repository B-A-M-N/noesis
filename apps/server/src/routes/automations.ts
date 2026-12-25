/** Automations HTTP surface: operator CRUD over schedules plus history.
 * All state-changing routes are owner-scoped (the global session gate plus
 * per-row user_id checks). Enqueueing runs happens inside the scheduler
 * tick in the worker, never from a browser request. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { ServerContext } from "../context.js";
import { badRequest, notFound, validate } from "./http.js";
import {
  createSchedule,
  getSchedule,
  listJobsFor,
  updateSchedule,
  deleteSchedule,
  listRunHistory,
  type ScheduledJobRow,
} from "../automations/scheduler.js";

const CronSchema = z.string().min(9).max(100);

const ScheduleCreate = z.object({
  name: z.string().min(1).max(200),
  cron: CronSchema,
  timezone: z.string().min(1).max(64),
  startAt: z.string().datetime().nullable().optional(),
  expireAt: z.string().datetime().nullable().optional(),
  overlapPolicy: z.enum(["skip", "allow"]).optional(),
  maxDurationMs: z.number().int().positive().nullable().optional(),
  chatId: z.string().min(1).nullable().optional(),
  /** Frozen turn input executed per occurrence: prompt, model binding and
   * authorization boundaries are captured here at creation time. */
  frozenInput: z.object({
    text: z.string().min(1).max(100_000),
    detail: z.enum(["adaptive", "brief", "standard", "comprehensive"]).optional(),
    workScope: z.enum(["chat", "investigate", "review", "write"]).optional(),
    effort: z.string().max(20).optional(),
  }),
  maxModelCalls: z.number().int().positive().nullable().optional(),
  maxCostAmount: z.number().int().nonnegative().nullable().optional(),
  maxCostCurrency: z.string().length(3).toUpperCase().nullable().optional(),
});

const ScheduleUpdate = z.object({
  name: z.string().min(1).max(200).optional(),
  cron: CronSchema.optional(),
  timezone: z.string().min(1).max(64).optional(),
  startAt: z.string().datetime().nullable().optional(),
  expireAt: z.string().datetime().nullable().optional(),
  enabled: z.boolean().optional(),
  overlapPolicy: z.enum(["skip", "allow"]).optional(),
  maxDurationMs: z.number().int().positive().nullable().optional(),
  frozenInput: z
    .object({
      text: z.string().min(1).max(100_000),
      detail: z.enum(["adaptive", "brief", "standard", "comprehensive"]).optional(),
      workScope: z.enum(["chat", "investigate", "review", "write"]).optional(),
      effort: z.string().max(20).optional(),
    })
    .optional(),
});

/** Public view: no frozen input internals (can embed source refs and ids
 * the UI has no need to see back). */
function publicJob(job: ScheduledJobRow): Record<string, unknown> {
  return {
    id: job.id,
    name: job.name,
    enabled: job.enabled === 1,
    cron: job.cron,
    timezone: job.timezone,
    startAt: job.start_at,
    expireAt: job.expire_at,
    overlapPolicy: job.overlap_policy,
    maxDurationMs: job.max_duration_ms,
    chatId: job.chat_id,
    maxModelCalls: job.max_model_calls,
    maxCostAmount: job.max_cost_amount,
    maxCostCurrency: job.max_cost_currency,
    nextRunAt: job.next_run_at,
    lastRunAt: job.last_run_at,
    createdAt: job.created_at,
    updatedAt: job.updated_at,
  };
}

export function registerAutomationRoutes(
  app: FastifyInstance,
  ctx: Pick<ServerContext, "db">,
  currentUser: (request: FastifyRequest) => string,
): void {
  app.get("/api/v1/automations", async (request) => {
    const userId = currentUser(request);
    return { schedules: listJobsFor({ db: ctx.db }, userId).map(publicJob) };
  });

  app.post("/api/v1/automations", async (request, reply) => {
    const body = validate(ScheduleCreate, request.body, reply);
    if (!body) return;
    const result = createSchedule({ db: ctx.db }, {
      userId: currentUser(request),
      name: body.name,
      cron: body.cron,
      timezone: body.timezone,
      startAt: body.startAt ?? null,
      expireAt: body.expireAt ?? null,
      overlapPolicy: body.overlapPolicy,
      maxDurationMs: body.maxDurationMs ?? null,
      chatId: body.chatId ?? null,
      frozenInput: body.frozenInput,
      maxModelCalls: body.maxModelCalls ?? null,
      maxCostAmount: body.maxCostAmount ?? null,
      maxCostCurrency: body.maxCostCurrency ?? null,
    });
    if (!result.ok) return badRequest(reply, result.error);
    return reply.code(201).send({ schedule: publicJob(result.job) });
  });

  app.patch("/api/v1/automations/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(ScheduleUpdate, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const existing = getSchedule({ db: ctx.db }, id);
    if (!existing || existing.user_id !== userId) return notFound(reply, "Schedule not found");
    const result = updateSchedule({ db: ctx.db }, id, userId, {
      name: body.name,
      cron: body.cron,
      timezone: body.timezone,
      startAt: body.startAt,
      expireAt: body.expireAt,
      enabled: body.enabled,
      overlapPolicy: body.overlapPolicy,
      maxDurationMs: body.maxDurationMs,
      frozenInput: body.frozenInput,
    });
    if (!result.ok) return badRequest(reply, result.error);
    return { schedule: publicJob(getSchedule({ db: ctx.db }, id)!) };
  });

  app.delete("/api/v1/automations/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const userId = currentUser(request);
    if (!deleteSchedule({ db: ctx.db }, id, userId)) return notFound(reply, "Schedule not found");
    return { ok: true };
  });

  app.get("/api/v1/automations/:id/history", async (request, reply) => {
    const { id } = request.params as { id: string };
    const userId = currentUser(request);
    const existing = getSchedule({ db: ctx.db }, id);
    if (!existing || existing.user_id !== userId) return notFound(reply, "Schedule not found");
    const runs = listRunHistory({ db: ctx.db }, id);
    return {
      runs: runs.map((r) => ({
        id: r.id,
        scheduledFor: r.scheduled_for,
        state: r.state,
        runId: r.run_id,
        startedAt: r.started_at,
        finishedAt: r.finished_at,
        error: r.error,
      })),
    };
  });
}
