import type { AdapterConfig, ConnectionKind, ProviderAdapter } from "@noesis/contracts";
import { ChatCompletionsAdapter } from "./chat-completions.js";
import { ResponsesAdapter } from "./responses.js";
import { AnthropicMessagesAdapter } from "./anthropic-messages.js";

export function createAdapter(kind: ConnectionKind, config: AdapterConfig): ProviderAdapter {
  switch (kind) {
    case "responses":
      return new ResponsesAdapter(config);
    case "anthropic_messages":
      return new AnthropicMessagesAdapter(config);
    case "chat_completions": {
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
    default: {
      const _exhaustive: never = kind;
      throw new Error(`Unsupported connection protocol: ${String(_exhaustive)}`);
    }
  }
}
