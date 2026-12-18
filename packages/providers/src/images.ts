import type { AdapterConfig, ProviderError } from "@noesis/contracts";

const MAX_PROVIDER_IMAGE_BYTES = 15 * 1024 * 1024;

export interface ImageGenerateInput {
  model: string;
  prompt: string;
  size?: string;
  quality?: string;
}

export interface ImageEditInput {
  model: string;
  prompt: string;
  /** Upright source PNG bytes. */
  imagePng: Uint8Array;
  /** Optional OpenAI-convention RGBA alpha mask PNG (alpha=0 editable, alpha=255 protected). */
  maskPng?: Uint8Array | null;
  /** Optional additional reference PNGs for models supporting multi-image edits. */
  referenceImages?: Uint8Array[];
  size?: string;
}

export interface ImageProviderOutput {
  bytes: Uint8Array;
  revisedPrompt: string | null;
  requestId: string | null;
  usage: { inputTokens: number | null; outputTokens: number | null } | null;
}

function mapImageHttpError(status: number, bodyText: string): ProviderError {
  const snippet = bodyText.slice(0, 300).replace(/\s+/g, " ").trim();
  if (status === 401 || status === 403) {
    return { code: "auth_failed", message: `Image provider authentication failed (${status})`, retryable: false, httpStatus: status };
  }
  if (status === 429) {
    return { code: "rate_limited", message: `Image provider rate limited (${status})`, retryable: true, httpStatus: status };
  }
  if (status === 400 || status === 422) {
    return {
      code: "unsupported_setting",
      message: `Image provider rejected request (${status}): ${snippet || "invalid parameters"}`,
      retryable: false,
      httpStatus: status,
    };
  }
  return {
    code: status >= 500 ? "server_error" : "unknown",
    message: `Image provider error (${status}): ${snippet || "request failed"}`,
    retryable: status >= 500,
    httpStatus: status,
  };
}

function resolveEndpoint(baseUrl: string, suffix: string): string {
  const clean = baseUrl.replace(/\/+$/, "");
  return `${clean}${suffix}`;
}

function parseBase64ImageResponse(json: unknown, requestId: string | null): ImageProviderOutput {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    throw { code: "malformed_response", message: "Image provider returned a non-object JSON payload", retryable: false } satisfies ProviderError;
  }
  const obj = json as Record<string, unknown>;
  const data = obj["data"];
  if (!Array.isArray(data) || data.length === 0 || !data[0] || typeof data[0] !== "object") {
    throw { code: "malformed_response", message: "Image provider response missing data[0]", retryable: false } satisfies ProviderError;
  }
  const first = data[0] as Record<string, unknown>;
  // Never automatically fetch provider-supplied external URLs (SSRF / unplanned egress risk).
  const b64 = first["b64_json"];
  if (typeof b64 !== "string" || b64.trim().length === 0) {
    throw {
      code: "malformed_response",
      message: "Image provider did not return base64 image data (b64_json); external URL fetching is disabled",
      retryable: false,
    } satisfies ProviderError;
  }
  // Rough upper bound check before decoding base64.
  if (b64.length > Math.ceil(MAX_PROVIDER_IMAGE_BYTES * 1.4)) {
    throw { code: "malformed_response", message: "Image provider response exceeds maximum allowed size", retryable: false } satisfies ProviderError;
  }
  let binary: string;
  try {
    binary = atob(b64.replace(/\s+/g, ""));
  } catch {
    throw { code: "malformed_response", message: "Image provider returned invalid base64 data", retryable: false } satisfies ProviderError;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_PROVIDER_IMAGE_BYTES) {
    throw { code: "malformed_response", message: "Decoded provider image is empty or oversized", retryable: false } satisfies ProviderError;
  }

  let usage: { inputTokens: number | null; outputTokens: number | null } | null = null;
  if (obj["usage"] && typeof obj["usage"] === "object" && !Array.isArray(obj["usage"])) {
    const u = obj["usage"] as Record<string, unknown>;
    const inputTokens = typeof u["input_tokens"] === "number" ? u["input_tokens"] : typeof u["prompt_tokens"] === "number" ? u["prompt_tokens"] : null;
    const outputTokens = typeof u["output_tokens"] === "number" ? u["output_tokens"] : typeof u["completion_tokens"] === "number" ? u["completion_tokens"] : null;
    if (inputTokens !== null || outputTokens !== null) {
      usage = { inputTokens, outputTokens };
    }
  }

  return {
    bytes,
    revisedPrompt: typeof first["revised_prompt"] === "string" ? first["revised_prompt"] : null,
    requestId,
    usage,
  };
}

