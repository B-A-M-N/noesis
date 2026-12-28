/**
 * Aviarchy integration route registrar (G-2 facade). The 25 routes across
 * four domains live in aviarchy/{principals,bindings,runs,workspace}.ts;
 * shared auth/error/serialization helpers live in aviarchy/shared.ts. The
 * exported signature is unchanged — zero caller rewrites.
 */
import type { FastifyInstance } from "fastify";
import type { ServerContext } from "../context.js";
import type { Repository } from "../db/repository.js";
import { registerAviarchyPrincipals } from "./aviarchy/principals.js";
import { registerAviarchyBindings } from "./aviarchy/bindings.js";
import { registerAviarchyRuns } from "./aviarchy/runs.js";
import { registerAviarchyWorkspace } from "./aviarchy/workspace.js";

export function registerAviarchyRoutes(
  app: FastifyInstance,
  ctx: Pick<ServerContext, "db" | "enqueueRun" | "sources" | "blobs" | "cancelRun">,
  repo: Repository,
): void {
  registerAviarchyPrincipals(app, ctx, repo);
  registerAviarchyBindings(app, ctx, repo);
  registerAviarchyRuns(app, ctx, repo);
  registerAviarchyWorkspace(app, ctx, repo);
}
