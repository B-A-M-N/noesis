import { z } from "zod";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { Detail, EffortRequest, GrantRequest, PromptPresetRequest, SubagentPreferences } from "@noesis/contracts";
import { newId } from "@noesis/sources/util";
import type { ServerContext } from "../context.js";
import type { Repository } from "../db/repository.js";
import { redactSecrets } from "../storage/vault.js";
import { badRequest, notFound, validate } from "./http.js";
import { lookupEffortPreference, writeUserDefaultEffort } from "../conversations/resolve-model-settings.js";

const SpendCap = z.object({
  /** Integer subunits of spendCapCurrency. */
  amount: z.number().int().nonnegative().nullable(),
  currency: z.string().length(3).toUpperCase(),
});

const SettingsUpdate = z.object({
  theme: z.enum(["dark", "light", "system"]).optional(),
  personalInstructions: z.string().max(50_000).optional(),
  defaultEffort: EffortRequest.nullable().optional(),
  defaultDetail: Detail.optional(),
  sendOnEnter: z.boolean().optional(),
  usageCapTokensPerDay: z.number().int().nonnegative().nullable().optional(),
  subagents: SubagentPreferences.optional(),
  spendCapDaily: SpendCap.nullable().optional(),
  spendCapWeekly: SpendCap.nullable().optional(),
  spendCapMonthly: SpendCap.nullable().optional(),
  /** Responsibility→model routing table (cost workstream §4). Entries must
   * name live catalog models; resolution falls back to the primary model. */
  modelRouting: z
    .object({
      responsibilities: z.record(
        z.enum(["title", "summarization", "fileClassification", "evidenceExtraction", "reasoning", "architecturalReview", "finalSynthesis"]),
        z.object({ connectionId: z.string().min(1), modelId: z.string().min(1) }),
      ),
    })
    .nullable()
    .optional(),
});

