/**
 * §R08 — Durable decision records (route layer).
 *
 * A decision is REAL product data: accepted explicitly by the user (or by an
 * authorized run's structured output), bound to its authorizing BRANCH,
 * carrying alternatives, constraints, affected claims and reversal
 * conditions. A suggestion or clarification is recorded with kind
 * "suggestion" and NEVER changes an active decision. Reversal is explicit,
 * branch-local, and preserves the original record verbatim.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { newId } from "@noesis/sources/util";
import type { ServerContext } from "../context.js";
import { validate, notFound, conflict, unprocessable } from "./http.js";

export const CreateDecisionRequest = z.object({
  branchId: z.string().min(1),
  authorizingTurnId: z.string().min(1),
  selectedOption: z.string().min(1).max(400),
  rationale: z.string().min(1).max(8000),
  /** Phase 6c (reviewer §4.3): optional topic scope. When present,
   * acceptance supersedes only the active decision WITH THE SAME TOPIC —
   * "Keep SQLite" and "Use conditional create" can coexist. Absent (or
   * null) preserves the existing branch-wide supersession semantics, so
   * existing consumers are unchanged. */
  topic: z.string().min(1).max(200).nullable().default(null),
  alternatives: z.array(z.object({ option: z.string().max(400), rationale: z.string().max(4000) })).default([]),
  constraints: z.array(z.string().max(2000)).default([]),
  reversalConditions: z.array(z.string().max(2000)).default([]),
  affectedClaims: z.array(z.string().min(1)).default([]),
  /** "accepted" (default) establishes an active decision; "suggestion" and
   * "clarification" are recorded but can never change an accepted one. */
  kind: z.enum(["accepted", "suggestion", "clarification"]).default("accepted"),
});

export const ReverseDecisionRequest = z.object({
  reason: z.string().min(1).max(8000),
  authorizingTurnId: z.string().min(1),
});

