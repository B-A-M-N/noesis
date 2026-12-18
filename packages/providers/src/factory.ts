import type { AdapterConfig, ProviderAdapter } from "@noesis/contracts";
import { ChatCompletionsAdapter } from "./chat-completions.js";
import { ResponsesAdapter } from "./responses.js";

export function createAdapter(kind: "responses" | "chat_completions", config: AdapterConfig): ProviderAdapter {
  if (kind === "responses") return new ResponsesAdapter(config);
  // Scope the cooperative client identity to the two local gateway roots.
  const root = config.baseUrl.replace(/[/]+$/, "");
  if (root === "http://127.0.0.1:18769/v1" || root === "http://127.0.0.1:18769/staging/v1") {
    const send = config.fetchImpl ?? fetch;
    return new ChatCompletionsAdapter({
      ...config,
      headers: { ...config.headers, "X-Locus-Local-Client": "noesis" },
      fetchImpl: (input, init) => send(input, { ...init, redirect: "error" }),
    });
  }
  return new ChatCompletionsAdapter(config);
}
