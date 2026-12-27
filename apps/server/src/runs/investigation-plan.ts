import type { PromptTemplate } from "@noesis/runtime";
import { boundedHeadTail, type MaterialFile, type ValidatedEvidencePacket } from "./evidence-store.js";

/** Structured read metadata retained with a run-local tool receipt (§4.1). */
export interface RemoteReadMeta {
  /** §4.2: authorized server identity the read resolved to (peer grouping). */
  serverId: string;
  /** §4.2: the advertised tool name (raw name) that produced this receipt. */
  toolName: string;
  /**
   * §4.2: canonical JSON of the stable (non-pagination) tool arguments —
   * everything except known pagination fields (offset/nextOffset/cursor/
   * page/limit when it sizes a page). Different stable arguments are a
   * different resource and can neither close another read's continuation nor
   * share its chain.
   */
  resourceArgsKey: string;
  /** §4.2: requested page offset for this read (0 = first page). */
  requestedOffset: number;
  /** §4.2: originating tool call id, tying the receipt to one execution. */
  callId: string;
  peerTruncated: boolean;
  hostTruncated: boolean;
  nonLineOffset: boolean;
  returnedLines: number | null;
  nextOffset: number | null;
}

export interface RemoteReceipt extends MaterialFile {
  readMeta: RemoteReadMeta;
}

/** Pagination-ish argument keys stripped before computing a resource identity. */
const PAGINATION_ARG_KEYS = new Set(["offset", "nextOffset", "cursor", "page", "limit"]);

/** Canonical JSON of the non-pagination (stable) arguments of one tool call. */
export function stableResourceArgs(args: Record<string, unknown>): string {
  const stable: Record<string, unknown> = {};
  for (const k of Object.keys(args).sort()) {
    if (!PAGINATION_ARG_KEYS.has(k)) stable[k] = args[k];
  }
  return JSON.stringify(stable);
}

/**
 * §4.2: resource identity for one authorized read — the tuple that must match
 * for two receipts to participate in the same pagination chain. Includes the
 * authorized server, the advertised tool name and every stable (non-
 * pagination) argument. Raw argument values stay private: never rendered,
 * never logged, never part of user-facing text.
 */
export function readResourceKey(input: {
  sourceId: string | null;
  versionId: string | null;
  serverId: string;
  toolName: string;
  args: Record<string, unknown>;
}): string {
  const stable: Record<string, unknown> = {};
  for (const k of Object.keys(input.args).sort()) {
    if (!PAGINATION_ARG_KEYS.has(k)) stable[k] = input.args[k];
  }
  return JSON.stringify([input.sourceId ?? "", input.versionId ?? "", input.serverId, input.toolName, stable]);
}

/** Message shape the history reader consumes from the conversation store. */
export interface PriorHistoryMessage {
  id: string;
  role: string;
  content: string;
  status: string;
  context_excluded?: number;
}

