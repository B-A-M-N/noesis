# Upstream-improvement candidates (hybridInference)

Recorded per the assignment's incidental-contribution rule: Noesis-first, only
items necessary here, passing local tests, and independently reusable. Nothing
in this file has been sent upstream; the owner chooses what to share.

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
- Noesis reference — `packages/providers/src/responses.ts` `ToolCallAccumulator.keyFor`:
  identity lookup never merges two distinct items merely because they share an
  index or correlation id; conflicts are fenced per item.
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
