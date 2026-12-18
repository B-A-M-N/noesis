import { z } from "zod";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { CreateConnectionRequest, TestConnectionRequest, SaveModelCatalogRequest, type ConnectionKind } from "@noesis/contracts";
import { createAdapter } from "@noesis/providers";
import { newId } from "@noesis/sources/util";
import type { Repository } from "../db/repository.js";
import type { ServerContext } from "../context.js";
import { redactSecrets } from "../storage/vault.js";
import { validate, badRequest, notFound } from "./http.js";

function currentUser(request: FastifyRequest): string {
  return (request as FastifyRequest & { user: { id: string } }).user.id;
}

const UpdateConnectionRequest = z.object({
  name: z.string().min(1).max(100).optional(),
  baseUrl: z.string().url().optional(),
  apiKey: z.string().min(1).nullable().optional(),
  enabled: z.boolean().optional(),
  defaultModelId: z.string().nullable().optional(),
});

/** Connections, provider presets, discovery/test, and model catalog routes (§2.2.7). */
export function registerConnectionRoutes(
  app: FastifyInstance,
  ctx: Pick<ServerContext, "db" | "vault">,
  repo: Repository,
): void {
  app.get("/api/v1/connections", async (request) => ({
    connections: repo.listConnections(currentUser(request)).map(redactSecrets),
  }));

  app.post("/api/v1/connections", async (request, reply) => {
    const body = validate(CreateConnectionRequest, request.body, reply);
    if (!body) return;
    let secretRef: string | null = null;
    if (body.apiKey) secretRef = ctx.vault.encrypt(body.apiKey);
    const id = repo.createConnection({
      name: body.name,
      kind: body.kind,
      baseUrl: body.baseUrl,
      secretRef,
      modelIds: body.modelIds,
      defaultModelId: body.defaultModelId ?? null,
      ownerUserId: currentUser(request),
    });
    return reply.code(201).send({ connection: redactSecrets(repo.getConnection(id)) });
  });

  app.patch("/api/v1/connections/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(UpdateConnectionRequest, request.body, reply);
    if (!body) return;
    const conn = repo.getConnection(id) as Record<string, unknown> | null;
    if (!conn) return notFound(reply, "Connection not found");
    const now = new Date().toISOString();
    const fields: string[] = ["updated_at = ?"];
    const values: unknown[] = [now];
    if (body.name !== undefined) { fields.push("name = ?"); values.push(body.name); }
    if (body.baseUrl !== undefined) { fields.push("base_url = ?"); values.push(body.baseUrl); }
    if (body.apiKey !== undefined) {
      fields.push("secret_ref = ?");
      values.push(body.apiKey ? ctx.vault.encrypt(body.apiKey) : null);
    }
    if (body.enabled !== undefined) { fields.push("enabled = ?"); values.push(body.enabled ? 1 : 0); }
    if (body.defaultModelId !== undefined) { fields.push("default_model_id = ?"); values.push(body.defaultModelId); }
    values.push(id);
    ctx.db.prepare(`UPDATE connections SET ${fields.join(", ")} WHERE id = ?`).run(...values);
    return { connection: redactSecrets(repo.getConnection(id)) };
  });

  app.delete("/api/v1/connections/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = ctx.db.prepare("DELETE FROM connections WHERE id = ? AND (owner_user_id = ? OR owner_user_id IS NULL)").run(id, currentUser(request));
    if (res.changes === 0) return notFound(reply, "Connection not found");
    return { ok: true };
  });

  app.get("/api/v1/provider-presets", async () => ({
    presets: [
      { id: "freeinference-staging", label: "FreeInferenceStaging", kind: "chat_completions", baseUrl: "http://127.0.0.1:18769/staging/v1", requiresKey: false, local: true, hint: "Staging gateway on the backend host. Separate from production." },
      { id: "freeinference", label: "FreeInference", kind: "chat_completions", baseUrl: "http://127.0.0.1:18769/v1", requiresKey: false, local: true, hint: "Production gateway on the backend host." },
      { id: "opencode-go", label: "OpenCode Go", kind: "chat_completions", baseUrl: "https://opencode.ai/inference/go/openai/v1", requiresKey: true, local: false, hint: "Go subscription and Console API key. Manual model ID if listing is unavailable." },
      { id: "openrouter", label: "OpenRouter", kind: "chat_completions", baseUrl: "https://openrouter.ai/api/v1", requiresKey: true, local: false, hint: "API key from openrouter.ai" },
      { id: "nvidia-nim", label: "NVIDIA NIM", kind: "chat_completions", baseUrl: "https://integrate.api.nvidia.com/v1", requiresKey: true, local: false, hint: "Hosted NVIDIA API key and full model ID." },
      { id: "openai", label: "OpenAI", kind: "responses", baseUrl: "https://api.openai.com/v1", requiresKey: true, local: false, hint: "API key from platform.openai.com" },
      { id: "anthropic", label: "Anthropic", kind: "anthropic_messages", baseUrl: "https://api.anthropic.com/v1", requiresKey: true, local: false, hint: "Native Anthropic Messages API key from console.anthropic.com" },
      { id: "google", label: "Google Gemini", kind: "chat_completions", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", requiresKey: true, local: false, hint: "API key from aistudio.google.com" },
      { id: "ollama", label: "Ollama", kind: "chat_completions", baseUrl: "http://127.0.0.1:11434/v1", requiresKey: false, local: true, hint: "Runs on this machine (the Noesis backend host)" },
      { id: "lmstudio", label: "LM Studio", kind: "chat_completions", baseUrl: "http://127.0.0.1:1234/v1", requiresKey: false, local: true, hint: "Runs on this machine (the Noesis backend host)" },
      { id: "vllm", label: "vLLM", kind: "chat_completions", baseUrl: "http://127.0.0.1:8000/v1", requiresKey: false, local: true, hint: "Self-hosted endpoint; set the address if remote" },
      { id: "llamacpp", label: "llama.cpp", kind: "chat_completions", baseUrl: "http://127.0.0.1:8080/v1", requiresKey: false, local: true, hint: "Self-hosted endpoint; set the address if remote" },
      { id: "custom", label: "Custom compatible endpoint", kind: "chat_completions", baseUrl: "", requiresKey: false, local: false, hint: "Any OpenAI-compatible /v1 endpoint" },
    ],
  }));

  app.post("/api/v1/connections/test", async (request, reply) => {
    const body = validate(TestConnectionRequest, request.body, reply);
    if (!body) return;
    let baseUrl: string;
    let apiKey: string | undefined;
    let kind: ConnectionKind;
    if (body.connectionId) {
      const conn = repo.getConnection(body.connectionId) as Record<string, unknown> | null;
      if (!conn) return notFound(reply, "Connection not found");
      baseUrl = conn["base_url"] as string;
      kind = conn["kind"] as ConnectionKind;
      if (conn["secret_ref"]) apiKey = ctx.vault.decrypt(conn["secret_ref"] as string);
    } else {
      if (!body.baseUrl) return badRequest(reply, "baseUrl required when not using connectionId");
      baseUrl = body.baseUrl;
      kind = body.kind ?? "chat_completions";
      apiKey = body.apiKey;
    }
    const adapter = createAdapter(kind, { baseUrl, apiKey });
    try {
      const models = adapter.listModels ? await adapter.listModels() : [];
      if (body.connectionId) {
        const now = new Date().toISOString();
        for (const modelId of models) {
          ctx.db
            .prepare(
              `INSERT INTO models (id, connection_id, model_id, verified_at) VALUES (?, ?, ?, ?)
               ON CONFLICT(connection_id, model_id) DO UPDATE SET verified_at = excluded.verified_at`,
            )
            .run(newId("mdl"), body.connectionId, modelId, now);
        }
        if (models.length > 0) {
          ctx.db
            .prepare("UPDATE connections SET verified_features_json = ?, updated_at = ? WHERE id = ?")
            .run(JSON.stringify({ modelsListed: models.length, listedAt: now }), now, body.connectionId);
        }
      }
      return { ok: true, models, disclosed: body.discloseBillable, inferenceTested: false };
    } catch (err) {
      return { ok: false, error: String(err), inferenceTested: false };
    }
  });

  app.post("/api/v1/connections/:id/models", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(SaveModelCatalogRequest, request.body, reply);
    if (!body) return;
    const conn = repo.getConnection(id) as Record<string, unknown> | null;
    if (!conn) return notFound(reply, "Connection not found");
    if (body.defaultModelId != null && !body.modelIds.includes(body.defaultModelId)) {
      return badRequest(reply, "Default model must be in the model catalog");
    }
    repo.setConnectionModels(id, body.modelIds, body.defaultModelId ?? null);
    const now = new Date().toISOString();
    for (const cap of body.capabilities ?? []) {
      const existing = ctx.db
        .prepare("SELECT id FROM models WHERE connection_id = ? AND model_id = ?")
        .get(id, cap.modelId) as { id: string } | undefined;
      const rowId = existing?.id ?? newId("mdl");
      ctx.db
        .prepare(
          `INSERT INTO models (id, connection_id, model_id, context_tokens, max_output_tokens, vision, tools, structured_output, verified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(connection_id, model_id) DO UPDATE SET context_tokens = excluded.context_tokens, max_output_tokens = excluded.max_output_tokens,
           vision = excluded.vision, tools = excluded.tools, structured_output = excluded.structured_output, verified_at = excluded.verified_at`,
        )
        .run(
          rowId,
          id,
          cap.modelId,
          cap.contextTokens ?? null,
          cap.maxOutputTokens ?? null,
          cap.vision == null ? null : cap.vision ? 1 : 0,
          cap.tools == null ? null : cap.tools ? 1 : 0,
          cap.structuredOutput == null ? null : cap.structuredOutput ? 1 : 0,
          now,
        );
    }
    return { ok: true, defaultModelId: body.defaultModelId ?? (conn["default_model_id"] as string | null) };
  });

  app.get("/api/v1/models", async () => ({
    models: (ctx.db.prepare("SELECT * FROM models ORDER BY connection_id, model_id").all() as Array<Record<string, unknown>>).map(redactSecrets),
  }));
}
