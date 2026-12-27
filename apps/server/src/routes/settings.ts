import { z } from "zod";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { BehavioralProfileId, Detail, EffortRequest, GrantRequest, PromptPresetRequest, SubagentPreferences } from "@noesis/contracts";
import { newId } from "@noesis/sources/util";
import type { ServerContext } from "../context.js";
import type { Repository } from "../db/repository.js";
import { redactSecrets } from "../storage/vault.js";
import { badRequest, forbidden, notFound, unprocessable, validate } from "./http.js";
import { resolveBackupDestination } from "../db/backup-service.js";
import { join } from "node:path";
import { lookupEffortPreference, writeUserDefaultEffort } from "../conversations/resolve-model-settings.js";
import { readOwnerDefaultProfile } from "../behavioral/resolve.js";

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
  /** §behavioral: owner-level default profile. Explicit selection for a
   * single turn rides the turn request, not this store. */
  behavioralProfile: BehavioralProfileId.optional(),
  sendOnEnter: z.boolean().optional(),
  usageCapTokensPerDay: z.number().int().nonnegative().nullable().optional(),
  subagents: SubagentPreferences.optional(),
  spendCapDaily: SpendCap.nullable().optional(),
  spendCapWeekly: SpendCap.nullable().optional(),
  spendCapMonthly: SpendCap.nullable().optional(),
  /** Responsibility→model routing table (cost workstream §4). Entries must
   * name live catalog models; resolution falls back to the primary model.
   * Partial tables are the normal case: only the responsibilities the
   * operator configured appear in the record. */
  modelRouting: z
    .object({
      responsibilities: z.partialRecord(
        z.enum(["title", "summarization", "fileClassification", "evidenceExtraction", "reasoning", "architecturalReview", "finalSynthesis"]),
        z.object({ connectionId: z.string().min(1), modelId: z.string().min(1) }),
      ),
    })
    .nullable()
    .optional(),
});

