/** Run listing, events (SSE), artifacts, actions, and submission routes (G-2).
 * Extracted verbatim from routes/aviarchy.ts. */
import { type FastifyInstance } from "fastify";
import type { ServerContext } from "../../context.js";
import type { Repository } from "../../db/repository.js";
import { sendError, requireScope, runControlAllowed, RunSubmissionRequest, SourceSnapshotRequest } from "./shared.js";
import { writeSseFrame, MAX_SSE_TICKS } from "../sse-write.js";
import { createHash as nodeCreateHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { projectRunBehavioralPolicy } from "../../runs/behavioral-view.js";
import { persistSource, persistSnapshot } from "../../db/source-store.js";
import { resolveModelEffort } from "../../conversations/resolve-model-settings.js";
import type { ConnectionKind } from "@noesis/contracts";
import { INVESTIGATION_STAGES } from "@noesis/runtime";
import { resolveBehavioralPolicy } from "../../behavioral/resolve.js";
import { buildAcceptedInput, decodeAcceptedInput } from "../../runs/accepted-input.js";
import { resolveFrozenSources } from "../../conversations/submit-turn.js";
import { defaultBudgetFor } from "@noesis/runtime";
import type { WorkScope } from "@noesis/contracts";

export function registerAviarchyRuns(app: FastifyInstance, ctx: Pick<ServerContext, "db" | "enqueueRun" | "sources" | "blobs" | "cancelRun">, repo: Repository): void {
  const db = ctx.db;
  app.get("/api/v1/integrations/aviarchy/bindings/:bindingId/runs", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:runs:read");
    if (!principal) return;
    const { bindingId } = request.params as { bindingId: string };
    const binding = db.prepare("SELECT id FROM project_bindings WHERE id = ? AND service_principal_id = ?").get(bindingId, principal.id) as { id: string } | undefined;
    if (!binding) return sendError(reply, 404, "binding_not_found", "The referenced binding does not exist for this service principal");
    const rows = db.prepare(
      "SELECT id, chat_id, state, work_scope, model_id, created_at, finished_at, error FROM runs WHERE binding_id = ? ORDER BY created_at DESC LIMIT 200",
    ).all(bindingId) as Array<Record<string, unknown>>;
    return {
      runs: rows.map((row) => ({
        runId: row["id"],
        chatId: row["chat_id"],
        state: row["state"],
        workScope: row["work_scope"],
        modelId: row["model_id"],
        createdAt: row["created_at"],
        finishedAt: row["finished_at"],
        error: row["error"],
      })),
    };
  });

  app.get("/api/v1/integrations/aviarchy/bindings/:bindingId/runs/:runId", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:runs:read");
    if (!principal) return;
    const { bindingId, runId } = request.params as { bindingId: string; runId: string };
    const run = db.prepare(
      "SELECT r.id, r.chat_id, r.state, r.work_scope, r.model_id, r.created_at, r.finished_at, r.error, r.assistant_message_id, r.frozen_input_json FROM runs r JOIN project_bindings b ON (r.binding_id = b.id) WHERE r.id = ? AND r.binding_id = ? AND b.service_principal_id = ?",
    ).get(runId, bindingId, principal.id) as Record<string, unknown> | undefined;
    if (!run) return sendError(reply, 404, "run_not_found", "The referenced run does not exist for this binding");
    let assistantMessage: Record<string, unknown> | null = null;
    const assistantMessageId = run["assistant_message_id"];
    if (typeof assistantMessageId === "string") {
      const row = db.prepare("SELECT id, content, status, created_at FROM messages WHERE id = ?").get(assistantMessageId) as Record<string, unknown> | undefined;
      // Contract shape (AviarchyRunDetailView.assistantMessage): the view
      // is camelCase; the raw SQLite row must not leak `created_at`.
      if (row) assistantMessage = { id: row["id"], content: row["content"], status: row["status"], createdAt: row["created_at"] };
    }
    return {
      run: {
        runId: run["id"],
        chatId: run["chat_id"],
        state: run["state"],
        workScope: run["work_scope"],
        modelId: run["model_id"],
        createdAt: run["created_at"],
        finishedAt: run["finished_at"],
        error: run["error"],
        // §behavioral: same accepted-snapshot + integrity/drift verdicts the
        // in-app run detail exposes — Aviarchy Research mode must be able to
        // audit the governing policy, not discover it silently.
        ...projectRunBehavioralPolicy(run),
      },
      assistantMessage,
    };
  });

  app.get("/api/v1/integrations/aviarchy/bindings/:bindingId/runs/:runId/artifacts", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:runs:read");
    if (!principal) return;
    const { bindingId, runId } = request.params as { bindingId: string; runId: string };
    const authorized = db.prepare(
      "SELECT r.id FROM runs r JOIN project_bindings b ON (r.binding_id = b.id) WHERE r.id = ? AND r.binding_id = ? AND b.service_principal_id = ?",
    ).get(runId, bindingId, principal.id);
    if (!authorized) return sendError(reply, 404, "run_not_found", "The referenced run does not exist for this binding");
    // Artifact-producing runs publish document versions with origin_run_id.
    const rows = db.prepare(
      "SELECT dv.document_id, dv.revision, dv.change_summary, dv.sections_json, dv.created_at, d.title FROM document_versions dv JOIN documents d ON (d.id = dv.document_id) WHERE dv.origin_run_id = ? ORDER BY dv.revision DESC",
    ).all(runId) as Array<Record<string, unknown>>;
    // U-2: citations come from the run's VALIDATED evidence (the events the
    // evidence store appended after verbatim matching) — never fabricated.
    type EvidenceCitation = { evidenceId: string; locator: string; excerptDigest: string };
    const citations: EvidenceCitation[] = [];
    for (const event of repo.runs.listEvents(runId, 0)) {
      if (event.type !== "evidence.added") continue;
      try {
        const payload = JSON.parse(event.payload_json) as { evidenceId?: string; locator?: string; excerptDigest?: string };
        if (payload.evidenceId && payload.locator) {
          citations.push({
            evidenceId: payload.evidenceId,
            locator: payload.locator,
            excerptDigest: payload.excerptDigest ?? "",
          });
        }
      } catch {
        // A malformed event frame is skipped, not fatal.
      }
    }
    return {
      artifacts: rows.map((row) => ({
        documentId: row["document_id"],
        title: row["title"],
        revision: row["revision"],
        changeSummary: row["change_summary"],
        sections: JSON.parse(String(row["sections_json"] ?? "null")),
        citations,
        createdAt: row["created_at"],
      })),
    };
  });

  // P0-5: workspace snapshot ingest — Aviarchy pushes project files under
  // its binding BEFORE submitting a run, so the run's sourceScopeIds
  // resolve under the binding's deterministic project scope. Digest
  // dedupe: re-uploading identical content replays the same version.
  app.post("/api/v1/integrations/aviarchy/bindings/:bindingId/sources/snapshot", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:runs:submit");
    if (!principal) return;
    const { bindingId } = request.params as { bindingId: string };
    const binding = db.prepare(
      "SELECT id, project_id FROM project_bindings WHERE id = ? AND service_principal_id = ? AND state = 'active'",
    ).get(bindingId, principal.id) as { id: string; project_id: string | null } | undefined;
    if (!binding) return sendError(reply, 404, "binding_not_found", "The referenced binding does not exist for this service principal");
    const parsed = SourceSnapshotRequest.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, "invalid_request", parsed.error.message);
    const body = parsed.data;
    // Path-traversal and size bounds: a snapshot is workspace material,
    // never an archive-slip write primitive.
    for (const file of body.files) {
      if (file.path.includes("..") || file.path.startsWith("/") || file.path.includes("\\")) {
        return sendError(reply, 400, "invalid_request", `path escapes the snapshot root: ${file.path}`);
      }
    }
    // Digest matches the snapshot composite the ingest builds
    // (sha256 of "path:fileSha256" lines) so a re-upload of IDENTICAL
    // content replays the same version — dedupe by construction.
    const digest = body.contentDigest ?? nodeCreateHash("sha256")
      .update(
        body.files
          .map((f) => `${f.path}:${nodeCreateHash("sha256").update(f.content, "utf8").digest("hex")}`)
          .join("\n"),
      )
      .digest("hex");
    const existing = db.prepare(
      "SELECT v.id AS version_id, v.source_id FROM source_versions v JOIN sources s ON (v.source_id = s.id) WHERE s.project_id = ? AND s.title = ? AND v.content_hash = ? ORDER BY v.observed_at DESC LIMIT 1",
    ).get(binding.project_id, body.title, digest) as { version_id: string; source_id: string } | undefined;
    if (existing) {
      return reply.code(200).send({ sourceId: existing.source_id, versionId: existing.version_id, replayed: true });
    }
    const record = ctx.sources.createSource({
      chatId: null,
      projectId: binding.project_id,
      title: body.title,
      kind: "text",
      origin: "aviarchy",
      locator: `aviarchy://${bindingId}/${body.title}`,
      accessScope: "project",
    });
    persistSource(db, record);
    const snapshot = await ctx.sources.ingest({
      sourceId: record.id,
      pages: body.files.map((f) => ({ path: f.path, text: f.content })),
    });
    persistSnapshot(db, ctx.blobs, snapshot);
    return reply.code(201).send({ sourceId: record.id, versionId: snapshot.versionId, replayed: false });
  });

  // U-1: binding-scoped live observation — the same SSE frames the
  // in-app run view streams (status, deltas, tool/evidence/usage,
  // terminal), replayable from a cursor so a reconnect never misses.
  app.get("/api/v1/integrations/aviarchy/bindings/:bindingId/runs/:runId/events", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:runs:read");
    if (!principal) return;
    const { bindingId, runId } = request.params as { bindingId: string; runId: string };
    const run = db.prepare(
      "SELECT r.id, r.state, r.state_version FROM runs r JOIN project_bindings b ON (r.binding_id = b.id) WHERE r.id = ? AND r.binding_id = ? AND b.service_principal_id = ?",
    ).get(runId, bindingId, principal.id) as { id: string; state: string; state_version: number } | undefined;
    if (!run) return sendError(reply, 404, "run_not_found", "The referenced run does not exist for this binding");
    const lastEventIdHeader = request.headers["last-event-id"];
    const afterSeqRaw = (request.query as { afterSeq?: string }).afterSeq;
    const raw = typeof lastEventIdHeader === "string" ? lastEventIdHeader : afterSeqRaw;
    const afterSeq = Number.parseInt(raw ?? "0", 10) || 0;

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
    // H-2: ONE close handler; it ends the stream through finish() so the
    // keepalive interval and bus subscription are always released.
    request.raw.on("close", () => {
      closed = true;
      finish?.();
    });
    // PERF-2 + H-2: backpressure-safe frame writes via the shared helper —
    // awaits drain without leaking close/drain/error listeners per frame.
    const sendFrame = (seq: number, type: string, at: string, payload: unknown): Promise<void> =>
      writeSseFrame(reply.raw, request.raw, () => closed, seq, type, at, payload);
    const flush = async (): Promise<void> => {
      for (;;) {
        if (closed) return;
        const events = repo.runs.listEvents(runId, cursor);
        if (events.length === 0) return;
        for (const e of events) await sendFrame(e.seq, e.type, e.at, JSON.parse(e.payload_json));
        cursor = events[events.length - 1]!.seq;
        if (events.length >= 500) await new Promise((r) => setImmediate(r));
      }
    };
    await flush();
    let current = db.prepare("SELECT state FROM runs WHERE id = ?").get(runId) as { state: string } | undefined;
    if (!current || TERMINAL_STATES.has(current.state)) {
      reply.raw.end();
      return reply;
    }
    // Event-driven streaming (audit Perf-4, same design as the in-app
    // route): bus notifications flush after each commit; the 5s timer is
    // only a keepalive/safety net. Replaces the 250 ms SQLite poll.
    let ended = false;
    let ticks = 0;
    let keepalive: NodeJS.Timeout | null = null;
    let unsub: (() => void) | null = null;
    // H-2: bounded stream lifetime — a paused run must not hold the socket
    // and timer forever. At the cap we end the stream; SSE clients
    // reconnect with Last-Event-ID and resume from the cursor.
    const MAX_SSE_TICKS_LOCAL = MAX_SSE_TICKS;
    finish = (): void => {
      if (ended) return;
      ended = true;
      unsub?.();
      if (keepalive != null) {
        clearInterval(keepalive);
        keepalive = null;
      }
      reply.raw.end();
    };
    let flushing = false;
    let pending = false;
    const terminal = async (): Promise<boolean> => {
      current = db.prepare("SELECT state FROM runs WHERE id = ?").get(runId) as { state: string } | undefined;
      if (!current || TERMINAL_STATES.has(current.state)) {
        await flush();
        return true;
      }
      return false;
    };
    const onWake = (): void => {
      if (closed || ended || flushing) {
        pending = flushing;
        return;
      }
      flushing = true;
      void (async () => {
        try {
          await flush();
          if (await terminal()) {
            finish();
            return;
          }
        } catch {
          finish();
          return;
        }
        flushing = false;
        if (pending && !closed && !ended) {
          pending = false;
          onWake();
        }
      })();
    };
    unsub = repo.runs.eventBus.subscribe(runId, onWake);
    // Recurring fallback (audit round-3, same rationale as the in-app
    // route): re-check state every 5 s and emit a real SSE keepalive so a
    // missed wake or a proxy idle timeout cannot strand the stream.
    keepalive = setInterval(() => {
      // Fix 4 (audit): a destroyed/ended socket ends the stream instead of
      // letting the write throw on every tick.
      if (closed || ended || reply.raw.destroyed || reply.raw.writableEnded) {
        finish();
        return;
      }
      ticks += 1;
      if (ticks >= MAX_SSE_TICKS_LOCAL) {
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
    if (await terminal()) {
      finish();
      return reply;
    }
    return reply;
  });

  // U-1: binding-scoped run control — pause | resume | steer | cancel on
  // a run this principal's binding owns, delegating to the same durable
  // control path as the in-app actions.
  app.post("/api/v1/integrations/aviarchy/bindings/:bindingId/runs/:runId/actions", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:runs:submit");
    if (!principal) return;
    const { bindingId, runId } = request.params as { bindingId: string; runId: string };
    const body = request.body as { action?: string; text?: string; commandId?: string } | null;
    const action = body?.action;
    if (action !== "pause" && action !== "resume" && action !== "steer" && action !== "cancel") {
      return sendError(reply, 400, "invalid_request", "action must be one of pause | resume | steer | cancel");
    }
    const run = db.prepare(
      "SELECT r.id, r.state, r.state_version FROM runs r JOIN project_bindings b ON (r.binding_id = b.id) WHERE r.id = ? AND r.binding_id = ? AND b.service_principal_id = ?",
    ).get(runId, bindingId, principal.id) as { id: string; state: string; state_version: number } | undefined;
    if (!run) return sendError(reply, 404, "run_not_found", "The referenced run does not exist for this binding");
    // Revocation policy: resume/steer are new work on existing runs — a
    // revoked binding cannot drive the run forward. Cancel remains the only
    // emergency stop; pause is a control action a revoked binding must not
    // exercise on a run it can no longer resume (runControlAllowed contract
    // at the predicate definition is authoritative — no per-route exceptions).
    if (!runControlAllowed(db, bindingId, principal.id, action)) {
      return sendError(reply, 403, "binding_revoked", "The referenced binding is revoked; only cancel is available");
    }
    if (action === "pause") {
      if (run.state !== "running" && run.state !== "queued") {
        return sendError(reply, 422, "invalid_state", `Run is ${run.state}; only a running or queued run can pause`);
      }
      db.prepare(
        "INSERT INTO run_control (run_id, paused, next_stage_index, active_elapsed_ms, command_seq, updated_at) VALUES (?, 1, 0, 0, 0, ?) ON CONFLICT(run_id) DO UPDATE SET paused = 1, updated_at = excluded.updated_at",
      ).run(runId, new Date().toISOString());
      return { ok: true, action };
    }
    if (action === "resume") {
      const ctrl = db.prepare("SELECT paused FROM run_control WHERE run_id = ?").get(runId) as { paused: number } | undefined;
      if (!ctrl?.paused || run.state !== "paused") return sendError(reply, 422, "invalid_state", `Run is ${run.state}; only a paused run can resume`);
      db.prepare("UPDATE run_control SET paused = 0, updated_at = ? WHERE run_id = ?").run(new Date().toISOString(), runId);
      db.prepare("UPDATE runs SET state = 'queued', state_version = state_version + 1 WHERE id = ? AND state = 'paused'").run(runId);
      // P0-E: a queued run nobody enqueues is a zombie — wake the worker.
      ctx.enqueueRun?.(runId);
      return { ok: true, action };
    }
    if (action === "steer") {
      if (run.state !== "running" && run.state !== "paused") {
        return sendError(reply, 422, "invalid_state", `Run is ${run.state}; steering applies to running or paused runs`);
      }
      const text = body?.text;
      const commandId = body?.commandId;
      if (!text || typeof text !== "string" || !commandId || typeof commandId !== "string") {
        return sendError(reply, 422, "invalid_request", "steer requires text and commandId");
      }
      const seqRow = db.prepare("SELECT COALESCE(MAX(seq),0) AS n FROM run_commands WHERE run_id = ?").get(runId) as { n: number };
      const scopedId = `${runId}:${commandId}`;
      try {
        db.prepare("INSERT INTO run_commands (id, run_id, seq, action, payload_json, applied, created_at) VALUES (?, ?, ?, 'steer', ?, 0, ?)")
          .run(scopedId, runId, seqRow.n + 1, JSON.stringify({ text }), new Date().toISOString());
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        if (msg.includes("UNIQUE") || msg.includes("PRIMARY KEY")) return { ok: true, action };
        throw err;
      }
      return { ok: true, action };
    }
    // cancel
    const res = repo.runs.cancelRunAtomic(runId, run.state_version, "cancelled by Aviarchy");
    if (!res.ok) {
      return sendError(reply, res.reason === "already_terminal" ? 409 : 409, "invalid_state", `Run is ${run.state}`);
    }
    ctx.cancelRun(runId);
    for (const child of db.prepare("SELECT id, state_version FROM runs WHERE parent_run_id = ? OR root_run_id = ?").all(runId, runId) as Array<{ id: string; state_version: number }>) {
      repo.runs.cancelRunAtomic(child.id, child.state_version, "cancelled by Aviarchy (child)");
      ctx.cancelRun(child.id);
    }
    return { ok: true, action: "cancel" };
  });

  app.post("/api/v1/integrations/aviarchy/runs", async (request, reply) => {
    const principal = requireScope(request, reply, "aviarchy:runs:submit");
    if (!principal) return;
    const parsed = RunSubmissionRequest.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, "invalid_request", parsed.error.message);
    const body = parsed.data;

    // Idempotency-first (mirrors the turn path): an accepted submission
    // replays even if the binding was revoked since — the acceptance facts
    // are durable; a mismatched key is a conflict, never a new run.
    // Machine principals are not user rows: the run attributes to the
    // server's owner account (the bootstrap user), with the principal
    // recorded in the frozen input and message settings for audit.
    const ownerRow = db.prepare("SELECT id FROM users ORDER BY created_at ASC LIMIT 1").get() as { id: string } | undefined;
    const userId: string | undefined = ownerRow?.id;
    if (!userId) return sendError(reply, 503, "no_owner", "No owner user exists to attribute the submitted run");
    // The idempotency key is namespaced by principal: two service principals
    // (or a human turn) sharing a raw key must never collide or leak runs
    // across principals. The digest includes the principal id for the same
    // reason.
    const scopedKey = `sp:${principal.id}:run:${body.idempotencyKey}`;
    const requestDigest = createHash("sha256").update(JSON.stringify({ op: "aviarchy_run_submit", principalId: principal.id, body })).digest("hex");
    // The WHOLE acceptance path runs inside ONE transaction: replay/conflict
    // reads, binding authority, catalog resolution, chat/branch creation,
    // source freezing, decode validation, and every insert commit or roll
    // back together. A validation failure can never leave an orphaned chat,
    // and concurrent duplicate submissions serialize on the idempotency key
    // (UNIQUE) instead of racing to a 500.
    const submit = db.transaction((): { status: number; kind: string; payload?: Record<string, unknown>; errorPayload?: { code: string; message: string; details?: Record<string, unknown> } } => {
      // Idempotency-first (mirrors the turn path): an accepted submission
      // replays even if the binding was revoked since — the acceptance facts
      // are durable; a mismatched key is a conflict, never a new run.
      const prior = db.prepare("SELECT request_digest, response_json FROM idempotency WHERE user_id = ? AND key = ?").get(userId, scopedKey) as { request_digest: string; response_json: string } | undefined;
      if (prior) {
        if (prior.request_digest === requestDigest) return { status: 202, kind: "replay", payload: { ...JSON.parse(prior.response_json), replayed: true } };
        return { status: 409, kind: "idempotency_conflict", errorPayload: { code: "idempotency_conflict", message: "Idempotency key reused with a different payload" } };
      }

      // Authority: the binding must exist, be ACTIVE, and belong to THIS
      // principal. The project ref is derived from the binding — a client
      // never asserts one.
      const binding = db.prepare("SELECT id, state FROM project_bindings WHERE id = ? AND service_principal_id = ?").get(body.bindingId, principal.id) as { id: string; state: string } | undefined;
      if (!binding) return { status: 404, kind: "binding_not_found", errorPayload: { code: "binding_not_found", message: "The referenced binding does not exist for this service principal" } };
      if (binding.state !== "active") return { status: 403, kind: "binding_inactive", errorPayload: { code: "binding_inactive", message: "The referenced binding is revoked; new runs are refused" } };

      // The model must resolve in the catalog with a live connection; the
      // frozen revision pins the transport the same way turn acceptance does.
      const catalogRow = db.prepare("SELECT connection_id, model_id FROM models WHERE id = ?").get(body.modelRefId) as { connection_id: string; model_id: string } | undefined;
      if (!catalogRow) return { status: 422, kind: "unknown_model", errorPayload: { code: "unknown_model", message: "modelRefId does not resolve in the catalog", details: { modelRefId: body.modelRefId } } };
      // R-5: the connection is resolved BEFORE the effort selection so the
      // frozen wire field matches submit-turn.ts (reasoning_effort for
      // chat_completions) instead of relying on adapter-side normalization.
      const connection = db.prepare("SELECT kind, enabled FROM connections WHERE id = ?").get(catalogRow.connection_id) as { kind: string; enabled: number } | undefined;
      if (!connection || connection.enabled === 0) return { status: 422, kind: "connection_unavailable", errorPayload: { code: "connection_unavailable", message: "The model's connection is missing or disabled" } };
      // U-2: the effort selection resolves AT ACCEPTANCE and freezes into
      // the job — an explicit effort the model cannot honour is a 422
      // here, never a silent degradation at claim time.
      const effortRes = resolveModelEffort({
        db,
        connectionId: catalogRow.connection_id,
        modelId: catalogRow.model_id,
        connectionKind: connection.kind as ConnectionKind,
        requestedEffort: body.effort,
        detail: body.detail,
        workScope: body.workScope,
        text: body.objective,
      });
      if (!effortRes.ok) {
        return { status: 422, kind: "incompatible_effort", errorPayload: { code: "incompatible_effort", message: effortRes.message } };
      }
      // The revision is the connection's OWN monotonic config_revision column —
      // exactly what getConnectionRevision() reads for turn acceptance.
      const revision = db.prepare("SELECT config_revision AS revision FROM connections WHERE id = ?").get(catalogRow.connection_id) as { revision: number } | undefined;
      if (!revision) return { status: 422, kind: "connection_unavailable", errorPayload: { code: "connection_unavailable", message: "The model's connection has no frozen configuration revision" } };

      // Target chat: an existing chat owned by the integration, or a new one
      // (projected under the binding's project ref for traceability).
      let chatId = body.chatId;
      if (chatId) {
        const chat = db.prepare("SELECT id FROM chats WHERE id = ?").get(chatId);
        if (!chat) return { status: 404, kind: "chat_not_found", errorPayload: { code: "chat_not_found", message: "The referenced chat does not exist" } };
      } else {
        const newChatId = "chat_" + randomUUID();
        // P0-5: the chat is projected under the binding's deterministic
        // project so binding-scoped sources resolve for every run.
        const bindingProject = db.prepare("SELECT project_id FROM project_bindings WHERE id = ?").get(body.bindingId) as { project_id: string | null } | undefined;
        db.prepare("INSERT INTO chats (id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
          .run(newChatId, bindingProject?.project_id ?? null, "Aviarchy: " + body.objective.slice(0, 50), new Date().toISOString(), new Date().toISOString());
        chatId = newChatId;
      }
      const branch = db.prepare("SELECT id, head_message_id FROM branches WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1").get(chatId) as { id: string; head_message_id: string | null } | undefined
        ?? (() => {
          const id = "branch_" + randomUUID();
          db.prepare("INSERT INTO branches (id, chat_id, parent_id, head_message_id, created_at) VALUES (?, ?, NULL, NULL, ?)").run(id, chatId, new Date().toISOString());
          return { id, head_message_id: null as string | null };
        })();

      // Sources must exist, be in scope for the target chat, and have an
      // indexed snapshot version BEFORE any mutation — same discipline as
      // turn acceptance (§1 F).
      const chatProject = db.prepare("SELECT project_id FROM chats WHERE id = ?").get(chatId) as { project_id: string | null } | undefined;
      const sourceRes = resolveFrozenSources(ctx, { chatId, projectId: chatProject?.project_id ?? null, sourceScopeIds: body.sourceScopeIds });
      if (!sourceRes.ok) return { status: sourceRes.outcome === "not_found" ? 404 : 422, kind: "invalid_sources", errorPayload: { code: "invalid_sources", message: sourceRes.message } };
      const sourceVersionIds = sourceRes.refs.map((r) => r.versionId);

    const now = new Date().toISOString();
    const userMessageId = "msg_" + randomUUID();
    const assistantMessageId = "msg_" + randomUUID();
    const runId = "run_" + randomUUID();
    const frozen = buildAcceptedInput({
      operation: "turn",
      payload: {
        text: body.objective,
        workScope: body.workScope,
        detail: body.detail,
        connectionId: catalogRow.connection_id,
        modelId: catalogRow.model_id,
        connectionConfigRevision: revision.revision,
        sourceScopeIds: body.sourceScopeIds,
        sourceVersionIds,
        sourceRefs: sourceRes.refs,
        liveTools: false,
        acceptedTools: [],
        acceptedToolBindings: [],
        // U-2: the resolved selection freezes — the worker re-resolves
        // nothing, so what Aviarchy accepted is exactly what runs.
        effortSelection: effortRes.selection,
        // §behavioral: integration-created runs carry the owner default
        // (review P1-A). Machine principals do not choose methodology; the
        // resolved snapshot freezes here inside the acceptance transaction.
        behavioralPolicy: resolveBehavioralPolicy(
          db,
          userId,
          null,
          INVESTIGATION_STAGES,
        ).accepted,
        ...(body.writeFormat && body.workScope === "write" ? { writeFormat: body.writeFormat } : {}),
        ...(body.subagents ? { subagents: body.subagents } : {}),
        aviarchy: { bindingId: binding.id, principalId: principal.id },
      },
    });
      // Acceptance contract: the frozen job MUST decode as executable before
      // any row is written — a job the worker would fail at claim time is
      // rejected here instead (fail-closed at the boundary).
      const decodeCheck = decodeAcceptedInput(JSON.stringify(frozen));
      if (!decodeCheck.executable) return { status: 422, kind: "unacceptable_input", errorPayload: { code: "unacceptable_input", message: "The constructed job failed acceptance validation", details: { reason: decodeCheck.reason, message: decodeCheck.message } } };

      {
      const head = (db.prepare("SELECT head_message_id FROM branches WHERE id = ?").get(branch.id) as { head_message_id: string | null }).head_message_id;
      db.prepare("INSERT INTO messages (id, chat_id, branch_id, parent_message_id, role, content, status, settings_json, usage_json, context_excluded, created_at) VALUES (?, ?, ?, ?, 'user', ?, 'complete', ?, NULL, 0, ?)")
        .run(userMessageId, chatId, branch.id, head, body.objective, JSON.stringify({ aviarchy: { principalId: principal.id, bindingId: binding.id } }), now);
      // Full-text index mirrors the conversations repo contract (search
      // parity for integration-created turns).
      db.prepare("INSERT INTO message_fts (message_id, content) VALUES (?, ?)").run(userMessageId, body.objective);
      db.prepare("UPDATE branches SET head_message_id = ? WHERE id = ?").run(userMessageId, branch.id);
      db.prepare("INSERT INTO messages (id, chat_id, branch_id, parent_message_id, role, content, status, settings_json, usage_json, context_excluded, created_at) VALUES (?, ?, ?, ?, 'assistant', '', 'streaming', ?, NULL, 0, ?)")
        .run(assistantMessageId, chatId, branch.id, userMessageId, JSON.stringify({ aviarchy: { principalId: principal.id }, workScope: body.workScope }), now);
      db.prepare("UPDATE branches SET head_message_id = ? WHERE id = ?").run(assistantMessageId, branch.id);
      db.prepare("UPDATE chats SET active_branch_id = ?, updated_at = ? WHERE id = ?").run(branch.id, now, chatId);
      // `frozen` is the buildAcceptedInput OBJECT; the column stores its
      // JSON form. Passing the raw object made better-sqlite3 treat the
      // argument list as object-binding form — "Too few parameter values".
      db.prepare(
        "INSERT INTO runs (id, chat_id, branch_id, parent_message_id, state, state_version, work_scope, connection_id, model_id, binding_id, budget_json, frozen_input_json, consumed_json, lease_owner, lease_expires_at, fencing_generation, error, created_at, started_at, finished_at) VALUES (?, ?, ?, ?, 'queued', 1, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL, ?, NULL, NULL)",
      ).run(
        runId, chatId, branch.id, userMessageId, body.workScope, catalogRow.connection_id, catalogRow.model_id, binding.id,
        JSON.stringify(defaultBudgetFor(body.workScope as WorkScope)), JSON.stringify(frozen),
        JSON.stringify({ modelCalls: 0, toolReads: 0, activeWallClockMs: 0, inputTokens: 0, outputTokens: 0 }), now,
      );

      db.prepare("UPDATE runs SET assistant_message_id = ? WHERE id = ?").run(assistantMessageId, runId);
      // The stored payload is the EXACT public response body (minus the
      // replay flag) so a replay returns an identical shape.
      const publicPayload = { runId, chatId, branchId: branch.id, bindingId: binding.id, workScope: body.workScope };
      db.prepare("INSERT INTO idempotency (id, user_id, key, request_digest, response_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run("idem_" + randomUUID(), userId, scopedKey, requestDigest, JSON.stringify(publicPayload), now);
      return { status: 202, kind: "created", payload: { ...publicPayload, replayed: false } };
      }
    });
    const result = submit();
    if (result.kind === "created") {
      ctx.enqueueRun?.(result.payload?.runId as string);
      return reply.code(result.status).send(result.payload);
    }
    if (result.errorPayload) {
      return sendError(reply, result.status, result.errorPayload.code, result.errorPayload.message, result.errorPayload.details);
    }
    return reply.code(result.status).send(result.payload);
  });

  // ---------------------------------------------------------------------------
  // W1: binding-scoped reads for Aviarchy's native Research surface —
  // multi-turn threads, documents (+ optimistic-concurrency revisions),
  // branch decisions (+ reversal), and context budget preview. Every route
  // re-verifies binding ownership (id + service_principal_id) before any
  // row leaves the server; authority never exceeds the binding.
  // ---------------------------------------------------------------------------

  // PERF-1: the former bindingOwnedChatIds + `IN (${placeholders})` list
  // shape had two failure modes: an unbounded DISTINCT scan on every call
  // and a bind-parameter crash past SQLite's cap (~999/32766 chats).
  // Single-chat routes now use an O(1) EXISTS check; the list route uses
  // one paginated CTE with pre-aggregated counts (no correlated subqueries,
  // no IN list at all).

  // Binding revocation policy (audit round-3), encoded centrally:
  //  - requiresActiveBinding: new work (new runs, new receipts, new source
  //    snapshots, context preview) — a revoked binding cannot start anything.
  //  - runControlAllowed: resume/steer are NEW work on existing runs —
  //    blocked after revocation. Cancel remains an emergency stop (allowed).
  //  - Historic readback (runs, events, artifacts, documents, decisions,
  //    chats/messages) stays available after revocation for audit purposes;
  //    the accepted-receipt replay exception is unchanged.
}
