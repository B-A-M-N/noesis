# Upstream-improvement candidates (hybridInference)

Recorded per the assignment's incidental-contribution rule: Noesis-first, only
items necessary here, passing local tests, and independently reusable. Nothing
in this file has been sent upstream; the owner chooses what to share.

## Contribution lifecycle (lightweight, 2026-12-27)

No new subsystem — this is the working loop, reusing the assets below.

1. **Discover.** Noesis subsystem with strong behavioral coverage (e.g.
   `packages/providers` protocol handling, `tests/unit/sse-parser.test.ts`,
   `ToolCallAccumulator`) maps to an upstream area. Record repo, subsystem,
   upstream issue/PR/source location, the behavior Noesis expects, and why it
   matters. Existing candidates live in the backlog table below.
2. **Compare.** Read the upstream implementation AT ITS CURRENT HEAD (never a
   stale report). A difference from Noesis is a candidate, not a verdict:
   classify as already-fixed / intentional / architectural / defect.
3. **Reproduce.** Run the verbatim upstream function against the suspect
   input (tsx scratch harness, or a failing test in the upstream checkout at
   `~/hi-work/hybridInference` — dev branch). Classify:
   **Confirmed** (failing repro/test) > **Strong** (source-proven path) >
   **Hypothesis**. No speculative fixes.
