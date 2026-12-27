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

## Contribution backlog (updated 2026-12-27, upstream origin/dev `0d7dad75f`)

Post-#2544 state verified: `applyToolDeltas` (playground `page.tsx`) keys by
`output_index` only; `output_item.done` emits `{arguments, argumentsMode:
'replace'}` with no identity checks. Executable repros against the VERBATIM
dev function (tsx harness, `/tmp/repro-upstream.ts`, outputs recorded
2026-12-27) — the scratch harness is disposable, re-derive with the git
command in the lifecycle step 3 if needed.

| Target | Reference | Defect | Evidence | Reproduction | Proposed fix | Upstream test | Effort | Status |
|---|---|---|---|---|---|---|---|---|
| hybridInference playground `applyToolDeltas` (page.tsx) | Noesis `ToolCallAccumulator.keyFor` + per-item rejection; invariant: two items sharing `output_index` must never merge | Two distinct `function_call` items on the same `output_index` silently overwrite: item A (tool_A, A-args) is REPLACED by item B (tool_B, B-args); A's call vanishes with no diagnostic | **Confirmed** — component-path repro on `0d7dad75` (tool row rendered `search`/`No matching MCP server`/B's args after the collision; A gone) | Worktree repro + the shipped regression tests | **PREPARED**: one-predicate fix in `applyToolDeltas` — index matches only when ids are compatible; a different id becomes its own call instead of overwriting | `page.test.tsx` ×2 new (collision keeps both; index-1 call unaffected) + all 56 existing pass; patch `~/Noesis-Reviews/HI-Upstream-Dec25/PR_READY-COLLISION/` | Low | **Validated, patch prepared — awaiting owner authorization** |
| hybridInference playground `applyToolDeltas` | Same accumulator; invariant: `call_id` identifies exactly one invocation | Two items with the SAME `call_id` but different tool names both render → downstream `call_id` correlation (replay transcript) is ambiguous; mirrors Noesis finding D1. NOTE: the prepared index-collision patch leaves a same-id-at-different-index delta creating a second entry — unchanged by design | **Confirmed** — repro: two entries both carrying `id: "call_shared"` with names `tool_A`/`tool_B` | same harness, case C1 | Treat `id` as immutable once set — a delta with a different `id` for an already-`id`-bearing call is a conflict, not a rename | `page.test.tsx`: duplicate call_id with different names → single identity or explicit conflict | Low | Discovered — follow-up candidate, deliberately NOT in the prepared patch |
| hybridInference playground (snapshot vs fragments) | Noesis `reconcileCompletion` (`jsonEquivalent`/`isPrefixOf`) | Snapshot silently overwrites disagreeing fragments (`C3`: streamed `{"q":"streamed"}` → snapshot `{"q":"snapshot"}` with no warning) | **Confirmed behavior, intentional upstream** — maintainer declined the warning in #2544 | same harness, case C3 | Only if maintainers ask: keep fragments visible + mismatch flag (the #2533 author's branch already had this) | n/a until requested | Medium | Declined upstream — do not submit |
| hybridInference gateway translator (`ResponsesStreamTranslator`) | Noesis unit tests: identity-conflict, argument-conflict, duplicate-terminal, `function_call_arguments.done` non-sealing | Gateway always re-emits fragments + identical snapshot today, so #2533's defect is masked upstream-side; translator robustness for non-identical snapshots unverified | Hypothesis (no failing repro; translator not read this pass) | none yet | Read translator; port accumulator reconciliation only if it can emit conflicting snapshots | translator tests, if warranted | Medium | Hypothesis — investigate before any claim |
| Noesis-side: `__malformed_raw` persisted in assistant message parts (500 chars) | D4 from the audit disposition | Malformed raw arguments ride persisted conversation data; log-redaction claims don't cover persistence/retention | Strong (source-level; `execute-turn.ts` assistant parts) | source inspection | Review exposure surfaces (conversation APIs, UI), retention coverage; consider redaction-at-rest | Noesis-side test asserting redaction | Medium | Discovered (internal, not upstream) |

Not a defect — verified no-op: duplicate terminals (C5, idempotent), empty
terminal arguments keeping fragments (C4, matches the 2544 contract). No
upstream issue/PR has been filed or submitted from this backlog; both
Confirmed rows need owner authorization first.
