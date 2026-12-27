/**
 * OpenAPI 3.1 description of the Noesis HTTP API (audit P2 §api-docs).
 *
 * Hand-maintained but CONTRACT-CHECKED: tests/integration/openapi.test.ts
 * asserts every route path/method registered on the Fastify app appears in
 * this document, so a new endpoint without a spec entry fails CI.
 *
 * Served at GET /api/v1/openapi.json for tools and external integrators.
 */
import type { FastifyInstance } from "fastify";

const bearer = { bearerAuth: [] };
// Loopback-pinned service principal token (nsp_…): isolated to the
// service-principal route prefix; never valid on operator endpoints.
const servicePrincipalBearer = { servicePrincipalBearer: [] };
const session = { sessionCookie: [] };

function jsonBody(schema?: Record<string, unknown>) {
  return schema ? { required: true, content: { "application/json": { schema } } } : undefined;
}

function ok(schema?: Record<string, unknown>, description = "Success") {
  return {
    description,
    content: schema ? { "application/json": { schema } } : undefined,
  };
}

/** Path → methods. Kept deliberately shallow: the value is route coverage,
 * not per-field schemas (the zod contracts remain the source of truth). */
const PATHS: Record<string, Record<string, { summary: string; security?: unknown[]; body?: Record<string, unknown> }>> = {
  // Public routes require no auth (routes.ts preHandler exemption).
  "/api/v1/health": { get: { summary: "Liveness probe", security: [] } },
  "/api/v1/bootstrap": { post: { summary: "Create the owner account (first run)", body: {}, security: [] } },
  "/api/v1/login": { post: { summary: "Password login; sets the session cookie", body: {}, security: [] } },
  "/api/v1/logout": { post: { summary: "Revoke the current session", security: [] } },
  "/api/v1/sessions": { get: { summary: "List the owner's sessions" } },
  "/api/v1/sessions/{id}": { delete: { summary: "Revoke a session" } },
  "/api/v1/tokens": {
    get: { summary: "List personal access tokens" },
    post: { summary: "Create a PAT (secret returned once)", body: {} },
  },
  "/api/v1/tokens/{id}": { delete: { summary: "Revoke a PAT" } },
  "/api/v1/service-principals": {
    get: { summary: "List service principals" },
    post: { summary: "Register a service principal (secret returned once)", body: {} },
  },
  "/api/v1/service-principals/{id}/revoke": { post: { summary: "Revoke a service principal", body: {} } },
  "/api/v1/integrations/aviarchy/project-bindings": {
    post: { summary: "Bind an Aviarchy project (one active binding per project)", body: {}, security: [servicePrincipalBearer] },
    get: { summary: "List bindings for an Aviarchy project ref", security: [servicePrincipalBearer] },
  },
  "/api/v1/integrations/aviarchy/project-bindings/{id}": {
    get: { summary: "Binding status and receipt sequence", security: [servicePrincipalBearer] },
  },
  "/api/v1/integrations/aviarchy/project-bindings/{id}/revoke": {
    post: { summary: "Revoke a binding (accepted receipts stay replayable)", body: {}, security: [servicePrincipalBearer] },
  },
  "/api/v1/integrations/aviarchy/reconciliations": {
    post: { summary: "Reconcile an execution receipt (append-only, idempotent)", body: {}, security: [servicePrincipalBearer] },
  },
  "/api/v1/integrations/aviarchy/runs": {
    post: { summary: "Submit an investigation run under an active binding", body: {}, security: [servicePrincipalBearer] },
  },
  "/api/v1/integrations/aviarchy/catalog/models": {
    get: { summary: "Catalog models on enabled connections", security: [servicePrincipalBearer] },
  },
  "/api/v1/integrations/aviarchy/catalog/sources": {
    get: { summary: "Binding-visible indexed sources", security: [servicePrincipalBearer] },
  },
  "/api/v1/integrations/aviarchy/bindings/{bindingId}/runs": {
    get: { summary: "List runs for a binding", security: [servicePrincipalBearer] },
  },
  "/api/v1/integrations/aviarchy/bindings/{bindingId}/runs/{runId}": {
    get: { summary: "Run detail with the final assistant message", security: [servicePrincipalBearer] },
  },
  "/api/v1/integrations/aviarchy/bindings/{bindingId}/runs/{runId}/artifacts": {
    get: { summary: "Run artifacts (document versions by origin_run_id)", security: [servicePrincipalBearer] },
  },
  "/api/v1/integrations/aviarchy/bindings/{bindingId}/sources/snapshot": {
    post: { summary: "Push a binding-scoped workspace snapshot (digest-deduped)", body: {}, security: [servicePrincipalBearer] },
  },
  "/api/v1/integrations/aviarchy/bindings/{bindingId}/runs/{runId}/events": {
    get: { summary: "SSE event stream for a binding's run (cursor-replayable)", security: [servicePrincipalBearer] },
  },
  "/api/v1/integrations/aviarchy/bindings/{bindingId}/runs/{runId}/actions": {
    post: { summary: "pause | resume | steer | cancel a binding's run", body: {}, security: [servicePrincipalBearer] },
  },
  "/api/v1/integrations/aviarchy/bindings/{bindingId}/chats": {
    get: { summary: "List multi-turn research threads for a binding", security: [servicePrincipalBearer] },
  },
  "/api/v1/integrations/aviarchy/bindings/{bindingId}/chats/{chatId}/messages": {
    get: { summary: "Full message thread for a binding's chat", security: [servicePrincipalBearer] },
  },
  "/api/v1/integrations/aviarchy/bindings/{bindingId}/documents": {
    get: { summary: "List documents produced under a binding", security: [servicePrincipalBearer] },
  },
  "/api/v1/integrations/aviarchy/bindings/{bindingId}/documents/{documentId}": {
    get: { summary: "Document detail with revisions and citations", security: [servicePrincipalBearer] },
  },
  "/api/v1/integrations/aviarchy/bindings/{bindingId}/documents/{documentId}/revisions": {
    post: { summary: "Append an optimistic-concurrency document revision", body: {}, security: [servicePrincipalBearer] },
  },
  "/api/v1/integrations/aviarchy/bindings/{bindingId}/branches/{branchId}/decisions": {
    get: { summary: "Branch-scoped decision ledger", security: [servicePrincipalBearer] },
  },
  "/api/v1/integrations/aviarchy/bindings/{bindingId}/branches/{branchId}/decisions/{decisionId}/reverse": {
    post: { summary: "Reverse a branch decision", body: {}, security: [servicePrincipalBearer] },
  },
  "/api/v1/integrations/aviarchy/bindings/{bindingId}/context/preview": {
    post: { summary: "Binding-scoped context budget preview", body: {}, security: [servicePrincipalBearer] },
  },
  "/api/v1/chats": {
    get: { summary: "List chats (archived filter)" },
    post: { summary: "Create a chat", body: {} },
  },
  "/api/v1/chats/{id}": {
    get: { summary: "Chat detail with bounded transcript page" },
    patch: { summary: "Update title/archived/pinned/projectId", body: {} },
    delete: { summary: "Delete a chat and its dependent rows" },
  },
  "/api/v1/chats/{id}/messages/{messageId}": {
    delete: { summary: "Delete a user turn + its assistant reply", body: {} },
  },
  "/api/v1/chats/{id}/turns": { post: { summary: "Submit a turn (typed contract; idempotent)", body: {} } },
  "/api/v1/chats/{id}/regenerate": { post: { summary: "Regenerate an answer (optionally with a picked destination)", body: {} } },
  "/api/v1/chats/{id}/branches": { post: { summary: "Branch from a message", body: {} } },
  "/api/v1/chats/{id}/compact": { post: { summary: "Compaction preview", body: {} } },
  "/api/v1/chats/{id}/compact/apply": { post: { summary: "Apply a compaction summary", body: {} } },
  "/api/v1/chats/{id}/context/preview": { post: { summary: "Assembled-context preview + cost estimate", body: {} } },
  "/api/v1/chats/{id}/export": {
    get: { summary: "Export (JSON default; ?format=md for a Markdown transcript of the active branch)" },
  },
  "/api/v1/chats/import": { post: { summary: "Import a sanitized export", body: {} } },
  "/api/v1/search": {
    get: { summary: "FTS over messages + chat titles (projectId/chatId/from/to/modelId filters)" },
  },
  "/api/v1/effort-preference": { put: { summary: "Set/clear scoped effort preference", body: {} } },
  "/api/v1/compare": { post: { summary: "Two-model sibling comparison (distinct models; same connection allowed)", body: {} } },
  "/api/v1/runs/{id}": { get: { summary: "Run detail" } },
  "/api/v1/runs/{id}/actions": { post: { summary: "pause | resume | steer | cancel", body: {} } },
  "/api/v1/runs/{id}/events": { get: { summary: "SSE event stream" } },
  "/api/v1/connections": {
    get: { summary: "List connections (owner-scoped)" },
    post: { summary: "Register a connection", body: {} },
  },
  "/api/v1/connections/{id}": {
    patch: { summary: "Edit connection (identity changes bump config revision)", body: {} },
    delete: { summary: "Delete a connection" },
  },
  "/api/v1/connections/test": { post: { summary: "Test reachability + list models", body: {} } },
  "/api/v1/connections/{id}/models": { post: { summary: "Save the model catalog for a connection", body: {} } },
  "/api/v1/models": { get: { summary: "Model catalog (owner-scoped)" } },
  "/api/v1/settings": {
    get: { summary: "Owner settings projection" },
    put: { summary: "Update owner settings (validated routing, spend caps, theme…)", body: {} },
  },
  "/api/v1/usage": { get: { summary: "Usage accounting (cache, per-model, spend-cap progress, liabilities)" } },
  "/api/v1/sources": {
    get: { summary: "List sources (chat-scoped optional)" },
    post: { summary: "Register a text source", body: {} },
  },
  "/api/v1/sources/upload": { post: { summary: "Upload files as sources (multipart)" } },
  "/api/v1/sources/{id}": {
    get: { summary: "Source detail with versions" },
    delete: { summary: "Delete a source and evict its cache" },
  },
  "/api/v1/sources/{id}/refresh": { post: { summary: "Re-read origin; returns per-file change report", body: {} } },
  "/api/v1/mcp/servers": {
    get: { summary: "List registered MCP servers" },
    post: { summary: "Register an MCP server", body: {} },
  },
  "/api/v1/mcp/servers/{id}": {
    patch: { summary: "Update approval list, alias, disabled, bearer rotation", body: {} },
    delete: { summary: "Remove an MCP server (revokes grants)" },
  },
  "/api/v1/mcp/servers/{id}/discover": { post: { summary: "Enumerate tools" } },
  "/api/v1/mcp/servers/{id}/oauth/start": { post: { summary: "Begin PKCE OAuth; returns the authorization URL", body: {} } },
  "/api/v1/mcp/servers/{id}/oauth/callback": { post: { summary: "Complete the code exchange", body: {} } },
  "/api/v1/mcp/servers/{id}/oauth": { delete: { summary: "Remove stored OAuth credentials" } },
  "/api/v1/mcp/discover-installed": { get: { summary: "Scan the machine for installed MCP configs" } },
  "/api/v1/mcp/import-installed": { post: { summary: "Import discovered MCP configs", body: {} } },
  "/api/v1/mcp/mentions": { get: { summary: "Sanitized mention catalog for the composer" } },
  "/api/v1/automations": {
    get: { summary: "List schedules" },
    post: { summary: "Create a schedule (validates destination, chat binding, window)", body: {} },
  },
  "/api/v1/automations/{id}": {
    get: { summary: "Schedule detail (editable config)" },
    patch: { summary: "Update schedule (merges frozen input)", body: {} },
    delete: { summary: "Delete a schedule" },
  },
  "/api/v1/automations/{id}/run": { post: { summary: "Run now (works on paused schedules)" } },
  "/api/v1/automations/{id}/history": { get: { summary: "Occurrence history with chat links" } },
  "/api/v1/documents": {
    get: { summary: "List documents" },
    post: { summary: "Create a document", body: {} },
  },
  "/api/v1/documents/{id}": {
    get: { summary: "Document detail" },
    delete: { summary: "Delete a document (versions cascade; dependency rows cleaned)" },
  },
  "/api/v1/documents/{id}/revisions": { post: { summary: "Append a revision (optimistic concurrency, 409 on conflict)", body: {} } },
  "/api/v1/documents/{id}/restore": { post: { summary: "Restore an old revision as a new one", body: {} } },
  "/api/v1/documents/{id}/export": { get: { summary: "Export markdown or JSON" } },
  "/api/v1/decisions": {
    get: { summary: "Decision ledger (branchId filter)" },
    post: { summary: "Record a decision (accepted | suggestion | clarification)", body: {} },
  },
  "/api/v1/decisions/{id}/reverse": { post: { summary: "Reverse the active decision (branch-local)", body: {} } },
  "/api/v1/projects": {
    get: { summary: "List projects" },
    post: { summary: "Create a project", body: {} },
  },
  "/api/v1/projects/{id}": {
    get: { summary: "Project detail" },
    patch: { summary: "Update name/icon/instructions/defaultModelRefId/archived", body: {} },
    delete: { summary: "Delete a project (keeps chats)" },
  },
  "/api/v1/memories": {
    get: { summary: "List memories" },
    post: { summary: "Create a memory", body: {} },
  },
  "/api/v1/memories/{id}": {
    patch: { summary: "Edit a memory", body: {} },
    delete: { summary: "Delete a memory" },
  },
  "/api/v1/pins": {
    get: { summary: "List pins (scope-scoped)" },
    post: { summary: "Create a pin", body: {} },
  },
  "/api/v1/attachments/{id}": {
    get: { summary: "Attachment metadata" },
    delete: { summary: "Delete an attachment" },
  },
  "/api/v1/attachments/{id}/content": { get: { summary: "Attachment bytes" } },
  "/api/v1/evidence/{id}": { get: { summary: "Evidence excerpt detail" } },
  "/api/v1/images": { get: { summary: "List image assets" } },
  "/api/v1/images/generate": { post: { summary: "Image generation", body: {} } },
  "/api/v1/images/{assetId}/edit": { post: { summary: "Image edit with mask protection", body: {} } },
  "/api/v1/images/{assetId}": { get: { summary: "Image asset metadata" } },
  "/api/v1/images/revisions/{revisionId}/content": { get: { summary: "Raw image revision bytes" } },
  "/api/v1/images/{assetId}/revisions/{revisionId}/accept": { post: { summary: "Accept an image revision" } },
  "/api/v1/images/{assetId}/revisions/{revisionId}/reject": { post: { summary: "Reject an image revision" } },
  "/api/v1/images/{assetId}/revisions/{revisionId}/restore": { post: { summary: "Restore an accepted image revision" } },
  "/api/v1/usage/liabilities/{attemptId}/resolve": { post: { summary: "Resolve an in-flight spend hold (audited owner action)", body: {} } },
  "/api/v1/images/revisions/{revisionId}/selections": { post: { summary: "Create a crop/region selection on a revision", body: {} } },
  "/api/v1/images/selections/{id}": {
    patch: { summary: "Update a selection", body: {} },
    delete: { summary: "Delete a selection" },
  },
  "/api/v1/session": { get: { summary: "Current session state", security: [] } },
  "/api/v1/provider-presets": { get: { summary: "Curated provider connection presets" } },
  "/api/v1/drafts": {
    get: { summary: "List drafts" },
    put: { summary: "Upsert a draft", body: {} },
  },
  "/api/v1/prompt-presets": {
    get: { summary: "List prompt presets" },
    post: { summary: "Create a prompt preset", body: {} },
  },
  "/api/v1/prompt-presets/{id}": { delete: { summary: "Delete a prompt preset" }, patch: { summary: "Edit a prompt preset" } },
  "/api/v1/grants": {
    get: { summary: "List tool grants" },
    post: { summary: "Create a standing tool grant", body: {} },
  },
  "/api/v1/grants/{id}": { delete: { summary: "Revoke a tool grant" } },
  "/api/v1/pins/{id}": { delete: { summary: "Remove a pin" }, patch: { summary: "Edit a pin's text" } },
  "/api/v1/mcp/launch-profiles": { get: { summary: "List stored MCP launch profiles" } },
  "/api/v1/mcp/tools/call": { post: { summary: "Call an approved MCP tool directly", body: {} } },
  "/api/v1/chats/{id}/continue": { post: { summary: "Continue a stopped assistant turn", body: {} } },
  "/api/v1/chats/{id}/context": { get: { summary: "Assembled context for a branch" } },
  "/api/v1/messages/{id}/context-exclusion": { patch: { summary: "Exclude/include a message from context", body: {} } },
  "/api/v1/operator/restore": { post: { summary: "Restore from a backup (retired; 503)" } },
  "/api/v1/operator/backup": { post: { summary: "Trigger a verified backup" } },
};

