import type { PromptTemplate } from "@noesis/runtime";
import { boundedHeadTail, type ValidatedEvidencePacket } from "./evidence-store.js";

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
  repo: { ancestorPath(branchId: string): PriorHistoryMessage[] },
  branchId: string,
  currentUserMessageId: string | null,
  assistantMessageId: string,
): string {
  const path = repo.ancestorPath(branchId);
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

/** Pure stage planner: one bounded input per stage plus a truncation flag. */
export function buildStageInput(
  stage: PromptTemplate["stage"],
  ctx: {
    question: string;
    priorHistory: string;
    sourceMaterial: string;
    frameJson: string | null;
    evidencePackets: ValidatedEvidencePacket[];
    comparisonJson: string | null;
    critiqueJson: string | null;
    synthesisRaw?: string | null;
  },
): { input: Record<string, unknown>; truncated: boolean } {
  const evidenceText = formatEvidencePackets(ctx.evidencePackets);
  const questionWithHistory = ctx.priorHistory
    ? `Prior conversation constraints/context:\n${ctx.priorHistory}\n\nCurrent request:\n${ctx.question}`
    : ctx.question;

  switch (stage) {
    case "frame": {
      const b = boundedHeadTail(ctx.sourceMaterial, 4000);
      return { input: { question: questionWithHistory, context: b.text }, truncated: b.truncated };
    }
    case "checks": {
      const b = boundedHeadTail(ctx.sourceMaterial, 2000);
      return { input: { framed: ctx.frameJson ?? questionWithHistory, sources: b.text }, truncated: b.truncated };
    }
    case "evidence": {
      const b = boundedHeadTail(ctx.sourceMaterial, 12_000);
      return { input: { question: questionWithHistory, content: b.text }, truncated: b.truncated };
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
      const b = boundedHeadTail(ctx.sourceMaterial, 8000);
      return { input: { design: ctx.synthesisRaw ?? ctx.comparisonJson ?? questionWithHistory, sources: b.text }, truncated: b.truncated };
    }
  }
}
