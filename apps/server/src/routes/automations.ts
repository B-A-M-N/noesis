/** Automations HTTP surface: operator CRUD over schedules plus history.
 * All state-changing routes are owner-scoped (the global session gate plus
 * per-row user_id checks). Enqueueing runs happens inside the scheduler
 * tick in the worker, never from a browser request. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { ServerContext } from "../context.js";
import { badRequest, conflict, notFound, validate } from "./http.js";
import { newId } from "@noesis/sources/util";
import { BehavioralProfileId } from "@noesis/contracts";
import {
  createSchedule,
  getSchedule,
  listJobsFor,
  updateSchedule,
  deleteSchedule,
  listRunHistoryWithChats,
  type ScheduledJobRow,
} from "../automations/scheduler.js";

// @daily is 6 chars — min(9) rejected every alias (P0-4c).
const CronSchema = z.string().min(6).max(100);

const ScheduleCreate = z.object({
  name: z.string().min(1).max(200),
  cron: CronSchema,
  timezone: z.string().min(1).max(64),
  startAt: z.string().datetime().nullable().optional(),
  expireAt: z.string().datetime().nullable().optional(),
  overlapPolicy: z.enum(["skip", "allow"]).optional(),
  maxDurationMs: z.number().int().positive().nullable().optional(),
  chatId: z.string().min(1).nullable().optional(),
  /** Frozen turn input executed per occurrence. Destination binding: the
   * composer's model ref (models.id) is REQUIRED and resolved to
   * (connectionId, modelId) at creation — a schedule with no destination
   * can never execute, so creation refuses one. */
  frozenInput: z.object({
    text: z.string().min(1).max(100_000),
    modelRefId: z.string().min(1),
    detail: z.enum(["adaptive", "brief", "standard", "comprehensive"]).optional(),
    workScope: z.enum(["chat", "investigate", "review", "write"]).optional(),
    /** §behavioral: the schedule's configured profile. Omitted = inherit the
     * owner's CURRENT default at each occurrence's acceptance (review P1-B).
     * The owner setting is never frozen into the schedule — inheritance is
     * resolved per occurrence. */
    behavioralProfile: BehavioralProfileId.optional(),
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
      modelRefId: z.string().min(1).optional(),
      detail: z.enum(["adaptive", "brief", "standard", "comprehensive"]).optional(),
      workScope: z.enum(["chat", "investigate", "review", "write"]).optional(),
      /** §behavioral: same semantics as the create schema. */
      behavioralProfile: BehavioralProfileId.optional(),
    })
    .optional(),
  maxModelCalls: z.number().int().positive().nullable().optional(),
  maxCostAmount: z.number().int().nonnegative().nullable().optional(),
  maxCostCurrency: z.string().min(3).max(8).nullable().optional(),
});

/** The schedule's configuration record (the `scheduled_jobs` config column).
 * This is the schedule's authored CONFIGURATION — prompt text, destination,
 * scope — not a run's accepted-input record; the §A single-decode rule for
 * run rows does not govern it. */
interface ScheduleConfig {
  text?: string;
  connectionId?: string;
  modelId?: string;
  detail?: string;
  workScope?: string;
  /** §behavioral: the schedule's configured profile, if explicitly chosen. */
  behavioralProfile?: string;
}

