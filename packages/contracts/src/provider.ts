/// <reference lib="dom" />
import { z } from "zod";
import { Detail, ID, ISO } from "./enums.js";
import { EffortSelection, ModelCapability } from "./reasoning.js";

/** A provider-neutral message part. */
export const ContentPart = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), text: z.string() }),
  z.object({ kind: z.literal("image"), data: z.string(), mediaType: z.string() }),
  z.object({
    kind: z.literal("tool_call"),
    id: ID,
    name: z.string(),
    arguments: z.record(z.string(), z.unknown()),
  }),
  z.object({
    kind: z.literal("tool_result"),
    callId: ID,
    content: z.string(),
    isError: z.boolean().default(false),
  }),
]);
export type ContentPart = z.infer<typeof ContentPart>;

export const PortableMessage = z.object({
  role: z.enum(["system", "user", "assistant", "tool"]),
  parts: z.array(ContentPart),
  createdAt: ISO.optional(),
  /** INTERNAL correlation only (tool-pair reconstruction). Never serialized
   * to a provider: adapters must strip it at the boundary. */
  messageId: z.string().optional(),
});
export type PortableMessage = z.infer<typeof PortableMessage>;

/** The frozen, provider-neutral request a run dispatches. */
export const DispatchRequest = z.object({
  messages: z.array(PortableMessage),
  tools: z.array(z.object({ name: z.string(), description: z.string(), inputSchema: z.record(z.string(), z.unknown()) })).default([]),
  model: z.string(),
  effortSelection: EffortSelection,
  detail: Detail,
  maxOutputTokens: z.number().int().positive(),
  temperature: z.number().min(0).max(2).nullable().optional(),
  topP: z.number().min(0).max(1).nullable().optional(),
  /** Stable per-conversation cache-shard hint for providers that support it. */
  promptCacheKey: z.string().optional(),
});
export type DispatchRequest = z.infer<typeof DispatchRequest>;

export const StreamChunk = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("delta"), text: z.string() }),
  z.object({ kind: z.literal("reasoning_delta"), text: z.string() }),
  z.object({
    kind: z.literal("tool_call_delta"),
    callId: ID,
    name: z.string().nullable().optional(),
    argumentsDelta: z.string(),
  }),
  z.object({ kind: z.literal("tool_call_end"), callId: ID }),
  z.object({
    kind: z.literal("protocol_violation"),
    /** Safe identifiers only — never raw argument values. */
    itemId: z.string(),
    callId: z.string().nullable(),
    reason: z.string(),
  }),
  z.object({
    kind: z.literal("usage"),
    usage: z.object({
      /** Absent = the provider frame did not carry the counter. Never a
       * measured zero: completeness is judged downstream at settlement. */
      inputTokens: z.number().int().nonnegative().nullable().optional(),
      outputTokens: z.number().int().nonnegative().nullable().optional(),
      reasoningTokens: z.number().int().nullable().optional(),
      /** Prefix tokens served from the provider cache (billed at cache-read rate). */
      cachedInputTokens: z.number().int().nonnegative().optional(),
      /** Tokens written to the provider cache this call (billed at cache-write rate). */
      cacheWriteInputTokens: z.number().int().nonnegative().optional(),
    }),
  }),
  z.object({ kind: z.literal("finish"), reason: z.enum(["stop", "length", "tool_calls", "content_filter", "unknown"]) }),
]);
export type StreamChunk = z.infer<typeof StreamChunk>;

export const ProviderError = z.object({
  code: z.enum([
    "auth_failed",
    "rate_limited",
    "timeout",
    "context_overflow",
    "refusal",
    "server_error",
    "malformed_response",
    "premature_eof",
    "connection_failed",
    "unsupported_setting",
    "cancelled",
    "unknown",
  ]),
  message: z.string(),
  retryable: z.boolean(),
  httpStatus: z.number().int().nullable().optional(),
  providerCode: z.string().nullable().optional(),
});
export type ProviderError = z.infer<typeof ProviderError>;

/** Explicit per-model image capability declaration (defaults to unavailable). */
export const ImageCapabilities = z.object({
  input: z.boolean().default(false),
  generate: z.boolean().default(false),
  edit: z.boolean().default(false),
  maskedEdit: z.boolean().default(false),
  allowedSizes: z.array(z.string()).default(["1024x1024"]),
  allowedFormats: z.array(z.enum(["png", "jpeg"])).default(["png"]),
  maxReferences: z.number().int().nonnegative().default(0),
});
export type ImageCapabilities = z.infer<typeof ImageCapabilities>;


export interface AdapterConfig {
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

export interface StreamHandle {
  chunks: AsyncIterable<StreamChunk>;
  cancel: () => void;
}

export interface ProviderAdapter {
  readonly id: string;
  stream(request: DispatchRequest, signal: AbortSignal): Promise<StreamHandle>;
  listModels?(): Promise<string[]>;
  describeCapabilities?(): Promise<ModelCapability[]>;
}

export const AdapterFactory = z.custom<
  (config: {
    baseUrl: string;
    apiKey?: string;
    headers?: Record<string, string>;
  }) => ProviderAdapter
>();
