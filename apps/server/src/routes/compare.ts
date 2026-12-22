import type { FastifyInstance, FastifyRequest } from "fastify";
import { CompareRequest } from "@noesis/contracts";
import type { ServerContext } from "../context.js";
import { conflict, notFound, unprocessable, validate } from "./http.js";
import { submitCompareTurn } from "../conversations/compare.js";

export function registerCompareRoutes(
  app: FastifyInstance,
  ctx: Pick<ServerContext, "db" | "sources" | "mcp" | "enqueueRun">,
  currentUser: (request: FastifyRequest) => string,
): void {
  app.post("/api/v1/compare", async (request, reply) => {
    const body = validate(CompareRequest, request.body, reply);
    if (!body) return;
    const outcome = submitCompareTurn(ctx, currentUser(request), body);
    if (!outcome.ok) {
      if (outcome.outcome === "not_found") return notFound(reply, outcome.message);
      if (outcome.outcome === "conflict") return conflict(reply, outcome.message);
      return unprocessable(reply, outcome.message, outcome.details);
    }
    return reply.code(outcome.status).send(outcome.response);
  });
}
