import { z } from "zod";
import type { FastifyReply } from "fastify";

/** Shared HTTP error envelopes and validation. One authority for route groups. */

export function badRequest(reply: FastifyReply, message: string, details?: unknown): unknown {
  return reply.code(400).send({ error: { code: "bad_request", message, details: details ?? null } });
}
export function notFound(reply: FastifyReply, message: string): unknown {
  return reply.code(404).send({ error: { code: "not_found", message } });
}
export function conflict(reply: FastifyReply, message: string, details?: unknown): unknown {
  return reply.code(409).send({ error: { code: "conflict", message, details: details ?? null } });
}
export function unauthorized(reply: FastifyReply, message = "Authentication required"): unknown {
  return reply.code(401).send({ error: { code: "unauthorized", message } });
}
export function forbidden(reply: FastifyReply, message: string): unknown {
  return reply.code(403).send({ error: { code: "forbidden", message } });
}
export function unprocessable(reply: FastifyReply, message: string, details?: unknown): unknown {
  return reply.code(422).send({ error: { code: "unprocessable", message, details: details ?? null } });
}
export function validate<T>(schema: z.ZodType<T>, data: unknown, reply: FastifyReply): T | null {
  const result = schema.safeParse(data);
  if (result.success) return result.data;
  badRequest(reply, "Invalid request", result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  return null;
}
