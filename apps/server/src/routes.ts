import type { FastifyInstance, FastifyRequest } from "fastify";
import { Repository } from "./db/repository.js";
import { resolveSession, getSessionToken } from "./auth/sessions.js";
import type { ServerContext } from "./context.js";
import { forbidden, unauthorized } from "./routes/http.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerConversationRoutes } from "./routes/conversations.js";
import { registerCompareRoutes } from "./routes/compare.js";
import { registerSettingsRoutes } from "./routes/settings.js";
import { registerContextRoutes } from "./routes/context.js";
import { registerRunRoutes } from "./routes/runs.js";
import { registerConnectionRoutes } from "./routes/connections.js";
import { registerSourcesAndMcpRoutes } from "./routes/sources-mcp.js";
import { registerDocumentRoutes } from "./routes/documents.js";
import { registerProjectAndMemoryRoutes } from "./routes/projects.js";
import { registerImageRoutes } from "./routes/images.js";

export interface RawMessageRow {
  id: string;
  chat_id: string;
  branch_id: string;
  parent_message_id: string | null;
  role: string;
  content: string;
  status: string;
  settings_json: string | null;
  usage_json: string | null;
  parts_json?: string | null;
  context_excluded?: number;
  created_at: string;
}

/** Serialize a message row to the contracts Message DTO (camelCase, typed settings/usage). */
export function toMessageDTO(row: RawMessageRow): Record<string, unknown> {
  return {
    id: row.id,
    chatId: row.chat_id,
    branchId: row.branch_id,
    parentId: row.parent_message_id,
    role: row.role,
    content: row.content,
    status: row.status,
    contextExcluded: row.context_excluded === 1,
    settings: row.settings_json ? JSON.parse(row.settings_json) : null,
    usage: row.usage_json ? JSON.parse(row.usage_json) : null,
    createdAt: row.created_at,
    citations: [],
  };
}

function currentUser(request: FastifyRequest): string {
  return (request as FastifyRequest & { user: { id: string } }).user.id;
}

export async function registerApiRoutes(app: FastifyInstance, ctx: ServerContext): Promise<void> {
  const repo = new Repository(ctx.db);

  // Shared authentication & CSRF guard across all protected API routes.
  app.addHook("preHandler", async (request, reply) => {
    const url = request.url.split("?")[0] ?? "";
    if (url === "/api/v1/health" || url === "/api/v1/bootstrap" || url === "/api/v1/login" || url === "/api/v1/logout") return;
    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      const origin = request.headers["origin"];
      const host = request.headers["host"];
      if (typeof origin === "string" && origin.length > 0 && typeof host === "string" && host.length > 0) {
        try {
          const parsedOrigin = new URL(origin);
          if (parsedOrigin.host !== host) {
            return forbidden(reply, "Cross-origin state-changing request rejected");
          }
        } catch {
          return forbidden(reply, "Malformed Origin header");
        }
      }
    }
    const token = getSessionToken(request);
    if (!token) return unauthorized(reply);
    const session = resolveSession(ctx.db, token);
    if (!session) return unauthorized(reply, "Session expired or revoked");
    (request as FastifyRequest & { user: { id: string } }).user = { id: session.userId };
  });

  registerAuthRoutes(app, ctx, repo, currentUser);
  registerConversationRoutes(app, ctx, repo, currentUser);
  registerCompareRoutes(app, ctx, currentUser);
  registerSettingsRoutes(app, ctx, repo, currentUser);
  registerContextRoutes(app, ctx, repo, currentUser);
  registerRunRoutes(app, ctx, repo);
  registerConnectionRoutes(app, ctx, repo);
  registerSourcesAndMcpRoutes(app, ctx);
  registerDocumentRoutes(app, ctx);
  registerProjectAndMemoryRoutes(app, ctx);
  registerImageRoutes(app, ctx, repo, currentUser);
}
