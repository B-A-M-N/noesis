import { z } from "zod";
import type { FastifyReply } from "fastify";

/**
 * Shared HTTP error envelopes and validation. One authority for route groups.
 * Every envelope carries the server-generated request ID (`error.requestId`)
 * so a user can quote one stable identifier for a failed action; the client
 * surfaces it in error banners and Copy-details.
 */
function envelope(reply: FastifyReply, code: string, message: string, details?: unknown): unknown {
  const requestId = (reply.request as { id?: string } | undefined)?.id ?? null;
  return reply.send({ error: { code, message, details: details ?? null, requestId } });
}

export function badRequest(reply: FastifyReply, message: string, details?: unknown): unknown {
  reply.code(400);
  return envelope(reply, "bad_request", message, details);
}
export function notFound(reply: FastifyReply, message: string): unknown {
  reply.code(404);
  return envelope(reply, "not_found", message);
}
export function conflict(reply: FastifyReply, message: string, details?: unknown): unknown {
  reply.code(409);
  return envelope(reply, "conflict", message, details);
}
export function unauthorized(reply: FastifyReply, message = "Authentication required"): unknown {
  reply.code(401);
  return envelope(reply, "unauthorized", message);
}
export function forbidden(reply: FastifyReply, message: string): unknown {
  reply.code(403);
  return envelope(reply, "forbidden", message);
}
export function unprocessable(reply: FastifyReply, message: string, details?: unknown): unknown {
  reply.code(422);
  return envelope(reply, "unprocessable", message, details);
}
export function validate<T>(schema: z.ZodType<T>, data: unknown, reply: FastifyReply): T | null {
  const result = schema.safeParse(data);
  if (result.success) return result.data;
  badRequest(reply, "Invalid request", result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  return null;
}