export function registerSettingsRoutes(
  app: FastifyInstance,
  ctx: Pick<ServerContext, "db" | "backup" | "restore">,
  repo: Repository,
  currentUser: (request: FastifyRequest) => string,
): void {
  app.get("/api/v1/settings", async (request) => {
    const userId = currentUser(request);
    const row = ctx.db.prepare("SELECT * FROM settings WHERE user_id = ?").get(userId) as Record<string, unknown> | null;
    // Typed public settings (audit flow): the settings row has NO secret
    // columns — the generic "contains token" redaction was mangling the
    // numeric usage cap into "[redacted]" so clients could not read back
    // their own limit. Allowlist the public columns explicitly.
    const settings: Record<string, unknown> = row
      ? {
          personalInstructions: row["personal_instructions"],
          defaultDetail: row["default_detail"],
          sendOnEnter: row["send_on_enter"] === 1 || row["send_on_enter"] === true,
          usageCapTokensPerDay: row["usage_cap_tokens_per_day"],
          spendCapDaily: row["spend_cap_daily_amount"] != null
            ? { amount: row["spend_cap_daily_amount"], currency: row["spend_cap_currency"] ?? "USD" } : null,
          spendCapWeekly: row["spend_cap_weekly_amount"] != null
            ? { amount: row["spend_cap_weekly_amount"], currency: row["spend_cap_currency"] ?? "USD" } : null,
          spendCapMonthly: row["spend_cap_monthly_amount"] != null
            ? { amount: row["spend_cap_monthly_amount"], currency: row["spend_cap_currency"] ?? "USD" } : null,
          modelRouting: row["routing_json"] ? JSON.parse(String(row["routing_json"])) : null,
          // Owner subagent default drives the composer toggle; not a secret.
          subagents: row["subagents_json"] ? JSON.parse(String(row["subagents_json"])) : null,
        }
      : { subagents: null };
    // One normalized owner default from the ONE shared reader: canonical
    // user-scope preference, falling back to the legacy column only when no
    // canonical row exists at all. Distinguishes missing/cleared/set and
    // keeps Settings in exact agreement with what turn resolution uses.
    settings["defaultEffort"] = lookupEffortPreference(ctx.db, { userId, chatId: null, connectionId: null, modelId: null });
    return { settings };
  });

  app.put("/api/v1/settings", async (request, reply) => {
    const userId = currentUser(request);
    const body = validate(SettingsUpdate, request.body, reply);
    if (!body) return;
    const now = new Date().toISOString();
    const fields: string[] = ["updated_at = ?"];
    const values: unknown[] = [now];
    if (body.theme != null) { fields.push("theme = ?"); values.push(body.theme); }
    if (body.personalInstructions != null) { fields.push("personal_instructions = ?"); values.push(body.personalInstructions); }
    // Default reasoning goes through the ONE shared user-scope writer so the
    // canonical preference and the legacy mirror stay coherent on set AND
    // clear, in the same transaction as the other settings fields below.
    if (body.defaultEffort !== undefined) {
      writeUserDefaultEffort(ctx.db, userId, body.defaultEffort, now);
    }
    if (body.defaultDetail != null) { fields.push("default_detail = ?"); values.push(body.defaultDetail); }
    if (body.sendOnEnter != null) { fields.push("send_on_enter = ?"); values.push(body.sendOnEnter ? 1 : 0); }
    if (body.usageCapTokensPerDay !== undefined) { fields.push("usage_cap_tokens_per_day = ?"); values.push(body.usageCapTokensPerDay); }
    // Cap updates MERGE with stored values: an absent window keeps its cap;
    // clearing one window must not disturb the shared currency while any
    // other window stays set. Currency must be consistent across active
    // limits — a conflicting currency is rejected atomically (422) rather
    // than silently rewriting enforcement. Explicit amount 0 = "block all
    // spend in this window" and is distinct from null = no cap.
    const existing = ctx.db
      .prepare(
        "SELECT spend_cap_daily_amount, spend_cap_weekly_amount, spend_cap_monthly_amount, spend_cap_currency FROM settings WHERE user_id = ?",
      )
      .get(userId) as
      | { spend_cap_daily_amount: number | null; spend_cap_weekly_amount: number | null; spend_cap_monthly_amount: number | null; spend_cap_currency: string | null }
      | undefined;
    const currentCurrency = existing?.spend_cap_currency ?? null;
    const capsBeingSet = (["spendCapDaily", "spendCapWeekly", "spendCapMonthly"] as const)
      .filter((k) => body[k] !== undefined && body[k] !== null)
      .map((k) => body[k]!.currency);
    const conflicting = capsBeingSet.find((c) => currentCurrency != null && c !== currentCurrency)
      ?? (capsBeingSet.length > 1 && new Set(capsBeingSet).size > 1 ? capsBeingSet[1] : undefined);
    if (conflicting) {
      reply.code(422);
      return { error: `All active spend caps must share one currency; refusing to mix with ${currentCurrency ?? "existing"} caps` };
    }
    const retainedCaps = (["spend_cap_daily_amount", "spend_cap_weekly_amount", "spend_cap_monthly_amount"] as const)
      .map((k) => existing?.[k] ?? null);
    const clearingAll =
      body.spendCapDaily?.amount == null && body.spendCapWeekly?.amount == null && body.spendCapMonthly?.amount == null &&
      retainedCaps.every((v) => v == null);
    if (body.spendCapDaily !== undefined) {
      fields.push("spend_cap_daily_amount = ?");
      values.push(body.spendCapDaily?.amount ?? null);
      if (body.spendCapDaily?.currency) { fields.push("spend_cap_currency = ?"); values.push(body.spendCapDaily.currency); }
    }
    if (body.spendCapWeekly !== undefined) {
      fields.push("spend_cap_weekly_amount = ?");
      values.push(body.spendCapWeekly?.amount ?? null);
      if (body.spendCapWeekly?.currency) { fields.push("spend_cap_currency = ?"); values.push(body.spendCapWeekly.currency); }
    }
    if (body.spendCapMonthly !== undefined) {
      fields.push("spend_cap_monthly_amount = ?");
      values.push(body.spendCapMonthly?.amount ?? null);
      if (body.spendCapMonthly?.currency) { fields.push("spend_cap_currency = ?"); values.push(body.spendCapMonthly.currency); }
    }
    // Shared currency is cleared only when the LAST cap is removed.
    if (clearingAll) { fields.push("spend_cap_currency = ?"); values.push(null); }
    if (body.modelRouting !== undefined) {
      fields.push("routing_json = ?");
      values.push(body.modelRouting ? JSON.stringify(body.modelRouting) : null);
    }
    if (body.subagents !== undefined) { fields.push("subagents_json = ?"); values.push(JSON.stringify(body.subagents)); }
    values.push(userId);
    ctx.db.prepare(`UPDATE settings SET ${fields.join(", ")} WHERE user_id = ?`).run(...values);
    return { ok: true };
  });

  app.get("/api/v1/prompt-presets", async (request) => {
    const userId = currentUser(request);
    const rows = ctx.db
      .prepare("SELECT id, name, content, created_at, updated_at FROM prompt_presets WHERE user_id = ? ORDER BY updated_at DESC")
      .all(userId);
    return { presets: rows };
  });

  app.post("/api/v1/prompt-presets", async (request, reply) => {
    const body = validate(PromptPresetRequest, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const id = newId("preset");
    const now = new Date().toISOString();
    ctx.db
      .prepare("INSERT INTO prompt_presets (id, user_id, name, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, userId, body.name, body.content, now, now);
    return reply.code(201).send({ preset: { id, name: body.name, content: body.content, created_at: now, updated_at: now } });
  });

  app.delete("/api/v1/prompt-presets/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const userId = currentUser(request);
    const res = ctx.db.prepare("DELETE FROM prompt_presets WHERE id = ? AND user_id = ?").run(id, userId);
    if (res.changes === 0) return notFound(reply, "Preset not found");
    return { ok: true };
  });

  app.get("/api/v1/usage", async (request) => {
    const userId = currentUser(request);
    // Trailing-24h view; the ENFORCED daily cap window starts at UTC midnight
    // (owner clock) — both are labeled so the numbers cannot be confused.
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const dayStart = new Date();
    dayStart.setUTCHours(0, 0, 0, 0);
    const weekStart = new Date();
    weekStart.setUTCHours(0, 0, 0, 0);
    weekStart.setUTCDate(weekStart.getUTCDate() - ((weekStart.getUTCDay() + 6) % 7));
    const monthStart = new Date();
    monthStart.setUTCHours(0, 0, 0, 0);
    monthStart.setUTCDate(1);
    // Spending caps as configured, with window consumption for each.
    const settingsRow = ctx.db.prepare("SELECT spend_cap_daily_amount, spend_cap_weekly_amount, spend_cap_monthly_amount, spend_cap_currency FROM settings WHERE user_id = ?").get(userId) as
      | { spend_cap_daily_amount: number | null; spend_cap_weekly_amount: number | null; spend_cap_monthly_amount: number | null; spend_cap_currency: string | null } | undefined;
    const costSince = (iso: string) => {
      const r = repo.usage.sumUsage(userId, iso);
      return r.costByCurrency;
    };
    return {
      usage: repo.usage.sumUsage(userId, since),
      cache: repo.usage.cacheSummary(userId, since),
      byModel: repo.usage.breakdown(userId, since, "model_id"),
      byConnection: repo.usage.breakdown(userId, since, "connection_id"),
      spendCaps: settingsRow
        ? {
            currency: settingsRow.spend_cap_currency,
            daily: settingsRow.spend_cap_daily_amount != null
              ? { cap: settingsRow.spend_cap_daily_amount, used: costSince(dayStart.toISOString()) } : null,
            weekly: settingsRow.spend_cap_weekly_amount != null
              ? { cap: settingsRow.spend_cap_weekly_amount, used: costSince(weekStart.toISOString()) } : null,
            monthly: settingsRow.spend_cap_monthly_amount != null
              ? { cap: settingsRow.spend_cap_monthly_amount, used: costSince(monthStart.toISOString()) } : null,
          }
        : null,
      windows: { display: "last-24h", enforcedDailyCap: "utc-midnight" },
    };
  });

  // Grant listing: filtered + paginated (P0 review §1.4) — never all
  // historical rows on each chat change. Effective permissions are the
  // ACTIVE rows (revoked_at IS NULL) ordered most-recent first; `limit`
  // bounds the page and `scope`/`subjectKind` are optional filters.
  app.get("/api/v1/grants", async (request) => {
    const query = request.query as { scope?: string; subjectKind?: string; limit?: string; includeRevoked?: string };
    const limit = Math.min(200, Math.max(1, Number.parseInt(query.limit ?? "100", 10) || 100));
    const conds: string[] = [];
    const params: unknown[] = [];
    if (query.includeRevoked !== "1" && query.includeRevoked !== "true") conds.push("revoked_at IS NULL");
    if (query.scope) { conds.push("scope = ?"); params.push(query.scope); }
    if (query.subjectKind) { conds.push("subject_kind = ?"); params.push(query.subjectKind); }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const rows = ctx.db
      .prepare(`SELECT * FROM grants ${where} ORDER BY granted_at DESC LIMIT ?`)
      .all(...params, limit) as Array<Record<string, unknown>>;
    return { grants: rows.map(redactSecrets) };
  });

  app.post("/api/v1/grants", async (request, reply) => {
    const body = validate(GrantRequest, request.body, reply);
    if (!body) return;
    // P0 review §1.4: turn grants are minted ONLY inside turn acceptance —
    // a generic POST endpoint that "checks the run exists" cannot stand
    // between a revoked grant and a live run. Revive authority by granting
    // a standing scope or by a fresh explicit Allow-once in the composer.
    if (body.scope === "turn") {
      return reply.code(403).send({
        error: "Turn grants are created internally during turn acceptance and cannot be minted directly",
      });
    }
    if (body.scope === "chat") {
      if (!repo.conversations.getChat(body.scopeId)) return notFound(reply, "Chat not found for grant scope");
    } else if (body.scope === "project") {
      const project = ctx.db.prepare("SELECT id FROM projects WHERE id = ?").get(body.scopeId);
      if (!project) return notFound(reply, "Project not found for grant scope");
    }
    const id = newId("grant");
    ctx.db
      .prepare("INSERT INTO grants (id, subject_kind, subject_id, scope, scope_id, granted_at, revoked_at, note) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)")
      .run(id, body.subjectKind, body.subjectId, body.scope, body.scopeId, new Date().toISOString(), body.note ?? null);
    return reply.code(201).send({ grant: { id } });
  });

  app.delete("/api/v1/grants/:id", async (request) => {
    const { id } = request.params as { id: string };
    ctx.db.prepare("UPDATE grants SET revoked_at = ? WHERE id = ?").run(new Date().toISOString(), id);
    return { ok: true };
  });

  app.post("/api/v1/operator/backup", async (request, reply) => {
    const body = request.body as { path?: string };
    if (!body.path) return badRequest(reply, "path required");
    return { backup: await ctx.backup(body.path) };
  });

  app.post("/api/v1/operator/restore", async (request, reply) => {
    const body = request.body as { path?: string };
    if (!body.path) return badRequest(reply, "path required");
    // Live database replacement while this process holds the file open is
    // retired (P0): a restored file behind an open handle splits history.
    const restore = await ctx.restore(body.path);
    if (!restore.ok) {
      reply.code(503);
      reply.header("retry-after", 0);
    }
    return { restore };
  });
}