export function registerSettingsRoutes(
  app: FastifyInstance,
  ctx: Pick<ServerContext, "db" | "backup" | "restore" | "dataDir">,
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
          theme: row["theme"] ?? "system",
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
          // §behavioral: owner default profile — normalized through the ONE
          // shared reader below so the API reports the same effective default
          // that turn resolution uses (review P2). Raw column here as base.
          behavioralProfile: row["behavioral_profile"],
        }
      : { subagents: null, behavioralProfile: undefined };
    // One normalized owner default from the ONE shared reader: canonical
    // user-scope preference, falling back to the legacy column only when no
    // canonical row exists at all. Distinguishes missing/cleared/set and
    // keeps Settings in exact agreement with what turn resolution uses.
    settings["defaultEffort"] = lookupEffortPreference(ctx.db, { userId, chatId: null, connectionId: null, modelId: null });
    // §behavioral (review P2): one normalized effective default from the
    // shared reader — the API never diverges from turn resolution.
    settings["behavioralProfile"] = readOwnerDefaultProfile(ctx.db, userId);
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
    // Default reasoning goes through the ONE shared user-scope writer, but
    // AFTER cap validation (round-3 P1): a 422 must leave the previous
    // effort in place, so the write is deferred to the end of the handler.
    if (body.defaultDetail != null) { fields.push("default_detail = ?"); values.push(body.defaultDetail); }
    // §behavioral: owner default profile. A user with no settings row yet is
    // handled in the transaction below.
    if (body.behavioralProfile != null) { fields.push("behavioral_profile = ?"); values.push(body.behavioralProfile); }
    if (body.sendOnEnter != null) { fields.push("send_on_enter = ?"); values.push(body.sendOnEnter ? 1 : 0); }
    if (body.usageCapTokensPerDay !== undefined) { fields.push("usage_cap_tokens_per_day = ?"); values.push(body.usageCapTokensPerDay); }
    // Cap updates MERGE into the FINAL state first, then validate that state
    // (round-3 P1): a rejected request must leave every table unchanged —
    // the previous code wrote defaultEffort before a 422 currency conflict.
    // Zero amounts stay active (block-all); null = no cap for the window.
    // Currency derives from the remaining non-null amounts: the last cap
    // cleared removes it; a new currency is accepted only when NO cap
    // survived the merge.
    const existing = ctx.db
      .prepare(
        "SELECT spend_cap_daily_amount, spend_cap_weekly_amount, spend_cap_monthly_amount, spend_cap_currency FROM settings WHERE user_id = ?",
      )
      .get(userId) as
      | { spend_cap_daily_amount: number | null; spend_cap_weekly_amount: number | null; spend_cap_monthly_amount: number | null; spend_cap_currency: string | null }
      | undefined;
    // Window-EXPLICIT merge (round-4 review P4): each window carries its
    // own currency; a nested null amount is a CLEAR of that window only;
    // a window omitted (undefined) is untouched. A requested currency can
    // never relabel a window that this request did not set — the relabel
    // defect let a weekly null EUR rename a daily 800 USD cap.
    const windows = ["spendCapDaily", "spendCapWeekly", "spendCapMonthly"] as const;
    const columns = {
      spendCapDaily: "spend_cap_daily_amount",
      spendCapWeekly: "spend_cap_weekly_amount",
      spendCapMonthly: "spend_cap_monthly_amount",
    } as const;
    type WindowKey = (typeof windows)[number];
    // Currency per window AFTER this request: requested currency wins,
    // otherwise the window's currently stored amount implies the shared
    // stored currency. Amount-only writes (currency omitted) keep the
    // stored currency.
    const requestedCurrencies = windows
      .filter((k) => body[k] !== undefined && body[k] !== null)
      .map((k) => body[k]!.currency);
    if (new Set(requestedCurrencies).size > 1) {
      return unprocessable(reply, "All active spend caps must share one currency; refusing to mix currencies in one request");
    }
    const finalAmounts: Record<WindowKey, number | null> = {
      spendCapDaily: 0, spendCapWeekly: 0, spendCapMonthly: 0,
    } as Record<WindowKey, number | null>;
    for (const k of windows) {
      finalAmounts[k] = body[k] === undefined
        ? existing?.[columns[k] as "spend_cap_daily_amount"] ?? null
        : body[k]?.amount ?? null;
    }
    // Every window that WILL hold an amount must have exactly one currency.
    const activeWindows = windows.filter((k) => finalAmounts[k] != null);
    const windowCurrencies = windows
      .filter((k) => finalAmounts[k] != null)
      .map((k) => (body[k] !== undefined && body[k] !== null ? body[k]!.currency : existing?.spend_cap_currency ?? null));
    const finalCurrency = windowCurrencies[0] ?? (activeWindows.length > 0 ? existing?.spend_cap_currency ?? null : null);
    const conflict =
      // active caps with no currency at all (unpriceable admission)
      (activeWindows.length > 0 && finalCurrency == null) ||
      // a window kept its stored amount but the stored currency was cleared
      (activeWindows.length > requestedCurrencies.length &&
        existing?.spend_cap_currency == null) ||
      // a retained window's implied currency differs from the final one
      windowCurrencies.some((c) => c !== finalCurrency);
    if (conflict) {
      reply.code(422);
      return { error: `All active spend caps must share one currency; refusing to mix with ${existing?.spend_cap_currency ?? "existing"} caps` };
    }
    fields.push("spend_cap_daily_amount = ?");
    values.push(finalAmounts.spendCapDaily);
    fields.push("spend_cap_weekly_amount = ?");
    values.push(finalAmounts.spendCapWeekly);
    fields.push("spend_cap_monthly_amount = ?");
    values.push(finalAmounts.spendCapMonthly);
    fields.push("spend_cap_currency = ?");
    values.push(finalCurrency);
    if (body.modelRouting !== undefined) {
      // Every configured responsibility must reference a model that exists in
      // the catalog and belongs to an enabled, owner-scoped connection —
      // routing a stage to a nonexistent or foreign model would silently
      // fall back (or, worse, dispatch over another owner's connection).
      if (body.modelRouting) {
        const invalid: Array<{ connectionId: string; modelId: string }> = [];
        for (const responsibility of Object.values(body.modelRouting.responsibilities)) {
          if (!responsibility) continue;
          const row = ctx.db
            .prepare(
              `SELECT m.model_id FROM models m JOIN connections c ON c.id = m.connection_id
               WHERE m.connection_id = ? AND m.model_id = ? AND c.enabled != 0
                 AND (c.owner_user_id IS NULL OR c.owner_user_id = ?)`,
            )
            .get(responsibility.connectionId, responsibility.modelId, userId) as { model_id: string } | undefined;
          if (!row) invalid.push(responsibility);
        }
        if (invalid.length > 0) {
          return unprocessable(reply, "modelRouting references unknown, disabled, or unauthorized models", { entries: invalid });
        }
      }
      fields.push("routing_json = ?");
      values.push(body.modelRouting ? JSON.stringify(body.modelRouting) : null);
    }
    if (body.subagents !== undefined) { fields.push("subagents_json = ?"); values.push(JSON.stringify(body.subagents)); }
    values.push(userId);
    // Everything above validated — one transaction covers the settings row
    // AND the effort preference + mirror, so a failure anywhere rolls back
    // both (round-3 P1: rejection leaves all tables unchanged).
    const applyAll = ctx.db.transaction(() => {
      // A user with no settings row yet (pre-behavioral install upgraded
      // in place): create it so the UPDATE has something to hit.
      const exists = ctx.db.prepare("SELECT 1 FROM settings WHERE user_id = ?").get(userId);
      if (!exists) {
        ctx.db.prepare("INSERT INTO settings (user_id, updated_at) VALUES (?, ?)").run(userId, now);
      }
      ctx.db.prepare(`UPDATE settings SET ${fields.join(", ")} WHERE user_id = ?`).run(...values);
      if (body.defaultEffort !== undefined) {
        writeUserDefaultEffort(ctx.db, userId, body.defaultEffort, now);
      }
    });
    applyAll();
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

  // Audit phase 3: preset editing — create/list/delete existed; the UI
  // could not rename or revise a saved prompt. Owner-scoped like the rest.
  app.patch("/api/v1/prompt-presets/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(PromptPresetRequest, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const res = ctx.db
      .prepare("UPDATE prompt_presets SET name = ?, content = ?, updated_at = ? WHERE id = ? AND user_id = ?")
      .run(body.name, body.content, new Date().toISOString(), id, userId);
    if (res.changes === 0) return notFound(reply, "Prompt preset not found");
    return { ok: true };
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
    // Caps are single-currency (the settings row enforces one shared
    // currency), so `used` is the NUMERIC subunit sum for that currency —
    // the UI divides it and formats; returning the raw costByCurrency array
    // produced "[object Object]" and NaN% in the dashboard (P0-2).
    const capCurrency = settingsRow?.spend_cap_currency ?? null;
    const costSince = (iso: string): number => {
      if (!capCurrency) return 0;
      const r = repo.usage.sumUsage(userId, iso);
      const hit = (r.costByCurrency ?? []).find((c) => c.currency === capCurrency);
      return hit?.amount ?? 0;
    };
    return {
      usage: repo.usage.sumUsage(userId, since),
      cache: repo.usage.cacheSummary(userId, since),
      // Owner-visible unresolved liabilities (round-4 review P5): every
      // outstanding hold that admission counts against. Resolution is an
      // audited owner action; nothing here ever auto-clears them.
      unresolvedLiabilities: repo.usage.unresolvedLiabilities(userId),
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

  // Liability resolution (audit P1: stuck spend holds). An unresolved hold
  // from a crashed attempt permanently eats cap headroom; the operator can
  // now resolve one explicitly. AUDITED: the resolution records WHO and WHY
  // in the ledger reason, and only moves hold/uncertain rows — settled and
  // refunded history is untouchable. `resolution` chooses the disposition:
  // "reconciled" (the attempt's real usage is known/knowable; the hold's
  // reserved amounts become the settled record) or "written_off" (no
  // reliable usage; the reservation is released with zero cost). Both keep
  // the row and its provenance — nothing is deleted.
  app.post("/api/v1/usage/liabilities/:attemptId/resolve", async (request, reply) => {
    const { attemptId } = request.params as { attemptId: string };
    const body = validate(z.object({ resolution: z.enum(["reconciled", "written_off"]), note: z.string().max(500).optional() }), request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const row = ctx.db
      .prepare("SELECT state, reserved_cost_amount, reserved_cost_currency, reserved_total_tokens FROM usage_ledger WHERE attempt_id = ? AND user_id = ?")
      .get(attemptId, userId) as { state: string; reserved_cost_amount: number | null; reserved_cost_currency: string | null; reserved_total_tokens: number | null } | undefined;
    if (!row) return notFound(reply, "No outstanding liability for this attempt");
    if (row.state !== "hold" && row.state !== "uncertain") {
      return badRequest(reply, `Attempt liability is already resolved (state: ${row.state})`);
    }
    const now = new Date().toISOString();
    if (body.resolution === "reconciled") {
      ctx.db
        .prepare(
          `UPDATE usage_ledger SET state = 'settled',
             settled_total_tokens = COALESCE(reserved_total_tokens, 0),
             settled_cost_amount = COALESCE(reserved_cost_amount, 0),
             cost_amount = COALESCE(cost_amount, reserved_cost_amount),
             cost_currency = COALESCE(cost_currency, reserved_cost_currency),
             resolved_at = ?,
             reason = COALESCE(reason, '') || ' | operator reconciled' || COALESCE(' (' || ? || ')', '')
           WHERE attempt_id = ? AND user_id = ? AND state IN ('hold', 'uncertain')`,
        )
        .run(now, body.note ?? null, attemptId, userId);
    } else {
      ctx.db
        .prepare(
          `UPDATE usage_ledger SET state = 'settled',
             settled_total_tokens = 0,
             settled_cost_amount = 0,
             resolved_at = ?,
             reason = COALESCE(reason, '') || ' | operator wrote off' || COALESCE(' (' || ? || ')', '')
           WHERE attempt_id = ? AND user_id = ? AND state IN ('hold', 'uncertain')`,
        )
        .run(now, body.note ?? null, attemptId, userId);
    }
    return { ok: true, attemptId, resolution: body.resolution };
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
      return forbidden(reply, "Turn grants are created internally during turn acceptance and cannot be minted directly");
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

  // P0-4: the API accepts a backup NAME, never a filesystem path. The
  // destination is resolved inside the managed backup root (dataDir/backups
  // by default) and traversal/symlink escapes refuse — an authenticated
  // session could previously stage/write arbitrary operator-writable paths.
  app.post("/api/v1/operator/backup", async (request, reply) => {
    const parsed = validate(z.object({ name: z.string().min(1).max(120) }), request.body, reply);
    if (!parsed) return;
    const resolved = resolveBackupDestination(join(ctx.dataDir, "backups"), parsed.name);
    if (!resolved.ok) return badRequest(reply, resolved.message);
    return { backup: await ctx.backup(resolved.dir) };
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
