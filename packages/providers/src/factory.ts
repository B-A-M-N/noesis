import type { AdapterConfig, ConnectionKind, ProviderAdapter } from "@noesis/contracts";
import { ChatCompletionsAdapter } from "./chat-completions.js";
import { ResponsesAdapter } from "./responses.js";
import { AnthropicMessagesAdapter } from "./anthropic-messages.js";

export function createAdapter(kind: ConnectionKind, config: AdapterConfig, chatId?: string): ProviderAdapter {
  // OpenCode Go uses a different root for discovery and a stable session per chat.
  const go = "https://opencode.ai/inference/go";
  const root = config.baseUrl.replace(/[/]+$/, "");
  if (root === go + "/openai/v1" && (kind === "chat_completions" || kind === "responses")) {
    const send = config.fetchImpl ?? fetch;
    config = {
      ...config,
      headers: chatId ? { ...config.headers, "x-opencode-session": "ses_" + chatId } : config.headers,
      fetchImpl: (input, init) => send(input === root + "/models" ? go + "/v1/models" : input, { ...init, redirect: "error" }),
    };
  }
  switch (kind) {
    case "responses":
      return new ResponsesAdapter(config);
    case "anthropic_messages":
      return new AnthropicMessagesAdapter(config);
    case "chat_completions": {
      // Scope the cooperative client identity to the two local gateway roots.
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
