/**
 * P1-02 bulk-approval proposal logic. Pure and UI-free so the review
 * workflow's semantics are unit-testable: annotations are the primary
 * read-only signal (authoritative advisory from the server), name signals
 * are only a fallback when the annotation is absent, and unrelated existing
 * approvals survive a suggestion pass (union, not replace). The proposal is
 * a suggestion — nothing persists without the operator's explicit confirm.
 */
export interface DiscoveredToolLite {
  name: string;
  description?: string;
  readOnlyHint?: boolean;
}

export interface BulkSummary {
  currentlyApproved: number;
  additional: number;
  revocations: number;
  resulting: number;
}

const NAME_READONLY_RE = /^(get|list|search|read|describe|query|fetch|inspect|await)|(_get|_list)/;

/** Tools the server's own annotations (or, failing that, conservative name
 * signals) mark as read-only. */
export function suggestedReadOnlyTools(discovered: DiscoveredToolLite[]): Set<string> {
  const out = new Set<string>();
  for (const t of discovered) {
    if (t.readOnlyHint !== undefined) {
      if (t.readOnlyHint) out.add(t.name);
    } else if (NAME_READONLY_RE.test(t.name.toLowerCase())) {
      out.add(t.name);
    }
  }
  return out;
}

/** Proposal for a bulk mode. "readonly" UNIONS suggestions into the current
 * approvals (never revokes); "all" approves every discovered tool; "none"
 * proposes the empty set (explicit revocation of everything). */
export function proposeBulkApproval(
  discovered: DiscoveredToolLite[],
  currentApproved: string[],
  mode: "all" | "readonly" | "none",
): { proposed: string[]; summary: BulkSummary } {
  const known = new Set(discovered.map((t) => t.name));
  const current = new Set(currentApproved);
  let proposed: string[];
  if (mode === "all") {
    proposed = [...known];
  } else if (mode === "none") {
    proposed = [];
  } else {
    const suggested = suggestedReadOnlyTools(discovered);
    // Union keeps even approvals the current discovery no longer lists —
    // dropping them here would silently revoke (the operator removes
    // them explicitly in the review list if intended).
    proposed = [...new Set([...currentApproved, ...suggested])];
  }
  const proposedSet = new Set(proposed);
  return {
    proposed,
    summary: {
      currentlyApproved: currentApproved.length,
      additional: proposed.filter((n) => !current.has(n)).length,
      revocations: currentApproved.filter((n) => !proposedSet.has(n)).length,
      resulting: proposed.length,
    },
  };
}