export function openApiDocument(): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "Noesis API",
      version: "1.0.0",
      description:
        "Local-first AI workbench API. Browser sessions use the session cookie; headless clients use `Authorization: Bearer npat_…` personal access tokens.",
    },
    servers: [{ url: "/", description: "Same origin" }],
    components: {
      securitySchemes: {
        sessionCookie: { type: "apiKey", in: "cookie", name: "noesis_session" },
        bearerAuth: { type: "http", scheme: "bearer", description: "Personal access token (npat_…)" },
        servicePrincipalBearer: { type: "http", scheme: "bearer", description: "Loopback-pinned service principal token (nsp_…)" },
      },
      schemas: {
        Error: {
          type: "object",
          properties: {
            error: {
              type: "object",
              properties: {
                message: { type: "string" },
                details: {},
                requestId: { type: "string", nullable: true },
                code: { type: "string" },
                retryable: { type: "boolean" },
              },
            },
          },
        },
      },
    },
    security: [bearer, session],
    paths: Object.fromEntries(
      Object.entries(PATHS).map(([path, methods]) => [
        path,
        Object.fromEntries(
          Object.entries(methods).map(([method, def]) => [
            method,
            {
              summary: def.summary,
              operationId: `${method}_${path.replace(/[^a-zA-Z0-9]+/g, "_")}`,
              security: def.security ?? [bearer, session],
              // An empty {} body declaration still advertises a JSON
              // request body — jsonBody(undefined) returned undefined and
              // zero endpoints advertised a requestBody.
              ...(def.body ? { requestBody: jsonBody(Object.keys(def.body).length > 0 ? def.body : { type: "object" }) } : {}),
              responses: {
                "200": ok(undefined, def.summary),
                "400": { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
                "401": { description: "Unauthenticated", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
                "404": { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
                "422": { description: "Unprocessable", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
              },
            },
          ]),
        ),
      ]),
    ),
  };
}

/** Register GET /api/v1/openapi.json. */
export function registerOpenApiRoute(app: FastifyInstance): void {
  app.get("/api/v1/openapi.json", async () => openApiDocument());
}