/** Branch-aware prior conversation history (latest turns, bounded per message). */
export function gatherPriorBranchHistory(
  repo: { conversations: { ancestorPath(branchId: string): PriorHistoryMessage[] } },
  branchId: string,
  currentUserMessageId: string | null,
  assistantMessageId: string,
): string {
  const path = repo.conversations.ancestorPath(branchId);
  const prior = path.filter(
    (m) =>
      m.id !== currentUserMessageId &&
      m.id !== assistantMessageId &&
      m.status !== "streaming" &&
      m.context_excluded !== 1 &&
      (m.role === "user" || m.role === "assistant") &&
      m.content.trim().length > 0,
  );
  if (prior.length === 0) return "";
  return prior
    .slice(-8)
    .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content.slice(0, 1000)}`)
    .join("\n");
}

export function formatEvidencePackets(packets: ValidatedEvidencePacket[]): string {
  if (packets.length === 0) return "(none verified)";
  return packets
    .map(
      (p) =>
        `[${p.id}] ${p.sourceLocator} (${p.claimType}, ${p.supportsOrConflicts}): ${p.claim}\nExcerpt: ${p.excerpt.slice(0, 600)}`,
    )
    .join("\n\n");
}

/**
 * Render run-local authorized tool receipts (§2) as a clearly labeled data
 * section. Tool content stays verbatim and bounded; no credentials, no
 * connection configuration, no unrelated call arguments.
 */
export function formatRemoteReceipts(receipts: RemoteReceipt[]): string {
  if (receipts.length === 0) return "";
  return receipts
    .map((r) => {
      // §4.2: serialize the read limitation with the receipt so the next stage
      // knows whether the peer or the planning window cut the content, and
      // whether a bounded continuation could advance.
      const m = r.readMeta;
      const flags: string[] = [];
      if (m.peerTruncated) flags.push("peerTruncated=true");
      if (m.hostTruncated) flags.push("hostTruncated=true");
      if (m.returnedLines !== null) flags.push(`returnedLines=${m.returnedLines}`);
      if (m.nextOffset !== null) flags.push(`nextOffset=${m.nextOffset}`);
      const meta = flags.length > 0 ? ` [read: ${flags.join("; ")}]` : " [read: complete]";
      return `[receipt] ${r.path}${meta}\n${r.content}`;
    })
    .join("\n\n");
}

/**
 * Window-relative stage budgets (audit Edit 1.3.4): the old hardcoded
 * 4k/2k/12k/8k character ceilings truncated ANY real engineering project
 * and guaranteed `partial` runs. When the model window is known the
 * essential material rides the window (output reserve minus headroom,
 * ×~2.5 chars/token, capped at 160k chars); when unknown, a generous
 * fallback replaces the old blind slices.
 */
function stageMaterialBudgetChars(stage: PromptTemplate["stage"], windowTokens: number | null, maxOutputTokens: number): number {
  if (windowTokens != null && windowTokens > 0) {
    const usable = Math.max(2_000, windowTokens - maxOutputTokens - 4_096);
    return Math.min(160_000, Math.floor(usable * 2.5));
  }
  // Unknown window: conservative-ish but far above the old slices.
  return stage === "checks" ? 32_000 : 48_000;
}

/** Pure stage planner: one bounded input per stage plus a truncation flag. */
export function buildStageInput(
  stage: PromptTemplate["stage"],
  ctx: {
    question: string;
    priorHistory: string;
    sourceMaterial: string;
    frameJson: string | null;
    /** Discriminating checks chosen by the checks stage (audit Edit 1.3.1). */
    checksJson?: string | null;
    evidencePackets: ValidatedEvidencePacket[];
    comparisonJson: string | null;
    critiqueJson: string | null;
    synthesisRaw?: string | null;
    /** Authorized tool receipts gathered in earlier stages (frame/checks). */
    remoteReceipts?: RemoteReceipt[];
    /** Files backing the built-in noesis_source_* tools (audit Edit 1.2):
     * the manifest ride-along for evidence when material is large. */
    sourceToolFiles?: MaterialFile[];
    /** Known model window tokens for the stage dispatch (null = unknown). */
    windowTokens?: number | null;
    /** Stage output reserve (wireMaxOutputTokens) for window math. */
    maxOutputTokens?: number;
  },
): { input: Record<string, unknown>; truncated: boolean } {
  const evidenceText = formatEvidencePackets(ctx.evidencePackets);
  const questionWithHistory = ctx.priorHistory
    ? `Prior conversation constraints/context:\n${ctx.priorHistory}\n\nCurrent request:\n${ctx.question}`
    : ctx.question;
  const budget = stageMaterialBudgetChars(stage, ctx.windowTokens ?? null, ctx.maxOutputTokens ?? 4_096);

  switch (stage) {
    case "frame": {
      const b = boundedHeadTail(ctx.sourceMaterial, budget);
      return { input: { question: questionWithHistory, context: b.text }, truncated: b.truncated };
    }
    case "checks": {
      const b = boundedHeadTail(ctx.sourceMaterial, budget);
      return { input: { framed: ctx.frameJson ?? questionWithHistory, sources: b.text }, truncated: b.truncated };
    }
    case "evidence": {
      const receiptsText = formatRemoteReceipts(ctx.remoteReceipts ?? []);
      const materialText = receiptsText
        ? `${ctx.sourceMaterial}${ctx.sourceMaterial ? "\n\n" : ""}=== Authorized tool receipts (run-local, from earlier stages) ===\n${receiptsText}`
        : ctx.sourceMaterial;
      // Manifest ride-along (audit Edit 1.2): when the inline material was
      // truncated, the file/symbol manifest still tells the model WHAT
      // exists so it can pull exact slices via noesis_source_read.
      const b = boundedHeadTail(materialText, budget);
      const manifest = b.truncated && ctx.sourceToolFiles && ctx.sourceToolFiles.length > 0
        ? `\n\n=== File manifest (full files were truncated; use noesis_source_search / noesis_source_read for exact content) ===\n${ctx.sourceToolFiles.map((f) => `- ${f.path} (${f.content.length} bytes, ${f.content.split("\n").length} lines)`).join("\n")}`
        : "";
      return {
        input: {
          question: questionWithHistory,
          content: b.text + manifest,
          checks: ctx.checksJson ?? "",
        },
        truncated: b.truncated,
      };
    }
    case "comparison":
      return { input: { question: questionWithHistory, evidence: evidenceText }, truncated: false };
    case "critique":
      return { input: { question: questionWithHistory, evidence: evidenceText }, truncated: false };
    case "synthesis":
      return {
        input: { question: questionWithHistory, evidence: evidenceText, comparison: ctx.comparisonJson ?? "", critique: ctx.critiqueJson ?? "" },
        truncated: false,
      };
    case "edits": {
      const b = boundedHeadTail(ctx.sourceMaterial, budget);
      return { input: { design: ctx.synthesisRaw ?? ctx.comparisonJson ?? questionWithHistory, sources: b.text }, truncated: b.truncated };
    }
  }
}
