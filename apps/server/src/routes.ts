import type { FastifyInstance, FastifyRequest } from "fastify";
import { resolvePatToken } from "./auth/api-tokens.js";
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
import { registerOpenApiRoute } from "./routes/openapi.js";
export { toMessageDTO, type RawMessageRow } from "./routes/message-dto.js";

function currentUser(request: FastifyRequest): string {
  return (request as FastifyRequest & { user: { id: string } }).user.id;
}

export async function registerApiRoutes(app: FastifyInstance, ctx: ServerContext): Promise<void> {
  const repo = new Repository(ctx.db);

  // Shared authentication & CSRF guard across all API routes. The CSRF
  // (Origin/Sec-Fetch-Site) check runs BEFORE the public-route exemption:
  // /login and /logout were previously reachable cross-origin because the
  // exemption returned early, letting a foreign page log a victim out (or
  // exhaust their IP's login cooldown). Bearer-PAT requests have no ambient
  // cookie authority, so CSRF is meaningless for them and they skip the
  // check explicitly.
  app.addHook("preHandler", async (request, reply) => {
    const url = request.url.split("?")[0] ?? "";
    const method = request.method.toUpperCase();
    const isMutating = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
    const hasPat = typeof request.headers["authorization"] === "string" && (request.headers["authorization"] as string).startsWith("Bearer npat_");
    if (isMutating && !hasPat) {
      const secFetchSite = request.headers["sec-fetch-site"];
      if (secFetchSite === "cross-site") {
        return forbidden(reply, "Cross-site state-changing request rejected");
      }
      const origin = request.headers["origin"];
      if (typeof origin === "string" && origin.length > 0) {
        // Behind a TRUSTED proxy the browser speaks to the proxy host; the
        // forwarded host is the one the Origin was generated against. An
        // untrusted x-forwarded-host must never win — clients set it freely.
        const forwardedHost = ctx.trustProxy ? request.headers["x-forwarded-host"] : undefined;
        const host =
          (typeof forwardedHost === "string" && forwardedHost.length > 0 ? forwardedHost.split(",")[0]?.trim() : null) ??
          request.headers["host"];
        if (typeof host === "string" && host.length > 0) {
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
    }
    if (
      url === "/api/v1/health" ||
      url === "/api/v1/bootstrap" ||
      url === "/api/v1/login" ||
      url === "/api/v1/logout" ||
      url === "/api/v1/session" ||
      url === "/api/v1/openapi.json"
    ) return;
    // Bearer PAT (personal access token): headless scripts and external
    // orchestrators authenticate with `Authorization: Bearer npat_…`
    // instead of a browser session cookie. Tokens are stored hashed; the
    // prefix identifies them without a DB hit.
    const authHeader = request.headers["authorization"];
    if (typeof authHeader === "string" && authHeader.startsWith("Bearer npat_")) {
      const userId = resolvePatToken(ctx.db, authHeader.slice("Bearer ".length));
      if (!userId) return unauthorized(reply, "Invalid or expired API token");
      (request as FastifyRequest & { user: { id: string } }).user = { id: userId };
      return;
    }
    const token = getSessionToken(request);
    if (!token) return unauthorized(reply);
    const session = resolveSession(ctx.db, token);
    if (!session) return unauthorized(reply, "Session expired or revoked");
    (request as FastifyRequest & { user: { id: string } }).user = { id: session.userId };
  });

  // Machine-readable API description — exempt from auth so integrators can
  // discover the surface (it contains no secrets).
  registerOpenApiRoute(app);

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
