/** Executor-owned coverage resolution (G-1): §3.3 stage-window omissions and
 * §4.2 pagination-chain closure, extracted verbatim from runInvestigation's
 * settlement phase. Pure-ish: reads state.remoteReceipts/stageWindows, writes
 * the three coverage accumulators plus partial/stopReason — exactly the
 * mutation points the original closure had. */
import { readResourceKey, type RemoteReceipt } from "../investigation-plan.js";
import type { InvestigationState } from "./types.js";

export function terminatesAtLineBoundary(ordered: RemoteReceipt[]): boolean {
  for (let i = 1; i < ordered.length; i++) {
    const prev = ordered[i - 1]!;
    const cur = ordered[i]!;
    const prevEnd =
      prev.readMeta.returnedLines != null ? prev.readMeta.requestedOffset + prev.readMeta.returnedLines : null;
    if (prev.readMeta.nextOffset !== prevEnd || cur.readMeta.requestedOffset !== prevEnd) return false;
  }
  return true;
}
export function safeParseArgs(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw) as unknown;
    return v != null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : { __malformed: true };
  } catch {
    return { __malformed: true };
  }
}
/** Resolve §3.3/§4.2 coverage facts onto the run state. */
export function resolveCoverageLimits(state: InvestigationState): void {
  // §3.3: only an omission at an authoritative coverage stage (evidence; edits for write)
  // means full file coverage is incomplete. Planning-summary truncation alone (frame/checks
  // windows are smaller by design) does not taint the run's coverage claim.
  const evidenceOmitted = state.stageWindows.evidence === true;
  const editsOmitted = state.stageWindows.edits === true;
  if ((evidenceOmitted || editsOmitted) && state.stopReason !== "cancelled") {
    const msg = "One or more scoped files exceeded the stage context window and had omitted middle sections; full file coverage is incomplete.";
    if (!state.coverageLimits.includes(msg)) state.coverageLimits.push(msg);
    state.partial = true;
    state.stopReason = state.stopReason ?? "Scoped source truncated (middle omitted)";
  }

  // §4.2: peer-truncated reads resolve per pagination chain, not per receipt.
  // A chain (same resource, same execution, offsets chaining through
  // nextOffset) is closed only when some authorized response in the run covers
  // the advertised next position. Anything else — missing page, cycle, overlap
  // hiding a gap, conflicting revisions/peers, failed read, host clipping —
  // stays an unresolved coverage limit. Host-window cuts alone stay silent.
  if (state.stopReason !== "cancelled") {
    type Page = { receipt: RemoteReceipt; start: number | null; end: number | null; truncated: boolean };
    // Group by resource identity (source/version/peer/tool/stable-args). Pages
    // of one resource read in one run-stage stream chain across tool rounds;
    // a page served by a different peer, produced by a different tool, or
    // carrying different stable arguments (e.g. a different ref) is a
    // different resource and can neither close another read's continuation
    // nor share its chain. The path for user-facing text comes from the
    // receipt, never from parsing an internal group key.
    const groups = new Map<string, Page[]>();
    for (const r of state.remoteReceipts) {
      const m = r.readMeta;
      const key = readResourceKey({
        sourceId: r.sourceId,
        versionId: r.versionId,
        serverId: m.serverId,
        toolName: m.toolName,
        args: safeParseArgs(m.resourceArgsKey),
      });
      const start = m.returnedLines != null && m.requestedOffset >= 0 ? m.requestedOffset : null;
      const end = start != null && m.returnedLines != null ? start + m.returnedLines : null;
      const list = groups.get(key) ?? [];
      list.push({ receipt: r, start, end, truncated: m.peerTruncated || m.hostTruncated });
      groups.set(key, list);
    }
    for (const [, pages] of groups) {
      const path = pages[0]?.receipt.path ?? "unknown source";
      // Each truncated receipt carries its own continuation duty. A later
      // receipt for another operation can never close an earlier obligation.
      for (const page of pages) {
        const meta = page.receipt.readMeta;
        if (meta.hostTruncated || (meta.nonLineOffset && meta.peerTruncated)) {
          const msg = meta.hostTruncated
            ? `Authorized tool read of ${path} was clipped locally. Full coverage is unverified.`
            : `Authorized tool read of ${path} used non-line offsets. Full coverage is unverified.`;
          if (!state.coverageLimits.includes(msg)) state.coverageLimits.push(msg);
          state.partial = true;
          state.stopReason = state.stopReason ?? msg;
          continue;
        }
        if (!meta.peerTruncated) continue;
        const next = page.receipt.readMeta.nextOffset;
        if (next == null) {
          // Truncated but the peer advertised no continuation position: unknown
          // semantics — cannot prove coverage.
          const msg = `Authorized tool read of ${path} was truncated and advertised no continuation position; coverage of the remainder is unknown.`;
          if (!state.coverageLimits.includes(msg)) state.coverageLimits.push(msg);
          state.partial = true;
          state.stopReason = state.stopReason ?? `Tool read truncated for ${path}`;
          continue;
        }
        // The advertised position is covered only when a compatible page in
        // this chain STARTS exactly there. Follow that page's own continuation
        // transitively: page two advertising page three keeps the run partial
        // until page three is actually read.
        // Offsets refer to numbered lines here. A peer cannot certify an omitted line.
        let expected: number | null = page.end === next && page.start != null && next > page.start ? next : null;
        const seen = new Set<number>();
        let resolved = false;
        while (expected != null && !seen.has(expected)) {
          seen.add(expected);
          const covering = pages.find((p) => p.start === expected);
          if (!covering) break;
          resolved = !covering.receipt.readMeta.peerTruncated;
          expected = covering.receipt.readMeta.nextOffset;
        }
        if (expected != null && seen.has(expected)) {
          // Cursor cycle: unknown semantics — cannot prove coverage.
          resolved = false;
        }
        if (!resolved) {
          const msg = `Authorized tool read of ${path} returned truncated content (returnedLines=${page.receipt.readMeta.returnedLines ?? "unknown"}, nextOffset=${next}); the remainder was not fetched in this run.`;
          if (!state.coverageLimits.includes(msg)) state.coverageLimits.push(msg);
          state.partial = true;
          state.stopReason = state.stopReason ?? `Tool read truncated for ${path}`;
        }
      }
      // Chain closed: no coverage limit; the continuation was actually read.
    }
  }

}
