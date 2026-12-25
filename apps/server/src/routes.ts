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
import { registerMcpRoutes } from "./routes/mcp-servers.js";
import { registerAutomationRoutes } from "./routes/automations.js";
import { registerDocumentRoutes } from "./routes/documents.js";
import { registerDecisionRoutes } from "./routes/decisions.js";
import { registerProjectAndMemoryRoutes } from "./routes/projects.js";
import { registerImageRoutes } from "./routes/images.js";
export { toMessageDTO, type RawMessageRow } from "./routes/message-dto.js";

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
  registerMcpRoutes(app, ctx);
  registerAutomationRoutes(app, ctx, currentUser);
  registerDocumentRoutes(app, ctx);
  registerDecisionRoutes(app, ctx, currentUser);
  registerProjectAndMemoryRoutes(app, ctx, repo);
  registerImageRoutes(app, ctx, repo, currentUser);
}
