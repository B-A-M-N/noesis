/** Stage execution (G-1): one stage's model dispatch with bounded tool
 * rounds, schema validation retry, the final-payload fit rule and coalescer
 * wiring. Extracted verbatim from investigation.ts. */
import type Database from "better-sqlite3";
import type { ContentPart, DispatchRequest, EffortSelection, PortableMessage, ProviderAdapter } from "@noesis/contracts";
import type { McpClientManager } from "@noesis/sources";
import { estimateTokens } from "@noesis/sources/util";
import { validateStructured, outputContract } from "@noesis/runtime";
import type { PromptTemplate } from "@noesis/runtime";
import type { LeaseToken } from "../dispatch-attempt.js";
import { prepareRequest, dispatchPrepared } from "../prepared-request.js";
import { executeExternalToolCall, parseToolArguments, type ResolvedToolEntry } from "../tools.js";
import { executeSourceToolCall, SOURCE_TOOL_NAMES } from "../source-tools.js";
import { DeltaCoalescer } from "../execute-turn.js";
import { stableResourceArgs, type RemoteReceipt } from "../investigation-plan.js";

export function writeFormatInstructions(format: string): string[] {
  switch (format) {
    case "design":
      return [
        "DELIVERABLE FORMAT — Design document: state the chosen approach first, then each alternative that was seriously considered with why it was rejected, explicit trade-offs, and the conditions under which the design should be revisited.",
      ];
    case "decision_record":
      return [
        "DELIVERABLE FORMAT — Decision record: state the decision, the alternatives evaluated, the constraints honored, the REVERSAL CONDITIONS (what future evidence would overturn this decision), and any decision this one supersedes or depends on.",
      ];
    case "implementation_brief":
      return [
        "DELIVERABLE FORMAT — Implementation brief: scope and non-goals, constraints and dependencies, a step-ordered implementation outline, and ACCEPTANCE TESTS that a reviewer can execute to verify completion.",
      ];
    case "exact_edits":
      return [
        "DELIVERABLE FORMAT — Exact edits: every edit must cite a verified existing path (or mark proposed), a symbol or unambiguous anchor, current behavior, required change, affected callers, invariants that must NOT change, and the failure behavior when the edit is applied to a moved or refactored target.",
      ];
    default:
      return [];
  }
}
export function elapsedMs(startedAt: number, priorActiveMs: number): number {
  return priorActiveMs + (Date.now() - startedAt);
}
export async function runStage(params: {
  db: Database.Database;
  mcp?: McpClientManager;
  runId: string;
  userId: string;
  chatId: string;
  /** Applicable standing instructions, resolved once per run (D shared builder). */
  standingInstructions: string[];
  /** §behavioral: the accepted policy text (null on legacy rows). */
  behavioralPolicyText: string | null;
  connectionId: string | null;
  modelId: string | null;
  adapter: ProviderAdapter;
  effortSelection: EffortSelection;
  detail: "adaptive" | "brief" | "standard" | "comprehensive";
  maxOutputTokens: number;
  tools: DispatchRequest["tools"];
  aliasMap: Map<string, ResolvedToolEntry>;
  remoteReceipts: RemoteReceipt[];
  template: PromptTemplate;
  input: Record<string, unknown>;
  /** Stage name for diagnostics in the final-payload fit refusal. */
  stage: string;
  signal: AbortSignal;
  lease?: LeaseToken;
  /** Revision captured at acceptance, for the per-request reservation recheck. */
  acceptedConnectionRevision?: number | null;
  /** Frozen image attachments authorized at acceptance (audit modes): the
   * stage that examines the material must actually receive the pixels, not
   * a text-only placeholder while the preview showed an image. */
  imageParts: ContentPart[];
  /** Known model context window for the final-payload fit rule (null = unknown). */
  stageWindowTokens: number | null;
  /**
   * Live streaming sink for this stage's text (audit P1-2): wired only on
   * terminal narrative stages so users see progress instead of an empty
   * screen during 30-90s multi-stage runs. The caller owns lease-loss
   * handling — buffered text is discarded, not flushed, on fence loss.
   */
  onDelta?: (text: string) => void;
  /**
   * Resource identities whose bytes ride every stage request (audit
   * between): validated against live SQL at each dispatch transition, so
   * deletion after preparation stops later requests instead of replaying
   * prepared material.
   */
  resourceDeps: Array<{ kind: "attachment"; id: string } | { kind: "source"; id: string }>;
}): Promise<{ ok: boolean; raw: string; leaseLost?: boolean; hadToolCalls?: boolean; rejectedToolCalls?: string[] }> {
  let feedback: string | null = null;
  let lastRaw = "";
  let hadToolCalls = false;

  const detailGuidance =
    params.detail === "brief"
      ? "\n\nResponse detail: Brief. Keep findings and explanations concise and direct."
      : params.detail === "comprehensive"
        ? "\n\nResponse detail: Comprehensive. Include causal trace, supporting evidence, edge cases, tradeoffs, tests, and limitations where material."
        : "";

  for (let validationAttempt = 0; validationAttempt < 2; validationAttempt++) {
    const baseUserPrompt = params.template.user(params.input);
    const userPrompt = feedback
      ? `${baseUserPrompt}\n\nPrevious output failed schema validation: ${feedback.slice(0, 600)}. Return ONLY valid JSON matching the required schema.`
      : baseUserPrompt;
    const messages: PortableMessage[] = [
      {
        role: "system",
        parts: [
          {
            kind: "text",
            // D: the same standing instructions the chat path and preview use
            // (personal, project, memories) accompany EVERY stage, validation
            // retry and follow-on request.
            // §behavioral: the accepted policy (doctrine + composed modules)
            // rides ahead of the standing instructions, exactly once per
            // stage request — reconstructed from the frozen snapshot, never
            // re-resolved from live configuration.
            // Phase 2 (reviewer §5): the output contract is DERIVED from the
            // stage's Zod schema — required fields, types and enum values are
            // stated explicitly instead of inferred from prose. Same source of
            // truth as validateStructured, so prompt and validator cannot drift.
            text: `${params.template.system}\n\n${outputContract(params.template.schema)}${params.behavioralPolicyText ? `\n\n${params.behavioralPolicyText}` : ""}${params.standingInstructions.length > 0 ? `\n\n${params.standingInstructions.join("\n")}` : ""}${detailGuidance}`,
          },
        ],
      },
      // Authorized image parts ride on the SAME final user turn as the stage
      // prompt (audit modes: non-chat wires carried zero images while the
      // preview showed them). Crop-only suppression and revision checks
      // already happened at acceptance; execution cannot widen it.
      { role: "user", parts: [...(params.imageParts.length > 0 ? params.imageParts : []), { kind: "text", text: userPrompt }] },
    ];

    // Bounded external read-tool rounds within this stage (separate from JSON validation retry).
    for (let toolRound = 0; toolRound < 4; toolRound++) {
      // Final-payload fit rule (audit window): estimate the ACTUAL messages
      // about to be serialized (plus tool schemas and the requested output
      // cap) against the model's known window. The pre-loop estimate covers
      // standing material; this check catches per-stage template growth and
      // feedback so an impossible request is refused before transport with
      // the exact shortfall instead of silently overflowing.
      if (params.stageWindowTokens != null) {
        const finalEstimate =
          estimateTokens(JSON.stringify(messages)) +
          estimateTokens(JSON.stringify(params.tools)) +
          params.maxOutputTokens;
        if (finalEstimate > params.stageWindowTokens) {
          throw new Error(
            `Structured stage "${params.stage}" does not fit the model window: final request ~${finalEstimate} tokens, available ${params.stageWindowTokens} (output reserve ${params.maxOutputTokens}).` +
              ` Narrow the instructions or attached material before sending.`,
          );
        }
      }
      const request: DispatchRequest = {
        messages,
        tools: params.tools,
        model: params.modelId ?? params.runId,
        effortSelection: params.effortSelection,
        detail: params.detail,
        maxOutputTokens: params.maxOutputTokens,
      };

      const res = await dispatchPrepared(params.db, prepareRequest({
        request,
        executingRunId: params.runId,
        connectionId: params.connectionId,
        modelId: params.modelId,
        acceptedConnectionRevision: params.acceptedConnectionRevision ?? null,
        resourceDeps: params.resourceDeps,
        windowTokens: params.stageWindowTokens ?? null,
      }), {
        userId: params.userId,
        adapter: params.adapter,
        signal: params.signal,
        lease: params.lease,
        onDelta: params.onDelta,
      });

      if (res.leaseLost) return { ok: false, raw: lastRaw, leaseLost: true, hadToolCalls };
      if (!res.ok) return { ok: false, raw: res.text || lastRaw, hadToolCalls };

      // Rejected provider tool calls are not evidence: if the round offered
      // no executable call and no usable text, stop instead of letting an
      // empty response flow into structured validation.
      if (res.toolCalls.length === 0 && res.rejectedToolCalls.length > 0 && !res.text.trim()) {
        return {
          ok: false,
          raw: lastRaw,
          hadToolCalls,
          rejectedToolCalls: res.rejectedToolCalls.map((r) => r.reason),
        };
      }

      if (res.toolCalls.length > 0 && params.mcp && params.aliasMap.size > 0) {
        hadToolCalls = true;
        const assistantParts: Array<Record<string, unknown>> = [
          ...(res.text ? [{ kind: "text", text: res.text }] : []),
          ...res.toolCalls.map((tc) => {
            const parsed = parseToolArguments(tc.args);
            return {
              kind: "tool_call",
              id: tc.callId,
              name: tc.name,
              arguments: parsed.ok ? parsed.value : { __malformed_raw: tc.args.slice(0, 500) },
            };
          }),
        ];
        messages.push({ role: "assistant", parts: assistantParts as PortableMessage["parts"] });

        for (const tc of res.toolCalls) {
          const toolRes = await executeExternalToolCall({
            origin: "structured",
            db: params.db,
            mcp: params.mcp,
            rootRunId: params.runId,
            runId: params.runId,
            userId: params.userId,
            callId: tc.callId,
            rawName: tc.name,
            rawArgs: tc.args,
            aliasMap: params.aliasMap,
            signal: params.signal,
            lease: params.lease,
          });
          if (toolRes.ok && toolRes.rawText) {
            const parsedArgs = parseToolArguments(tc.args);
            const pathArg =
              parsedArgs.ok && typeof parsedArgs.value["path"] === "string"
                ? parsedArgs.value["path"]
                : tc.name;
            // §4.1: retain the structured read metadata (§3 in tools.ts) with the
            // receipt so later stages and the coverage summary see the actual
            // read limitation. The raw excerpt stays the only validation source.
            const requestedOffset =
              parsedArgs.ok && typeof parsedArgs.value["offset"] === "number" && Number.isSafeInteger(parsedArgs.value["offset"])
                ? parsedArgs.value["offset"]
                : 0;
            params.remoteReceipts.push({
              sourceId: null,
              versionId: null,
              path: pathArg,
              content: toolRes.rawText,
              // §4.2: pagination-chain identity — same resource read within this
              // execution merges only when offsets line up; distinct executions
              // (different tool rounds/stages) never corroborate each other.
              readMeta: {
                serverId: toolRes.serverId ?? "",
                toolName: tc.name,
                resourceArgsKey: stableResourceArgs(parsedArgs.ok ? parsedArgs.value : { __malformed_raw: tc.args.slice(0, 500) }),
                peerTruncated: toolRes.peerTruncated === true,
                hostTruncated: toolRes.hostTruncated === true,
                nonLineOffset: toolRes.nonLineOffset === true,
                returnedLines: toolRes.returnedLines ?? null,
                nextOffset: toolRes.nextOffset ?? null,
                requestedOffset,
                callId: tc.callId,
              },
            });
          }
          messages.push({
            role: "tool",
            parts: [
              {
                kind: "tool_result",
                callId: tc.callId,
                content: toolRes.content,
                isError: toolRes.isError,
              },
            ],
          });
        }
        continue;
      }

      lastRaw = res.text;
      const check = validateStructured(params.template.schema, res.text);
      if (check.ok) return { ok: true, raw: res.text, hadToolCalls };
      feedback = check.feedback;
      break;
    }
  }
  return { ok: false, raw: lastRaw, hadToolCalls };
}