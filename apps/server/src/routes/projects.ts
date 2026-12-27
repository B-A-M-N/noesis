import { z } from "zod";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { CreateProjectRequest, MemoryRequest, PinRequest, PinUpdateRequest } from "@noesis/contracts";
import { newId } from "@noesis/sources/util";
import type { ServerContext } from "../context.js";
import type { Repository } from "../db/repository.js";
import { redactSecrets } from "../storage/vault.js";
import { validate, notFound, unprocessable } from "./http.js";

function currentUser(request: FastifyRequest): string {
  return (request as FastifyRequest & { user: { id: string } }).user.id;
}

const UpdateProjectRequest = z.object({
  name: z.string().min(1).max(200).optional(),
  instructions: z.string().max(50_000).nullable().optional(),
  icon: z.string().max(32).nullable().optional(),
  color: z.string().max(32).nullable().optional(),
  defaultModelRefId: z.string().max(128).nullable().optional(),
  archived: z.boolean().optional(),
});

const UpdateMemoryRequest = z.object({
  content: z.string().min(1).max(5000),
});

/** Projects, Memories, and Pins routes (§3.4, §3.5, §5). */
export function registerProjectAndMemoryRoutes(
  app: FastifyInstance,
  ctx: Pick<ServerContext, "db" | "cancelRun">,
  repo: Repository,
): void {
  // --- Projects ---

  app.get("/api/v1/projects", async (request) => {
    const includeArchived = (request.query as { includeArchived?: string }).includeArchived === "1";
    const rows = ctx.db
      .prepare(
        `SELECT p.*,
           (SELECT COUNT(*) FROM chats c WHERE c.project_id = p.id AND c.temporary = 0 AND c.archived = 0) AS chat_count
         FROM projects p
         ${includeArchived ? "" : "WHERE p.archived = 0"}
         ORDER BY p.updated_at DESC, p.created_at DESC`,
      )
      .all() as Array<Record<string, unknown>>;
    return { projects: rows.map(redactSecrets) };
  });

  app.get("/api/v1/projects/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const project = ctx.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!project) return notFound(reply, "Project not found");
    const chats = ctx.db
      .prepare("SELECT * FROM chats WHERE project_id = ? AND temporary = 0 ORDER BY pinned DESC, updated_at DESC")
      .all(id) as Array<Record<string, unknown>>;
    const sources = ctx.db
      .prepare("SELECT * FROM sources WHERE project_id = ? ORDER BY updated_at DESC")
      .all(id) as Array<Record<string, unknown>>;
    const documents = ctx.db
      .prepare(
        `SELECT d.* FROM documents d JOIN chats c ON c.id = d.chat_id
         WHERE c.project_id = ? ORDER BY d.updated_at DESC`,
      )
      .all(id) as Array<Record<string, unknown>>;
    const memories = ctx.db
      .prepare("SELECT * FROM memories WHERE user_id = ? AND scope = 'project' AND scope_id = ? ORDER BY updated_at DESC")
      .all(currentUser(request), id) as Array<Record<string, unknown>>;
    return {
      project: redactSecrets(project),
      chats: chats.map(redactSecrets),
      sources: sources.map(redactSecrets),
      documents: documents.map(redactSecrets),
      memories: memories.map(redactSecrets),
    };
  });

  app.post("/api/v1/projects", async (request, reply) => {
    const body = validate(CreateProjectRequest, request.body, reply);
    if (!body) return;
    if (body.defaultModelRefId != null) {
      const modelRow = ctx.db.prepare("SELECT id FROM models WHERE id = ?").get(body.defaultModelRefId);
      if (!modelRow) return unprocessable(reply, "Referenced default model does not exist in the catalog");
    }
    const id = newId("proj");
    const now = new Date().toISOString();
    ctx.db
      .prepare(
        `INSERT INTO projects (id, name, instructions, icon, color, default_model_ref_id, archived, allowed_connection_ids, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
      )
      .run(id, body.name, body.instructions ?? "", body.icon ?? null, body.color ?? null, body.defaultModelRefId ?? null, now, now);
    const created = ctx.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as Record<string, unknown>;
    return reply.code(201).send({ project: redactSecrets(created) });
  });

  app.patch("/api/v1/projects/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(UpdateProjectRequest, request.body, reply);
    if (!body) return;
    const existing = ctx.db.prepare("SELECT id FROM projects WHERE id = ?").get(id);
    if (!existing) return notFound(reply, "Project not found");

    const fields: string[] = ["updated_at = ?"];
    const values: unknown[] = [new Date().toISOString()];
    if (body.name !== undefined) { fields.push("name = ?"); values.push(body.name); }
    if (body.instructions !== undefined) { fields.push("instructions = ?"); values.push(body.instructions ?? ""); }
    if (body.icon !== undefined) { fields.push("icon = ?"); values.push(body.icon); }
    if (body.color !== undefined) { fields.push("color = ?"); values.push(body.color); }
    if (body.defaultModelRefId !== undefined) {
      if (body.defaultModelRefId != null) {
        const modelRow = ctx.db.prepare("SELECT id FROM models WHERE id = ?").get(body.defaultModelRefId);
        if (!modelRow) return unprocessable(reply, "Referenced default model does not exist in the catalog");
      }
      fields.push("default_model_ref_id = ?");
      values.push(body.defaultModelRefId);
    }
    if (body.archived !== undefined) { fields.push("archived = ?"); values.push(body.archived ? 1 : 0); }
    values.push(id);
    ctx.db.prepare(`UPDATE projects SET ${fields.join(", ")} WHERE id = ?`).run(...values);
    const updated = ctx.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as Record<string, unknown>;
    return { project: redactSecrets(updated) };
  });

  app.delete("/api/v1/projects/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const deleteChats = (request.query as { deleteChats?: string }).deleteChats === "1";
    const existing = ctx.db.prepare("SELECT id FROM projects WHERE id = ?").get(id);
    if (!existing) return notFound(reply, "Project not found");

    const tx = ctx.db.transaction(() => {
      // Contract v1.1 §1.1(5)/§6: deleting the Noesis project must close
      // NEW Aviarchy work without erasing history. Bindings whose runs (or
      // chats) belong to this project are soft-revoked FIRST — `runs`
      // carries no project column, so the link runs → chats → project_id
      // only resolves BEFORE the chats are deleted (deleteChats=1 removes
      // the rows entirely) or detached (deleteChats=0 NULLs the link).
      // Bindings are never hard-deleted: receipts reference them
      // (ON DELETE RESTRICT) and binding identity is historical. Accepted
      // receipts stay replayable after revocation (idempotency-first).
      const hasBindings = ctx.db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_bindings'",
      ).get();
      if (hasBindings) {
        const now = new Date().toISOString();
        ctx.db.prepare(
          `UPDATE project_bindings
           SET state = 'revoked', revoked_at = COALESCE(revoked_at, ?)
           WHERE state = 'active'
             AND id IN (
               SELECT DISTINCT r.binding_id
               FROM runs r
               JOIN chats c ON c.id = r.chat_id
               WHERE c.project_id = ? AND r.binding_id IS NOT NULL
             )`,
        ).run(now, id);
      }
      if (deleteChats) {
        const chats = ctx.db.prepare("SELECT id FROM chats WHERE project_id = ?").all(id) as Array<{ id: string }>;
        for (const c of chats) {
          // Cancel active work through the worker, then the ONE deletion
          // path (shared with explicit delete and TTL expiry).
          for (const run of ctx.db
            .prepare("SELECT id, state, state_version FROM runs WHERE chat_id = ?")
            .all(c.id) as Array<{ id: string; state: string; state_version: number }>) {
            if (["queued", "running", "pausing", "paused", "waiting_input"].includes(run.state)) {
              ctx.db.prepare("UPDATE runs SET state = 'cancelled', state_version = state_version + 1, error = 'project deleted' WHERE id = ? AND state_version = ?").run(run.id, run.state_version);
              ctx.cancelRun(run.id);
            }
          }
          repo.conversations.deleteChat(c.id);
        }
      } else {
        // Detach chats safely so history survives project deletion.
        ctx.db.prepare("UPDATE chats SET project_id = NULL WHERE project_id = ?").run(id);
      }
      ctx.db.prepare("DELETE FROM memories WHERE scope = 'project' AND scope_id = ?").run(id);
      ctx.db.prepare("DELETE FROM pins WHERE scope = 'project' AND scope_id = ?").run(id);
      // Binding soft-revocation already ran at the TOP of this transaction
      // (before chat deletion/detachment), where the runs → chats →
      // project_id join still resolves (Contract §1.1(5)/§6: new work
      // fail-closed, receipts stay replayable). Nothing to do here.
      ctx.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
    });
    tx();
    return { ok: true, deletedChats: deleteChats };
  });

  // --- Memories (user-approved, inspectable, editable) ---

  app.get("/api/v1/memories", async (request) => {
    const userId = currentUser(request);
    const q = request.query as { scope?: string; scopeId?: string };
    let rows: Array<Record<string, unknown>>;
    if (q.scope && q.scopeId) {
      rows = ctx.db
        .prepare("SELECT * FROM memories WHERE user_id = ? AND scope = ? AND scope_id = ? ORDER BY updated_at DESC")
        .all(userId, q.scope, q.scopeId) as Array<Record<string, unknown>>;
    } else if (q.scope) {
      rows = ctx.db
        .prepare("SELECT * FROM memories WHERE user_id = ? AND scope = ? ORDER BY updated_at DESC")
        .all(userId, q.scope) as Array<Record<string, unknown>>;
    } else {
      rows = ctx.db
        .prepare("SELECT * FROM memories WHERE user_id = ? ORDER BY updated_at DESC")
        .all(userId) as Array<Record<string, unknown>>;
    }
    return { memories: rows.map(redactSecrets) };
  });

  app.post("/api/v1/memories", async (request, reply) => {
    const body = validate(MemoryRequest, request.body, reply);
    if (!body) return;
    const scopeId = body.scopeId ?? null;
    if (body.scope === "global") {
      if (scopeId != null) return unprocessable(reply, "Global memories must not specify a scopeId");
    } else if (body.scope === "project") {
      if (!scopeId) return unprocessable(reply, "Project memories require a scopeId");
      if (!ctx.db.prepare("SELECT id FROM projects WHERE id = ?").get(scopeId)) {
        return notFound(reply, "Project not found");
      }
    } else if (body.scope === "chat") {
      if (!scopeId) return unprocessable(reply, "Chat memories require a scopeId");
      if (!ctx.db.prepare("SELECT id FROM chats WHERE id = ?").get(scopeId)) {
        return notFound(reply, "Chat not found");
      }
    }
    const userId = currentUser(request);
    const now = new Date().toISOString();
    const id = newId("mem");
    ctx.db
      .prepare("INSERT INTO memories (id, user_id, content, scope, scope_id, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'user', ?, ?)")
      .run(id, userId, body.content, body.scope, scopeId, now, now);
    return reply.code(201).send({ memory: { id, content: body.content, scope: body.scope, scopeId } });
  });

  app.patch("/api/v1/memories/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(UpdateMemoryRequest, request.body, reply);
    if (!body) return;
    const userId = currentUser(request);
    const res = ctx.db
      .prepare("UPDATE memories SET content = ?, updated_at = ? WHERE id = ? AND user_id = ?")
      .run(body.content, new Date().toISOString(), id, userId);
    if (res.changes === 0) return notFound(reply, "Memory not found");
    return { ok: true };
  });

  app.delete("/api/v1/memories/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const userId = currentUser(request);
    const result = ctx.db.prepare("DELETE FROM memories WHERE id = ? AND user_id = ?").run(id, userId);
    if (result.changes === 0) return notFound(reply, "Memory not found");
    return { ok: true };
  });

  // --- Pins (context controls) ---

  app.get("/api/v1/pins", async (request) => {
    const q = request.query as { scope?: string; scopeId?: string };
    if (q.scope && q.scopeId) {
      const rows = ctx.db
        .prepare("SELECT * FROM pins WHERE scope = ? AND scope_id = ? ORDER BY created_at ASC")
        .all(q.scope, q.scopeId);
      return { pins: rows };
    }
    // Scope-only listing: bounded recent view of one scope without requiring
    // a specific scopeId (settings pin manager).
    if (q.scope && ["project", "chat", "branch"].includes(q.scope)) {
      const rows = ctx.db
        .prepare("SELECT * FROM pins WHERE scope = ? ORDER BY created_at DESC LIMIT 100")
        .all(q.scope);
      return { pins: rows };
    }
    return { pins: ctx.db.prepare("SELECT * FROM pins ORDER BY created_at DESC LIMIT 100").all() };
  });

  app.post("/api/v1/pins", async (request, reply) => {
    const body = validate(PinRequest, request.body, reply);
    if (!body) return;
    if (body.scope === "branch") {
      if (!ctx.db.prepare("SELECT id FROM branches WHERE id = ?").get(body.scopeId)) {
        return notFound(reply, "Branch not found");
      }
    } else if (body.scope === "chat") {
      if (!ctx.db.prepare("SELECT id FROM chats WHERE id = ?").get(body.scopeId)) {
        return notFound(reply, "Chat not found");
      }
    } else if (body.scope === "project") {
      if (!ctx.db.prepare("SELECT id FROM projects WHERE id = ?").get(body.scopeId)) {
        return notFound(reply, "Project not found");
      }
    }
    const id = newId("pin");
    ctx.db
      .prepare("INSERT INTO pins (id, scope, scope_id, text, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, body.scope, body.scopeId, body.text, new Date().toISOString());
    return reply.code(201).send({ pin: { id, scope: body.scope, scopeId: body.scopeId, text: body.text } });
  });

  // Audit phase 2: pin editing — the UI can manage scope-aware pins, but
  // the API was create/delete only. Ownership follows the pin's resource:
  // scope_id must still exist; the update touches text only.
  app.patch("/api/v1/pins/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(PinUpdateRequest, request.body, reply);
    if (!body) return;
    const row = ctx.db.prepare("SELECT scope, scope_id FROM pins WHERE id = ?").get(id) as
      | { scope: string; scope_id: string }
      | undefined;
    if (!row) return notFound(reply, "Pin not found");
    const exists =
      row.scope === "branch"
        ? ctx.db.prepare("SELECT 1 FROM branches WHERE id = ?").get(row.scope_id)
        : row.scope === "chat"
          ? ctx.db.prepare("SELECT 1 FROM chats WHERE id = ?").get(row.scope_id)
          : ctx.db.prepare("SELECT 1 FROM projects WHERE id = ?").get(row.scope_id);
    if (!exists) return notFound(reply, "Pin target no longer exists");
    ctx.db.prepare("UPDATE pins SET text = ? WHERE id = ?").run(body.text, id);
    return { ok: true };
  });

  app.delete("/api/v1/pins/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = ctx.db.prepare("DELETE FROM pins WHERE id = ?").run(id);
    if (res.changes === 0) return notFound(reply, "Pin not found");
    return { ok: true };
  });
}