export function registerDecisionRoutes(
  app: FastifyInstance,
  ctx: Pick<ServerContext, "db">,
  currentUser: (request: FastifyRequest) => string,
): void {
  app.post("/api/v1/decisions", async (request, reply) => {
    const body = validate(CreateDecisionRequest, request.body, reply);
    if (!body) return;
    void currentUser(request);
    const branch = ctx.db.prepare("SELECT id, chat_id, parent_id FROM branches WHERE id = ?").get(body.branchId) as { id: string; chat_id: string; parent_id: string | null } | undefined;
    if (!branch) return notFound(reply, "Branch not found for decision");
    // The authorizing turn must belong to this branch — a decision cannot
    // borrow authority from an unrelated run.
    const turn = ctx.db.prepare("SELECT id FROM runs WHERE id = ? AND branch_id = ?").get(body.authorizingTurnId, body.branchId);
    if (!turn) return unprocessable(reply, "Authorizing turn is not on this branch; a decision cannot borrow an unrelated run's authority");
    // Only an explicit acceptance (or an accepted decision's structured
    // output) establishes/updates an ACTIVE decision. Suggestions and
    // clarifications are recorded but leave the accepted decision intact.
    if (body.kind !== "accepted") {
      // Record as a non-binding observation row so the intent is durable,
      // but do not touch the active decision (marked superseded_by itself).
      const id = newId("dec");
      ctx.db
        .prepare(
          "INSERT INTO decisions (id, branch_id, selected_option, authorizing_turn_id, rationale, alternatives_json, constraints_json, affected_claims_json, reversal_conditions_json, superseded_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          id,
          body.branchId,
          body.selectedOption,
          body.authorizingTurnId,
          `(${body.kind}, non-binding) ${body.rationale}`,
          JSON.stringify(body.alternatives),
          JSON.stringify(body.constraints),
          JSON.stringify(body.affectedClaims),
          JSON.stringify(body.reversalConditions),
          `self-${id}`, // non-binding rows are their own scope: never the active decision
          new Date().toISOString(),
        );
      return reply.code(201).send({ decision: { id, active: false, kind: body.kind } });
    }
    // H-4 (audit): supersession scope + race fix. With a topic, only the
    // active decision of the SAME topic is superseded — unrelated decisions
    // on the branch coexist. Without a topic the historical branch-wide
    // rule applies (back-compat). Non-binding rows never qualify in either
    // scope. Sibling forks remain untouched (branch-local, as before).
    // The prior lookup runs INSIDE the transaction so two concurrent
    // accepts cannot both observe the same unsuperseded row and both win.
    const priorIds = ctx.db
      .prepare(
        `SELECT id FROM decisions
         WHERE branch_id = ? AND superseded_by IS NULL
           AND selected_option IS NOT NULL
           AND rationale NOT LIKE '(suggestion, non-binding)%'
           AND rationale NOT LIKE '(clarification, non-binding)%'
           AND (? IS NULL OR topic = ?)
         ORDER BY created_at DESC`,
      )
      .all(body.branchId, body.topic ?? null, body.topic ?? null) as Array<{ id: string }>;
    const id = newId("dec");
    const tx = ctx.db.transaction(() => {
      const stale = ctx.db
        .prepare(
          `SELECT id FROM decisions
           WHERE branch_id = ? AND superseded_by IS NULL
             AND selected_option IS NOT NULL
             AND rationale NOT LIKE '(suggestion, non-binding)%'
             AND rationale NOT LIKE '(clarification, non-binding)%'
             AND (? IS NULL OR topic = ?)`,
        )
        .all(body.branchId, body.topic ?? null, body.topic ?? null) as Array<{ id: string }>;
      const update = ctx.db.prepare("UPDATE decisions SET superseded_by = ? WHERE id = ? AND superseded_by IS NULL");
      for (const p of stale) update.run(id, p.id);
      ctx.db
        .prepare(
          "INSERT INTO decisions (id, branch_id, selected_option, authorizing_turn_id, rationale, alternatives_json, constraints_json, affected_claims_json, reversal_conditions_json, superseded_by, topic, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)",
        )
        .run(
          id,
          body.branchId,
          body.selectedOption,
          body.authorizingTurnId,
          body.rationale,
          JSON.stringify(body.alternatives),
          JSON.stringify(body.constraints),
          JSON.stringify(body.affectedClaims),
          JSON.stringify(body.reversalConditions),
          body.topic,
          new Date().toISOString(),
        );
    });
    tx();
    return reply.code(201).send({ decision: { id, active: true, kind: "accepted", superseded: priorIds[0]?.id ?? null, supersededIds: priorIds.map((p) => p.id) } });
  });

  app.post("/api/v1/decisions/:id/reverse", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(ReverseDecisionRequest, request.body, reply);
    if (!body) return;
    const original = ctx.db.prepare("SELECT * FROM decisions WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!original) return notFound(reply, "Decision not found");
    if (original["superseded_by"] != null) {
      return unprocessable(reply, "Decision has already been superseded; reverse the CURRENT decision instead");
    }
    const turn = ctx.db.prepare("SELECT id FROM runs WHERE id = ? AND branch_id = ?").get(body.authorizingTurnId, original["branch_id"]);
    if (!turn) return unprocessable(reply, "Authorizing turn is not on the decision's branch; reversals are branch-local");
    const reversalId = newId("dec");
    // H-4 (audit): the UPDATE's changes count is authoritative — a
    // concurrent supersede/reverse makes the transition a 409 instead of
    // silently writing a second reversal row. The reversal row inherits the
    // original's topic so a topic-scoped accept after reversal supersedes
    // the reversal too.
    let conflicted = false;
    const tx = ctx.db.transaction((): boolean => {
      // The reversal is a NEW decision row that supersedes the original;
      // the original keeps its option, rationale and evidence untouched so
      // history remains verifiable.
      const upd = ctx.db.prepare("UPDATE decisions SET superseded_by = ? WHERE id = ? AND superseded_by IS NULL").run(reversalId, id);
      if (upd.changes !== 1) {
        conflicted = true;
        return false;
      }
      ctx.db
        .prepare(
          "INSERT INTO decisions (id, branch_id, selected_option, authorizing_turn_id, rationale, alternatives_json, constraints_json, affected_claims_json, reversal_conditions_json, superseded_by, topic, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)",
        )
        .run(
          reversalId,
          original["branch_id"],
          `(reversed) ${String(original["selected_option"])}`,
          body.authorizingTurnId,
          `Reversal: ${body.reason} (original rationale: ${String(original["rationale"])})`,
          String(original["alternatives_json"] ?? "[]"),
          String(original["constraints_json"] ?? "[]"),
          String(original["affected_claims_json"] ?? "[]"),
          String(original["reversal_conditions_json"] ?? "[]"),
          original["topic"] ?? null,
          new Date().toISOString(),
        );
      return true;
    });
    if (!tx() || conflicted) {
      return conflict(reply, "Decision was already superseded concurrently");
    }
    return { decision: { id: reversalId, reversed: id } };
  });

  app.get("/api/v1/decisions", async (request) => {
    const q = (request.query as { branchId?: string }).branchId;
    const rows = q
      ? (ctx.db.prepare("SELECT * FROM decisions WHERE branch_id = ? ORDER BY created_at ASC").all(q) as Array<Record<string, unknown>>)
      : (ctx.db.prepare("SELECT * FROM decisions ORDER BY created_at ASC").all() as Array<Record<string, unknown>>);
    return {
      decisions: rows.map((r) => ({
        id: r["id"],
        branchId: r["branch_id"],
        selectedOption: r["selected_option"],
        authorizingTurnId: r["authorizing_turn_id"],
        rationale: r["rationale"],
        alternatives: JSON.parse(String(r["alternatives_json"] ?? "[]")),
        constraints: JSON.parse(String(r["constraints_json"] ?? "[]")),
        affectedClaims: JSON.parse(String(r["affected_claims_json"] ?? "[]")),
        reversalConditions: JSON.parse(String(r["reversal_conditions_json"] ?? "[]")),
        supersededBy: r["superseded_by"],
        topic: (r["topic"] as string | null | undefined) ?? null,
        createdAt: r["created_at"],
      })),
    };
  });
}
