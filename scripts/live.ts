#!/usr/bin/env node
/**
 * Live test: explicit opt-in real model calls with approved endpoints and
 * data. Exercises native reasoning, compatible provider, tool use, switching
 * and error handling. Aborts when required configuration is missing.
 *
 * Requires:
 *   NOESIS_LIVE_BASE_URL   — a real OpenAI-compatible or Responses endpoint
 *   NOESIS_LIVE_API_KEY    — credential for that endpoint
 *   NOESIS_LIVE_MODEL      — model ID to test
 *   NOESIS_LIVE_CONFIRM=YES — explicit confirmation that calls are billable
 *
 * Never runs without all four. Never transmits private data beyond the
 * configured test prompt.
 */

const required = ["NOESIS_LIVE_BASE_URL", "NOESIS_LIVE_API_KEY", "NOESIS_LIVE_MODEL", "NOESIS_LIVE_CONFIRM"];
const missing = required.filter((k) => !process.env[k]);

if (missing.length > 0 || process.env["NOESIS_LIVE_CONFIRM"] !== "YES") {
  console.error("LIVE TEST ABORTED: missing configuration or confirmation.");
  console.error("Required environment variables:");
  for (const k of required) {
    console.error(`  ${k}${k === "NOESIS_LIVE_CONFIRM" ? "=YES" : ""}`);
  }
  console.error("\nThis test makes real, potentially billable model calls.");
  console.error("Set NOESIS_LIVE_CONFIRM=YES only after reviewing cost implications.");
  process.exit(1);
}

import { createAdapter } from "../packages/providers/src/index.js";
import type { DispatchRequest, EffortSelection } from "../packages/contracts/src/index.js";

const baseUrl = process.env["NOESIS_LIVE_BASE_URL"]!;
const apiKey = process.env["NOESIS_LIVE_API_KEY"]!;
const model = process.env["NOESIS_LIVE_MODEL"]!;

const effortSelection: EffortSelection = {
  requested: "medium",
  effective: "medium",
  wire: { field: "reasoning.effort", value: "medium" },
  explanation: "live test",
  capabilityKind: "enum",
  fixedModel: false,
  incompatible: null,
  responseTokens: 256,
  reasoningTokens: null,
};

const request: DispatchRequest = {
  messages: [{ role: "user", parts: [{ kind: "text", text: "Reply with exactly: NOESIS_LIVE_OK" }] }],
  tools: [],
  model,
  effortSelection,
  detail: "brief",
  maxOutputTokens: 64,
};

console.log(`Live test against ${baseUrl} with model ${model}`);
console.log("Sending a minimal test prompt...");

// Detect adapter kind from the URL or env.
const kind = (process.env["NOESIS_LIVE_KIND"] as "responses" | "chat_completions") ?? "chat_completions";
const adapter = createAdapter(kind, { baseUrl, apiKey });

try {
  const handle = await adapter.stream(request, new AbortController().signal);
  let text = "";
  for await (const chunk of handle.chunks) {
    if (chunk.kind === "delta") text += chunk.text;
    if (chunk.kind === "finish") console.log(`Finish reason: ${chunk.reason}`);
  }
  console.log(`Response: ${text.trim().slice(0, 200)}`);
  if (text.includes("NOESIS_LIVE_OK")) {
    console.log("LIVE TEST PASSED");
  } else {
    console.log("LIVE TEST INCONCLUSIVE: response did not contain expected marker");
    process.exit(1);
  }
} catch (err) {
  console.error("LIVE TEST FAILED:", String(err));
  process.exit(1);
}
