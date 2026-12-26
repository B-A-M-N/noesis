import { z } from "zod";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { CreateConnectionRequest, TestConnectionRequest, SaveModelCatalogRequest, type ConnectionKind } from "@noesis/contracts";
import { createAdapter } from "@noesis/providers";
import type { Repository } from "../db/repository.js";
import type { ServerContext } from "../context.js";
import { redactSecrets } from "../storage/vault.js";
import { validate, badRequest, notFound } from "./http.js";

function currentUser(request: FastifyRequest): string {
  return (request as FastifyRequest & { user: { id: string } }).user.id;
}

/**
 * In-process discovery request sequence per connection (C3): the newest
 * overlapping listing supersedes older ones; a superseded response must not
 * write catalog or verification state.
 */
const discoverySequences = new Map<string, number>();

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
    connections: repo.catalog.listConnections(currentUser(request)).map((c) => ({
      ...(redactSecrets(c) as Record<string, unknown>),
      // Non-secret boolean so the UI can offer key replacement without
      // exposing whether the value itself is present in any form.
      hasCredential: Boolean((c as { secret_ref?: string | null }).secret_ref),
    })),
  }));

  app.post("/api/v1/connections", async (request, reply) => {
    const body = validate(CreateConnectionRequest, request.body, reply);
    if (!body) return;
    let secretRef: string | null = null;
    if (body.apiKey) secretRef = ctx.vault.encrypt(body.apiKey);
    const id = repo.catalog.createConnection({
      name: body.name,
      kind: body.kind,
      baseUrl: body.baseUrl,
      secretRef,
      modelIds: body.modelIds,
      defaultModelId: body.defaultModelId ?? null,
      ownerUserId: currentUser(request),
    });
    return reply.code(201).send({ connection: redactSecrets(repo.catalog.getConnection(id)) });
  });

  app.patch("/api/v1/connections/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(UpdateConnectionRequest, request.body, reply);
    if (!body) return;
    const conn = repo.catalog.getConnection(id) as Record<string, unknown> | null;
    if (!conn) return notFound(reply, "Connection not found");
    // Owner scoping (P2-1): a connection owned by another operator is as
    // invisible as a missing one — never admit its existence via PATCH.
    const patchOwner = conn["owner_user_id"] as string | null | undefined;
    if (patchOwner != null && patchOwner !== currentUser(request)) {
      return notFound(reply, "Connection not found");
    }
    const now = new Date().toISOString();
    const fields: string[] = ["updated_at = ?"];
    const values: unknown[] = [now];
    // Identity-affecting changes bump the monotonic config revision inside
    // the same write so in-flight turns captured at acceptance can detect
    // the change before their next outbound request (C1/C2).
    const identityChanged =
      body.baseUrl !== undefined || body.apiKey !== undefined || body.enabled !== undefined;
    if (identityChanged) fields.push("config_revision = config_revision + 1");
    if (body.name !== undefined) { fields.push("name = ?"); values.push(body.name); }
    if (body.baseUrl !== undefined) {
      fields.push("base_url = ?");
      values.push(body.baseUrl);
      // A new destination invalidates prior discovery/verification metadata;
      // require explicit reassociation before the next verified listing.
      fields.push("verified_features_json = NULL");
    }
    if (body.apiKey !== undefined) {
      fields.push("secret_ref = ?");
      values.push(body.apiKey ? ctx.vault.encrypt(body.apiKey) : null);
    }
    if (body.enabled !== undefined) { fields.push("enabled = ?"); values.push(body.enabled ? 1 : 0); }
    if (body.defaultModelId !== undefined) { fields.push("default_model_id = ?"); values.push(body.defaultModelId); }
    values.push(id);
    ctx.db.prepare(`UPDATE connections SET ${fields.join(", ")} WHERE id = ?`).run(...values);
    return { connection: redactSecrets(repo.catalog.getConnection(id)) };
  });

  app.delete("/api/v1/connections/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = ctx.db.prepare("DELETE FROM connections WHERE id = ? AND (owner_user_id = ? OR owner_user_id IS NULL)").run(id, currentUser(request));
    if (res.changes === 0) return notFound(reply, "Connection not found");
    return { ok: true };
  });

  app.get("/api/v1/provider-presets", async () => ({
    presets: [
      // Direct provider connections only: every preset points at the
      // provider's official public endpoint with its own credentials. There
      // is no gateway dependency (the former 127.0.0.1:18769 presets from
      // 227e269 are removed); production and staging are independent
      // destinations with independent keys.
      { id: "freeinference", label: "FreeInference", kind: "chat_completions", baseUrl: "https://freeinference.org/v1", requiresKey: true, local: false, hint: "FreeInference production API. Enter your FreeInference API key." },
      { id: "freeinference-staging", label: "FreeInference Staging", kind: "chat_completions", baseUrl: "https://staging.freeinference.org/v1", requiresKey: true, local: false, hint: "FreeInference staging API. Enter your staging API key." },
      { id: "opencode-go", label: "OpenCode Go", kind: "chat_completions", baseUrl: "https://opencode.ai/inference/go/openai/v1", requiresKey: true, local: false, hint: "Go subscription and Console API key. Manual model ID if listing is unavailable." },
      { id: "openrouter", label: "OpenRouter", kind: "chat_completions", baseUrl: "https://openrouter.ai/api/v1", requiresKey: true, local: false, hint: "API key from openrouter.ai" },
      { id: "nvidia-nim", label: "NVIDIA NIM", kind: "chat_completions", baseUrl: "https://integrate.api.nvidia.com/v1", requiresKey: true, local: false, hint: "Hosted NVIDIA API key and full model ID." },
      { id: "longcat", label: "LongCat", kind: "responses", baseUrl: "https://api.longcat.chat/openai/v1", requiresKey: true, local: false, hint: "Use a LongCat API key from longcat.chat and select a Responses-compatible model." },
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
      const conn = repo.catalog.getConnection(body.connectionId) as Record<string, unknown> | null;
      if (!conn) return notFound(reply, "Connection not found");
      // Owner scoping (P2-1): testing someone else's connection would leak
      // its (valid/invalid) credential status to a foreign operator.
      const testOwner = conn["owner_user_id"] as string | null | undefined;
      if (testOwner != null && testOwner !== currentUser(request)) {
        return notFound(reply, "Connection not found");
      }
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
      // C3: capture the revision and a request sequence BEFORE awaiting the
      // listing. After the await, validate both: a config change (endpoint
      // edit, disable, credential swap) or a newer overlapping request
      // invalidates this response entirely — it must not touch newer state.
      const revisionBefore = body.connectionId ? repo.catalog.getConnectionRevision(body.connectionId) : null;
      const sequenceBefore = body.connectionId ? (discoverySequences.get(body.connectionId) ?? 0) + 1 : 0;
      if (body.connectionId) discoverySequences.set(body.connectionId, sequenceBefore);

      const models = adapter.listModels ? await adapter.listModels() : [];

      if (body.connectionId) {
        const revisionAfter = repo.catalog.getConnectionRevision(body.connectionId);
        const sequenceAfter = discoverySequences.get(body.connectionId);
        if (revisionBefore !== revisionAfter) {
          // The connection changed while listing was in flight: this listing
          // describes a destination that no longer exists. Discard silently —
          // the newer configuration will run its own discovery.
          return {
            ok: false,
            stale: true,
            error: "Connection was reconfigured while listing models; rerun discovery against the current configuration.",
            inferenceTested: false,
          };
        }
        if (sequenceAfter !== sequenceBefore) {
          // A newer overlapping request supersedes this one.
          return {
            ok: false,
            stale: true,
            error: "A newer discovery request superseded this listing.",
            inferenceTested: false,
          };
        }
        const now = new Date().toISOString();
        if (models.length > 0) {
          // Validate revision again INSIDE the catalog transaction by bumping
          // nothing: setConnectionModels runs its own transaction, so recheck
          // immediately before and after to detect a racing change.
          if (repo.catalog.getConnectionRevision(body.connectionId) !== revisionBefore) {
            return { ok: false, stale: true, error: "Connection changed during catalog update.", inferenceTested: false };
          }
          repo.catalog.setConnectionModels(body.connectionId, models, undefined, { mode: "merge" });
          if (repo.catalog.getConnectionRevision(body.connectionId) !== revisionBefore) {
            return { ok: false, stale: true, error: "Connection changed during catalog update.", inferenceTested: false };
          }
          ctx.db
            .prepare("UPDATE connections SET verified_features_json = ?, updated_at = ? WHERE id = ?")
            .run(JSON.stringify({ modelsListed: models.length, listedAt: now }), now, body.connectionId);
        }
      }
      return { ok: true, models, disclosed: body.discloseBillable, inferenceTested: false };
    } catch (err) {
      // ProviderError objects (thrown by the adapters) carry typed
      // code/message/httpStatus; String() on them yields "[object Object]".
      // Surface the actionable fields while keeping unexpected throws safe.
      const errObj = err as { code?: string; message?: string; httpStatus?: number };
      const errorText =
        typeof errObj?.message === "string" && errObj.message.length > 0
          ? `${errObj.code ? `${errObj.code} (HTTP ${errObj.httpStatus ?? "?"}): ` : ""}${errObj.message}`
          : err instanceof Error
            ? err.message
            : String(err);
      return { ok: false, error: errorText, inferenceTested: false };
    }
  });

  app.post("/api/v1/connections/:id/models", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = validate(SaveModelCatalogRequest, request.body, reply);
    if (!body) return;
    const conn = repo.catalog.getConnection(id) as Record<string, unknown> | null;
    if (!conn) return notFound(reply, "Connection not found");
    const owner = conn["owner_user_id"] as string | null | undefined;
    if (owner != null && owner !== currentUser(request)) {
      return notFound(reply, "Connection not found");
    }
    try {
      const saved = repo.catalog.setConnectionModels(id, body.modelIds, body.defaultModelId, {
        mode: body.mode,
        capabilities: body.capabilities,
      });
      return { ok: true, defaultModelId: saved.defaultModelId, models: saved.models.map(redactSecrets) };
    } catch (err) {
      return badRequest(reply, err instanceof Error ? err.message : String(err));
    }
  });

  app.get("/api/v1/models", async (request) => ({
    // Owner scoping (P2-1): only models on connections this operator can
    // see. A NULL owner_user_id is a shared/system connection — visible.
    models: (ctx.db
      .prepare(
        `SELECT m.* FROM models m JOIN connections c ON c.id = m.connection_id
         WHERE c.owner_user_id IS NULL OR c.owner_user_id = ?
         ORDER BY m.connection_id, m.model_id`,
      )
      .all(currentUser(request)) as Array<Record<string, unknown>>).map(redactSecrets),
  }));
}