function scheduleConfig(job: { config_json: string }): ScheduleConfig {
  try {
    const raw = JSON.parse(job.config_json) as unknown;
    if (raw != null && typeof raw === "object" && !Array.isArray(raw)) return raw as ScheduleConfig;
    return {};
  } catch {
    return {};
  }
}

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
    // Destination resolution at acceptance (§A contract): the composer's
    // model ref maps to (connectionId, modelId); the connection must be
    // live. Refusing here is the honest failure — a schedule that cannot
    // execute must never register.
    const modelRow = ctx.db
      .prepare("SELECT connection_id, model_id FROM models WHERE id = ?")
      .get(body.frozenInput.modelRefId) as { connection_id: string; model_id: string } | undefined;
    if (!modelRow) return badRequest(reply, "Unknown model; pick a model from Connections");
    const connection = ctx.db
      .prepare("SELECT enabled, owner_user_id FROM connections WHERE id = ?")
      .get(modelRow.connection_id) as { enabled: number; owner_user_id: string | null } | undefined;
    if (!connection || connection.enabled === 0) return badRequest(reply, "That model's connection is disabled; enable it in Connections first");
    // Owner scoping (P0-4): a connection owned by another operator is as
    // invisible as a missing one — never admit its existence.
    if (connection.owner_user_id != null && connection.owner_user_id !== currentUser(request)) {
      return badRequest(reply, "Unknown model; pick a model from Connections");
    }
    if (body.startAt && body.expireAt && new Date(body.startAt) >= new Date(body.expireAt)) {
      return badRequest(reply, "startAt must be before expireAt");
    }
    // A cap must carry its currency: dispatch refuses to aggregate unlike
    // values, so persisting an amount without one creates a schedule that
    // can never dispatch. Clearing the cap clears both together.
    const capAmount = body.maxCostAmount ?? null;
    const capCurrency = body.maxCostCurrency ?? null;
    if ((capAmount != null) !== (capCurrency != null)) {
      return badRequest(reply, "maxCostAmount and maxCostCurrency must be set or cleared together");
    }
    if (capCurrency != null && !/^[A-Za-z]{3}$/.test(capCurrency)) {
      return badRequest(reply, "maxCostCurrency must be a 3-letter currency code");
    }
    if (body.chatId) {
      // A schedule bound to a chat must reference an existing, non-temporary
      // chat the caller owns — otherwise enqueueOccurrenceRun silently
      // targets nothing.
      // `chats` has no owner_user_id column — single-tenant owner model;
      // chat visibility is enforced by the authenticated session elsewhere.
      // Referencing the nonexistent column made EVERY chat-bound schedule
      // creation throw SqliteError (HTTP 500).
      const chat = ctx.db
        .prepare("SELECT id, temporary FROM chats WHERE id = ?")
        .get(body.chatId) as { id: string; temporary: number } | undefined;
      if (!chat) return badRequest(reply, "Unknown chat");
      if (chat.temporary) return badRequest(reply, "Cannot bind a schedule to a temporary chat");
    }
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
      frozenInput: {
        text: body.frozenInput.text,
        connectionId: modelRow.connection_id,
        modelId: modelRow.model_id,
        detail: body.frozenInput.detail,
        workScope: body.frozenInput.workScope,
        // §behavioral: the schedule's explicit profile choice (undefined =
        // inherit the owner default per occurrence at acceptance).
        behavioralProfile: body.frozenInput.behavioralProfile,
      },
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
    // Same amount/currency pairing invariant as POST (undefined = leave
    // unchanged; clearing one clears both).
    const patchAmount = body.maxCostAmount;
    const patchCurrency = body.maxCostCurrency;
    if (patchAmount !== undefined && patchCurrency !== undefined && (patchAmount != null) !== (patchCurrency != null)) {
      return badRequest(reply, "maxCostAmount and maxCostCurrency must be set or cleared together");
    }
    if (patchCurrency != null && patchCurrency !== null && !/^[A-Za-z]{3}$/.test(patchCurrency)) {
      return badRequest(reply, "maxCostCurrency must be a 3-letter currency code");
    }
    const effectiveAmount = patchAmount === undefined ? existing.max_cost_amount : patchAmount;
    const effectiveCurrency = patchCurrency === undefined ? existing.max_cost_currency : patchCurrency;
    if ((effectiveAmount != null) !== (effectiveCurrency != null)) {
      return badRequest(reply, "Clearing the cost cap also requires clearing maxCostCurrency");
    }
    // P0-4a: PATCH must MERGE the config, never overwrite it — a naive
    // `frozenInput: body.frozenInput` wiped the stored connectionId/modelId
    // (body carries only modelRefId), leaving an unexecutable schedule.
    // A supplied modelRefId is resolved against the live catalog with owner
    // scoping; omitted fields keep their stored values.
    let nextFrozenInput: Record<string, unknown> | undefined;
    if (body.frozenInput !== undefined) {
      const current = scheduleConfig({ config_json: existing.frozen_input_json });
      nextFrozenInput = {
        text: body.frozenInput.text ?? current.text ?? "",
        detail: body.frozenInput.detail ?? current.detail,
        workScope: body.frozenInput.workScope ?? current.workScope,
        // §behavioral: explicit choice updates; omitting the key keeps the
        // stored value (schedule configuration, not a per-run decision).
        behavioralProfile: body.frozenInput.behavioralProfile ?? current.behavioralProfile,
      };
      if (body.frozenInput.modelRefId) {
        const modelRow = ctx.db
          .prepare("SELECT connection_id, model_id FROM models WHERE id = ?")
          .get(body.frozenInput.modelRefId) as { connection_id: string; model_id: string } | undefined;
        if (!modelRow) return badRequest(reply, "Unknown model; pick a model from Connections");
        const connection = ctx.db
          .prepare("SELECT enabled, owner_user_id FROM connections WHERE id = ?")
          .get(modelRow.connection_id) as { enabled: number; owner_user_id: string | null } | undefined;
        if (!connection || connection.enabled === 0) return badRequest(reply, "That model's connection is disabled; enable it in Connections first");
        if (connection.owner_user_id != null && connection.owner_user_id !== userId) {
          return badRequest(reply, "Unknown model; pick a model from Connections");
        }
        nextFrozenInput.connectionId = modelRow.connection_id;
        nextFrozenInput.modelId = modelRow.model_id;
      } else {
        // Preserve the stored destination when no new model is chosen.
        if (current.connectionId) nextFrozenInput.connectionId = current.connectionId;
        if (current.modelId) nextFrozenInput.modelId = current.modelId;
      }
    }
    const result = updateSchedule({ db: ctx.db }, id, userId, {
      name: body.name,
      cron: body.cron,
      timezone: body.timezone,
      startAt: body.startAt,
      expireAt: body.expireAt,
      enabled: body.enabled,
      overlapPolicy: body.overlapPolicy,
      maxDurationMs: body.maxDurationMs,
      maxModelCalls: body.maxModelCalls,
      maxCostAmount: body.maxCostAmount,
      maxCostCurrency: body.maxCostCurrency,
      frozenInput: nextFrozenInput,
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

  app.get("/api/v1/automations/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const userId = currentUser(request);
    const existing = getSchedule({ db: ctx.db }, id);
    if (!existing || existing.user_id !== userId) return notFound(reply, "Schedule not found");
    // Editable view: includes the configuration the UI needs to prefill an
    // edit form (destination binding resolved back to a model ref).
    // NOTE: this parses scheduled_jobs.frozen_input_json — the schedule's
    // CONFIGURATION, not a run's accepted-input record (same distinction
    // the boundary test's worker exception documents).
    const config = scheduleConfig({ config_json: existing.frozen_input_json });
    const modelRef = config.connectionId && config.modelId
      ? ctx.db.prepare("SELECT id FROM models WHERE connection_id = ? AND model_id = ?").get(config.connectionId, config.modelId) as { id: string } | undefined
      : undefined;
    return {
      schedule: {
        ...publicJob(existing),
        config: {
          text: config.text,
          workScope: config.workScope ?? "chat",
          detail: config.detail ?? "adaptive",
          modelRefId: modelRef?.id ?? null,
        },
      },
    };
  });

  /** Run Now: claim a synthetic occurrence and enqueue it immediately,
   * bypassing the cron window. Same enqueue path as scheduled claims. */
  app.post("/api/v1/automations/:id/run", async (request, reply) => {
    const { id } = request.params as { id: string };
    const userId = currentUser(request);
    const existing = getSchedule({ db: ctx.db }, id);
    if (!existing || existing.user_id !== userId) return notFound(reply, "Schedule not found");
    const occurrence = new Date();
    // Overlap check + claim are one transaction: two same-millisecond
    // "Run Now" clicks both passed the check outside it and one then died
    // on the UNIQUE(schedule_id, scheduled_for) constraint as HTTP 500.
    try {
      ctx.db.transaction(() => {
        if (existing.overlap_policy === "skip") {
          const active = ctx.db
            .prepare("SELECT 1 FROM scheduled_job_runs WHERE schedule_id = ? AND state IN ('claimed','queued','running') LIMIT 1")
            .get(id);
          if (active) throw new Error("conflict: A run for this automation is already in flight");
        }
        const claimed = ctx.db
          .prepare("INSERT INTO scheduled_job_runs (id, schedule_id, scheduled_for, claimed_at, state, created_at) VALUES (?, ?, ?, ?, 'claimed', ?)")
          .run(newId("sjr"), id, occurrence.toISOString(), new Date().toISOString(), new Date().toISOString());
        if (!claimed.changes) throw new Error("conflict: Occurrence already claimed");
      })();
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("conflict: ")) {
        return conflict(reply, err.message.slice("conflict: ".length));
      }
      throw err;
    }
    return reply.code(202).send({ ok: true, scheduledFor: occurrence.toISOString(), workerWillEnqueue: true });
  });

  app.get("/api/v1/automations/:id/history", async (request, reply) => {
    const { id } = request.params as { id: string };
    const userId = currentUser(request);
    const existing = getSchedule({ db: ctx.db }, id);
    if (!existing || existing.user_id !== userId) return notFound(reply, "Schedule not found");
    const runRows = listRunHistoryWithChats({ db: ctx.db }, id) as unknown as Array<Record<string, unknown>>;
    return {
      runs: runRows.map((r) => ({
        id: r.id as string,
        scheduledFor: r.scheduled_for as string,
        state: r.state as string,
        runId: (r.run_id as string | null) ?? null,
        chatId: (r.chat_id as string | null) ?? null,
        startedAt: (r.started_at as string | null) ?? null,
        finishedAt: (r.finished_at as string | null) ?? null,
        error: (r.error as string | null) ?? null,
      })),
    };
  });
}