4. **Isolate the invariant.** State the violated behavior
   implementation-free (e.g. "distinct items must never merge because they
   share an identifier").
5. **Port.** Smallest native patch in the upstream checkout, upstream
   conventions, no Noesis imports, no refactoring, focused regression test.
6. **Validate.** New test + focused upstream suites + typecheck. Fixture
   passes are NOT production qualification.
7. **Prepare.** Title, problem, root cause, minimal fix, test explanation,
   exact commands/results, limitations. NEVER submit without explicit owner
   authorization (HI CONTRIBUTING requires holding pending maintainer reply).

Reusable Noesis assets: `packages/providers/src/responses.ts`
(`ToolCallAccumulator`, `jsonEquivalent`, `isPrefixOf`),
`packages/providers/src/sse.ts` (CRLF-safe parser),
`tests/integration/responses-conflict.test.ts` (real stdio MCP peer audit),
`tests/integration/fixtures/mcp-stdio-server.mjs` (invocation-auditing peer),
`tests/unit/providers.test.ts` (adapter-level conflict scenarios).


### SSE parser splits an event when CRLF crosses network chunks
- Reference — none identified upstream at the pinned Playground revision (framing
  is handled by the runtime's fetch-event-source layer, which may or may not
  share this defect; not verified).
- Noesis — `packages/providers/src/sse.ts` `SseParser.consume`, fixed in commit
  `1af6618`; test `tests/unit/sse-parser.test.ts` ("preserves a named event at
  every byte split including CRLF and UTF-8", 38 splits pass).
- Synthetic input — `"event: delta\r\ndata: {\"value\":\"é\"}\r\n\r\n"` split at
  byte 13 (the trailing `\r` of the first field line).
- Expected/observed — before: two events (`{event:"delta",data:""}` plus an
  unnamed payload event) because the trailing CR was normalized early and a
  phantom blank line was fabricated on join; after: exactly one event with the
  full payload. The parser now holds a pending CR across pushes, spans event
  blocks from the last blank line, and strips field-line CRs.
- Reusable part — the pending-CR state machine plus blockStart cursor is a
  self-contained ~70-line parser; protocol difference: none beyond SSE itself.
- Upstream status — unknown; would need an upstream-side reproducer to confirm.

### Responses tool-call identity correlation (item_id vs call_id)
- Reference — Playground `tools.ts` fragment assembly (read-only inspection;
  behavior replicated server-side per assignment).
- Noesis — `packages/providers/src/responses.ts` `ToolCallAccumulator`, commit
  `43ee5fc`; tests in `tests/unit/providers.test.ts` ("correlates item_id
  fragments to call_A…", "buffers early argument fragments…").
- Synthetic input — the four-event trace in the assignment brief (added with
  `item_A`/`call_A`, two argument deltas keyed by `item_id`, done with complete
  arguments).
- Expected/observed — before: fragments keyed by `item_id` produced a second,
  empty call alongside the `call_id`-keyed one, and done-item arguments could
  duplicate fragment content; after: exactly one `tool_call_delta` under
  `call_A` with the complete arguments (done value wins, never appended twice)
  and exactly one `tool_call_end`. Incomplete calls (no done item) are dropped,
  so partial fragments cannot trigger side effects.
- Reusable part — the accumulator is protocol-shaped (Responses event names)
  but the rule "emit exactly once, only at completion, keyed by the provider
  correlation ID" generalizes.
- Upstream status — unknown.

### Playground loses final Responses tool arguments (HI candidate)

- Where — HI Playground `apps/frontend/src/app/dashboard/(console)/playground/page.tsx`
  (stream consumer) and `api.ts` (`parseStreamEvent`); the tool-delta merger
  lives in `page.tsx` (`applyToolDeltas`) at the reviewed revision. Baseline
  reproduced on current `origin/dev` `9b86ebedb`; fixes verified on the
  rebased contribution branch (see below).
- Noesis resolution (this repository) — `ToolCallAccumulator` treats the done
  item's arguments as the complete value when no fragments arrived, and never
  appends the final value on top of accumulated fragments. Added conflict
  handling: a done item whose `call_id` differs from the buffered identity,
  or whose arguments are not semantically equivalent (JSON-aware: whitespace
  and key order ignored) to the accumulated fragments, is REJECTED — no tool
  chunks are emitted, so a rejected call can never reach MCP execution. The
  violation is logged with safe identifiers only and the stream continues.
- Regression evidence — `tests/unit/providers.test.ts` (final-only,
  duplicate completion, equivalent-JSON acceptance, changed call id, changed
  arguments) and `tests/integration/responses-conflict.test.ts` (zero tool
  executions and a completed run for a conflicting stream, positive control
  for a consistent one, plus a real-stdio-MCP case proving zero tool
  invocations for the rejected call). External diagnostic
  `Noesis-Responses-Check.mjs`: 8/8 (baseline on `cdf3bbc`: 6/8).
- Reusable part — "final item carries a snapshot; merge fragments + snapshot
  with semantic equality; reject contradictions; scope every rejection to
  the correlated item id so siblings and repeats stay correct" generalizes
  to any chunked-then-finalized wire format. A later revision (this commit)
  additionally proved: (a) rejection must be per-item, not accumulator-wide
  — a global conflict drop lost a valid sibling call and could re-emit the
  rejected identity on a repeated terminal event; (b) a syntactically
  incomplete fragment prefix that matches the final value must be completed
  by it, not rejected; (c) diagnostics must carry identifiers and lengths
  only, never raw argument values.

- Upstream status — FILED: `HarvardMadSys/hybridInference#2533` (2026-12-24).
  Repair branch `bamn/fix/responses-final-arguments` (single commit
  `5b1997ad2` on `origin/dev` `91f17cb1a`): conflict calls are visible and
  non-executable/non-replayable (Run/Retry/Continue-with-results all gated,
  replay history excluded), key-order-independent JSON equality,
  corrupted-suffix rejection, `response.function_call_arguments.done`
  handled, accepted snapshots freeze against late appends
  (`argumentsFinalized`), and a component test pins the conflicted UI
  (error banner, no action buttons). Patch ready in
  `~/Noesis-Reviews/HI-Upstream-Dec25/PR_READY/`; PR held pending
  maintainer reply, per HI CONTRIBUTING. Related HI issues #1504
  (requested vs served identity) and #2108 (effort mapping) are separate
  concerns; this candidate does not claim to address either.

### Playground: conflicting output-index registrations silently overwrite a tool call (HI candidate)

- Where — HI Playground `apps/frontend/src/app/dashboard/(console)/playground/page.tsx`,
  `applyToolDeltas` (matched calls by `output_index` alone); base revalidated on
  current `origin/dev` `0d7dad75` (post-#2544).
- Noesis reference — `packages/providers/src/responses.ts` `ToolCallAccumulator`:
  per-item buffering state, terminal fencing by item id AND output index, and
  per-item conflict reconciliation (`identity_conflict` /
  `argument_conflict` rejections scoped to one item so siblings survive) for
  its supported event sequences. NOT claimed: Noesis does not universally
  prevent merging distinct items that share a correlation id — `keyFor`'s
  call_id scan joins two distinct item ids carrying the same `call_id` into
  one entry (verified by execution: name swap on distinct indices, silent
  suppression on the same index). That behavior is pinned by two
  `documents: …` tests in `tests/unit/providers.test.ts` and tracked as a
  separate follow-up below.
- Defect — two distinct `function_call` items claiming the same `output_index`:
  the second silently replaced the first (component-path repro: item A
  `get_weather`/`{"city":"Paris"}` at index 0, then item B
  `search`/`{"q":"docs"}` at index 0 → tool row rendered `search` with B's
  arguments and `No matching MCP server`; A gone, no diagnostic).
- Evidence — Confirmed (reproduced through the real Playground component in an
  isolated worktree at `0d7dad75`).
- Resolution — identity policy "preserve-both": a call merges into an existing
  entry only when the index matches and the `call_id`s are compatible
  (`call_id` is the discriminator the parser supplies; the item `id` is not
  propagated). A different `call_id` at a taken index becomes its own call.
  Documented limitation: argument-delta events carry no id, so mid-stream
  fragments are index-matched; terminal snapshots (`argumentsMode: 'replace'`)
  supply final arguments. Deliberately preserve-both rather than
  reject-and-diagnose (no protocol-error channel for mid-stream calls; the
  execution path already gates each call behind MCP server + user Run).
- Upstream tests — `page.test.tsx`: collision keeps both rows with their own
  arguments and runs the first with `{"city":"Paris"}`; colliding index does
  not stop a distinct third call (`fc_3`/`c3`) at index 1 (executes with
  `{"city":"London"}`); full file 56/56.
- Validation — isolated worktree `/tmp/hi-collision-fix` at `0d7dad75`:
  focused file 56/56, all playground suites 119/119, `npm run lint` exit 0,
  `npm run type-check` exit 0, `git diff --check` clean. Independent review
  corrections (both-rows assertions, distinct third identity, policy doc,
  README precision) applied.
- Patch — `~/Noesis-Reviews/HI-Upstream-Dec25/PR_READY-COLLISION/`
  (`0001-playground-output-index-collision.patch` + README). Two files:
  `page.tsx` (+19/−2) and `page.test.tsx` (+129). Not committed, not pushed.
- Upstream status — Validated — upstream patch prepared; review corrections
  applied; not submitted (awaiting maintainer authorization, per HI
  CONTRIBUTING). Follow-up candidate (deliberately out of this patch):
  duplicate `call_id` across distinct items still creates a second entry
  sharing that id.

### Resolved: duplicate `call_id` across distinct item ids (Noesis)

- Contract (ratified 2026-12-26) — `item_id` is the primary accumulator
  identity for Responses function calls; a `call_id` is an execution
  correlation key and can drive exactly ONE execution. The wire contract
  requires `function_call_output` to reference `call_id`, so two distinct
  items cannot share one execution identity without downstream ambiguity —
  preserve-both would emit two deltas under one `callId`, which the run
  layer aggregates by `callId` (`dispatch-attempt.ts`), reproducing the
  contamination. Therefore: **a distinct item claiming a `call_id` (or an
  output index) already bound to another item is REJECTED with an
  observable diagnostic; the original item's state is untouched.**
  Id-less events (gateway omits item ids) still join by `call_id` — that
  fallback is compatibility, not identity resolution, and is documented as
  a limit (see case E below).
- Implementation — `packages/providers/src/responses.ts` (+122/−10):
  `keyFor` joins by `call_id` only when identity is compatible (same item
  id, or an entry with no item id yet may adopt one). A distinct item
  hitting a bound `call_id` or bound/emitted `output_index` yields a
  `duplicate:`/`terminal:` sentinel; `registerItem`/`completeItem` convert
  sentinels into two new rejection kinds (`duplicate_call_id`,
  `duplicate_output_index`) fenced via `fenceRejectedItem` (which never
  poisons an index still bound to its live owner). `addArguments` drops
  fragments for sentinel keys so a rejected item can never rebuild state.
  Emitted call owners are remembered (`emittedCallOwner`) so a duplicate
  arriving after the original completed still surfaces the diagnostic.
- Diagnostics — both kinds surface through the existing
  `protocol_violation` chunk (safe identifiers only, no argument values):
  logged via `describeRejection`, recorded in `rejectedToolCalls`, and
  settled as an honest partial/error by the run layer. No breaking change.
- Regression coverage — `tests/unit/providers.test.ts` (+85/−26), all
  through the real adapter stream: (A) duplicate call_id, distinct items —
  newcomer rejected at `added`, original completes exactly once with its
  own name/arguments; (B) fragment isolation — B joining A's `call_id`
  cannot inherit A's buffered fragments, valid ordering
  `addedA → fragA → addedB → doneB → doneA`; (C) same-index collision with
  a distinct `call_id` rejects the newcomer with a diagnostic naming the
  bound item; (D) terminal repeat for a rejected item changes nothing; (E)
  the id-less fallback limit documented explicitly; (F) the pre-existing
  44 scenarios (fragment accumulation, terminal snapshots, duplicate
  terminals, per-item rejection) all pass unchanged.
- Validation — unit suite 50/50 (`tests/unit/providers.test.ts`), full
  unit tree 166/166, Responses integration 5/5
  (`tests/integration/responses-conflict.test.ts`), provider-relevant
  integration 20/20, `tsc --noEmit` clean, eslint clean, `git diff
  --check` clean. Two pre-existing, unrelated integration failures
  (r10-traversal Playwright timeout; mcp-approval-restart flake) reproduced
  on a stashed tree — not caused by this change.
- hybridInference relationship — the Playground collision patch
  (`PR_READY-COLLISION`) remains independently applicable to
  `origin/dev` (`0d7dad75`); its preserve-both policy was the right
  target-native choice there (client-side replay has no execution
  authority and the run is user-gated), and it stays a separate
  contribution pending maintainer authorization. Whether upstream adopts
  the reject-and-diagnose invariant is a separate maintainer decision.
- Status — Resolved (fixed and tested in Noesis; upstream mirror still
  open as a separate, unauthorized contribution).

## Investigation closeout template (Noesis Feedback)

Every upstream-investigation closeout must include this section, filled from
the evidence gathered for that investigation. Keep it inline in the relevant
candidate entry; do not create a separate tracking system.

**Noesis Feedback**
- Finding — one sentence: what the upstream investigation revealed about
  Noesis itself (or "none — finding is target-specific").
- Classification — one of: implementation defect / coverage gap / contract
  gap / documentation defect / compatibility gap / no action.
- Evidence — Verified (reproduced against Noesis source, tests, or runtime;
  cite the probe or test), Inferred (logical, not demonstrated), Unverified
  (needs investigation), or Rejected (investigated; no change warranted).
- Expected contract — the behavior Noesis should guarantee, stated as an
  invariant independent of implementation.
- Actual behavior — what the code does today, with file/line references.
- Recommended action — the smallest justified change, or why no change is
  warranted; note explicitly if it is deferred to a follow-up and why.
- Regression coverage required — the adversarial tests that would distinguish
  correct from incorrect behavior (name them if written; cite them if
  landed).
- Implementation status — pinned / fixed-and-tested / rejected / deferred.

### Closeout — output-index collision investigation (2026-12-26)

**Noesis Feedback**
- Finding — the investigation's upstream defect (index-keyed merging) led
  re-inspection of Noesis's own identity lookup to a sibling ambiguity:
  distinct item ids sharing a `call_id` are merged by `keyFor`'s call_id
  scan, with observable cross-item contamination.
- Classification — verified implementation behavior with unclear contract
  standing (see the three-layer split in the follow-up entry above), plus a
  documentation defect, since fixed (the backlog previously claimed Noesis
  "never merges distinct items sharing an index or correlation id", which
  the code does not establish for the correlation-id case).
- Evidence — Verified: executed adversarial probes against
  `packages/providers/src/responses.ts` (`npx tsx`), then pinned each
  manifestation with a dedicated adapter-level test in
  `tests/unit/providers.test.ts` — three `documents: …` tests, including
  one asserting the exact contaminated argument payload (`{"city":"Paris"}`
  emitted under name `search`).
- Expected contract — ratified 2026-12-26 (see the resolved entry above):
  per-item identity; a `call_id` bound to one item never adopts another;
  collisions rejected per-item with an observable diagnostic.
- Actual behavior (pre-fix) — `keyFor` returned the first buffered entry
  whose `callId` matched, regardless of the incoming item id; distinct
  items shared one entry (name swap on distinct indices; silent
  suppression on the same index; A's buffered fragments emitted as B's
  payload).
- Recommended action — DONE in Noesis: reject-and-diagnose implemented in
  `packages/providers/src/responses.ts` with two new rejection kinds
  surfaced through the existing `protocol_violation` chunk. The
  hybridInference mirror remains a separate, unauthorized contribution.
- Regression coverage — delivered: duplicate-identity rejection tests
  (A/B/C/D above), the id-less fallback limit (E), and all pre-existing
  scenarios unchanged (F). The old `documents: …` pinning tests were
  replaced by contract tests asserting the corrected behavior.
- Implementation status — fixed-and-tested (Noesis); upstream mirror open.