/**
 * OpenAI Images-compatible provider adapter.
 * Supports POST /images/generations (JSON) and POST /images/edits (multipart).
 * Production code never synthesizes fixture pixels and never auto-fetches URLs.
 */
export class OpenAiImagesAdapter {
  constructor(private readonly config: AdapterConfig) {}

  private fetchImpl(): typeof fetch {
    return this.config.fetchImpl ?? globalThis.fetch;
  }

  private authHeaders(): Record<string, string> {
    const headers: Record<string, string> = { ...(this.config.headers ?? {}) };
    if (this.config.apiKey) headers["authorization"] = `Bearer ${this.config.apiKey}`;
    return headers;
  }

  async generate(input: ImageGenerateInput, signal: AbortSignal): Promise<ImageProviderOutput> {
    const url = resolveEndpoint(this.config.baseUrl, "/images/generations");
    const body: Record<string, unknown> = {
      model: input.model,
      prompt: input.prompt,
      n: 1,
      response_format: "b64_json",
    };
    if (input.size) body["size"] = input.size;
    if (input.quality) body["quality"] = input.quality;

    let res: Response;
    try {
      res = await this.fetchImpl()(url, {
        method: "POST",
        headers: { ...this.authHeaders(), "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (signal.aborted) {
        throw { code: "cancelled", message: "Image generation cancelled", retryable: false } satisfies ProviderError;
      }
      throw { code: "connection_failed", message: `Image provider request failed: ${String(err)}`, retryable: true } satisfies ProviderError;
    }

    const requestId = res.headers.get("x-request-id") ?? res.headers.get("openai-request-id");
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw mapImageHttpError(res.status, text);
    }
    const json = await res.json().catch(() => null);
    return parseBase64ImageResponse(json, requestId);
  }

  async edit(input: ImageEditInput, signal: AbortSignal): Promise<ImageProviderOutput> {
    const url = resolveEndpoint(this.config.baseUrl, "/images/edits");
    const form = new FormData();
    form.append("model", input.model);
    form.append("prompt", input.prompt);
    form.append("n", "1");
    form.append("response_format", "b64_json");
    if (input.size) form.append("size", input.size);
    form.append("image", new Blob([new Uint8Array(input.imagePng)], { type: "image/png" }), "source.png");
    if (input.maskPng && input.maskPng.byteLength > 0) {
      form.append("mask", new Blob([new Uint8Array(input.maskPng)], { type: "image/png" }), "mask.png");
    }
    if (input.referenceImages && input.referenceImages.length > 0) {
      input.referenceImages.forEach((refBytes, idx) => {
        form.append("reference_image", new Blob([new Uint8Array(refBytes)], { type: "image/png" }), `ref_${idx}.png`);
      });
    }

    let res: Response;
    try {
      res = await this.fetchImpl()(url, {
        method: "POST",
        headers: this.authHeaders(),
        body: form,
        signal,
      });
    } catch (err) {
      if (signal.aborted) {
        throw { code: "cancelled", message: "Image edit cancelled", retryable: false } satisfies ProviderError;
      }
      throw { code: "connection_failed", message: `Image provider request failed: ${String(err)}`, retryable: true } satisfies ProviderError;
    }

    const requestId = res.headers.get("x-request-id") ?? res.headers.get("openai-request-id");
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw mapImageHttpError(res.status, text);
    }
    const json = await res.json().catch(() => null);
    return parseBase64ImageResponse(json, requestId);
  }
}
