import type { AdapterConfig, ProviderAdapter } from "@noesis/contracts";
import { ChatCompletionsAdapter } from "./chat-completions.js";
import { ResponsesAdapter } from "./responses.js";

export function createAdapter(kind: "responses" | "chat_completions", config: AdapterConfig): ProviderAdapter {
  if (kind === "responses") return new ResponsesAdapter(config);
  return new ChatCompletionsAdapter(config);
}
