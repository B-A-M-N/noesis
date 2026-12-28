/** Diagnostics + content-extraction helpers (G-4 decomposition). */
import { STDERR_TAIL_BYTES } from "./types.js";
import type { McpServerConfig } from "./types.js";

/** Redact credential material from retained stderr before it is stored or
 * surfaced: the server's own bearer token, plus obvious key-shaped values
 * the child may echo. Best effort by design — diagnostics are not a secret
 * channel, but the operator's token must never land in one. */
export function redactDiagnostics(text: string, config: McpServerConfig): string {
  let out = text;
  if (config.bearerToken && config.bearerToken.length >= 8) {
    out = out.split(config.bearerToken).join("[redacted]");
  }
  for (const [, value] of Object.entries(config.env ?? {})) {
    if (typeof value === "string" && value.length >= 8) {
      out = out.split(value).join("[redacted]");
    }
  }
  return out;
}

export function extractText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (item == null || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    if (o["type"] === "text" && typeof o["text"] === "string") parts.push(o["text"]);
  }
  return parts.join("\n");
}

export function extractContentText(content: unknown): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (typeof content === "object" && "text" in content) {
    const t = (content as { text?: unknown }).text;
    return typeof t === "string" ? t : "";
  }
  return "";
}

/** Clean environment for stdio launch: no inherited secrets (operator profile may add bounded entries). */
export function cleanEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env;
}

/** Bounded stderr tail retention per connection (bytes). Drainage is the
 * goal — an unread stdio pipe eventually applies backpressure to the child
 * and blocks protocol handling; the retained tail is a bounded bonus for
 * failure diagnostics, never a buffer contract. */
export { STDERR_TAIL_BYTES };
