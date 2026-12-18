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
