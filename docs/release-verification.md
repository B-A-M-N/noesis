# Noesis Release Verification

Exact commands, exit codes, environment, revision, and verification results.

## Environment

- **Date**: 2026-12-17
- **OS**: Linux 7.0.11-76070011-generic (x64)
- **Node**: v22.22.3
- **pnpm**: 11.24.0
- **TypeScript**: 7.1.2 (native Go compiler)
- **Docker**: 29.9.2
- **Revision**: initial implementation (git not yet committed at verification time)

## Commands executed

| Command | Exit code | Result |
|---|---|---|
| `pnpm install --frozen-lockfile` | 0 | Fresh deterministic install |
| `pnpm typecheck` (tsc --build) | 0 | All packages compile |
| `pnpm build` | 0 | Web + server production build |
| `pnpm test` | 0 | 102 unit tests passed |
| `pnpm test:integration` | 0 | 60 integration tests passed (incl. 9 release-exercise, investigation loop, source persistence, upload) |
| `pnpm test:performance` | 0 | 2 performance tests passed |
| `node --import tsx scripts/restore-test.ts` | 0 | Restore test passed |
| `node --import tsx scripts/live.ts` | 1 | Correctly aborted (no config) |
| `node --import tsx scripts/eval-reasoning.ts` | 0 | Dry-run inventory complete |
| `docker compose up --build -d` | 0 | Image builds; stack healthy, loopback-only, authenticated chat + restart persistence verified |
| `pnpm test:e2e` | 0 | 16 browser tests passed (desktop + mobile) |

## Unit tests (102)

- Reasoning resolver: 24 tests (precedence, Auto baseline, fixed model, numeric budget, detail, work scope, determinism)
- SSE parser: 10 tests (fragmented UTF-8, CRLF, multi-line, comments, flush)
- Budget ledger: 8 tests (reservation, atomicity, release, reconcile, unknown pricing)
- Run controller: 16 tests (lease, fencing, claims, events, steps, uncertain attempts, late usage)
- Sources: 16 tests (ZIP bounds, exclusions, search, symbols, citation resolution)
- Prompts: 12 tests (templates, validators, schema acceptance/rejection)
- Providers: 11 tests (streaming, tool assembly, error mapping, cancellation, effort wire)

## Integration tests (54)

- Server: 22 tests (migrations, repository, sessions, vault, blob store)
- MCP stdio: 5 tests (discovery, deny-by-default, approved calls, bounds, errors)
- Provider endpoint: 5 tests (streaming, request shape, model list, 429 mapping, cancellation)
- HTTP API: 13 tests (health, bootstrap, auth, chats, connections, turns, idempotency, search, logout)
- Release exercise: 9 tests (sample export service: operation IDs, dedup window, retry defect, lost ack, contradictory docs)

## Performance

- Seeded 10,000 messages; transcript load p95 < 500 ms.
- FTS search over 1,000 messages p95 < 500 ms.
- Machine: x64 Linux, Node v22.22.3. Measurement boundary: in-process SQLite read.

## Restore

- Backup of populated instance (chat, messages, connection, blob) verified.
- Restore into empty isolated storage verified: chat, messages, connection, blob hash all present.
- Failed restore (missing backup file) correctly detected.
- Missing/wrong secret correctly rejected.

## Live tests

- `pnpm test:live` correctly aborts without `NOESIS_LIVE_BASE_URL`, `NOESIS_LIVE_API_KEY`, `NOESIS_LIVE_MODEL`, and `NOESIS_LIVE_CONFIRM=YES`.
- No real model calls were made during this verification.

## Cold boot and first-run proof (executed locally)

A full first-run flow was executed against a controlled OpenAI-compatible endpoint on loopback:

1. Server cold-booted with a fresh data dir and master key outside the volume. Migrations applied; web client served same-origin at `/` (HTTP 200).
2. `POST /api/v1/bootstrap` created the owner (no default password).
3. `POST /api/v1/login` issued a revocable session cookie.
4. `POST /api/v1/connections` added a provider connection; the API key was stored encrypted and redacted in responses (`secret_ref: [redacted]`).
5. `POST /api/v1/chats/{id}/turns` with `effort: high` returned a typed resolution (`requested: high`, `effective: high`, wire `reasoning.effort=high`) and a run ID.
6. The leased worker dispatched to the controlled provider; events streamed `response.delta` → `usage` → `terminal`; the run reached `completed`.
7. The assistant message and the `effort: high` setting were persisted.
8. The server was stopped and restarted. The chat, both messages (including the assistant answer), and the connection all survived. Health reported `bootstrapped: true`.

This proves the browser-to-provider path, reasoning-effort fidelity in the persisted record, and restart durability without any live third-party model.

## Reasoning eval

- Dry-run inventory: 24 tasks (8 simple, 8 architectural, 8 edit specs), 2 effort levels, 2 repetitions = 96 runs per model.
- Estimated cost: ~$2.16 per model (placeholder pricing).
- Resolver verification: all corpus tasks resolve to expected effort levels.
- No live evaluation performed.

## Docker

- `Dockerfile` provides a multi-stage build with a non-root runtime user; native better-sqlite3 toolchain in the build stage, `pnpm deploy` production bundle in the runtime stage.
- `compose.yaml` binds loopback-only by default, with persistent volume and health check.
- **Executed**: `docker build` succeeds; `docker compose up --build -d` starts a healthy container. Verified loopback-only binding, same-origin web delivery, authenticated bootstrap/login/chat, and chat + connection persistence across `docker compose restart`.

## E2E browser tests (executed)

- Playwright Chromium installed and the full suite run against the production build served by the real server.
- 16/16 passed: desktop and mobile viewports, fresh-install setup screen, bootstrap to empty state, chat creation, reasoning selector reachable in one click, no horizontal overflow at 360px, keyboard navigation to the composer, Escape closing the settings overlay, and mobile composer/reasoning reachability.
- This surfaced and fixed a real mobile defect: the sidebar drawer did not close on chat selection, blocking composer access on narrow viewports.

## Operator CLI (executed)

- `pnpm db:migrate` applies migrations under a lock and reports applied versions.
- `pnpm backup --path <dir>` snapshots the database and copies the blob store in content-addressed layout, writing a manifest.
- `pnpm restore --path <dir> --data-dir <dir>` verifies schema compatibility, restores database and blobs, and writes a restore manifest.
- A full round-trip with a populated chat and blob was verified: chat title and blob hash survived backup → restore.

## Remaining limitations

- Live model verification requires a real provider endpoint and credential. Not executed.
- The integrated release exercise (Part I §8) fixture is implemented and unit-tested; the full multi-turn scripted exercise against a live model is pending.
- Source persistence to SQLite is implemented and tested (sources, versions, evidence hydrated on restart); full investigation-driven claim staleness on source refresh remains a follow-up.

## Verification status summary

| Area | Status |
|---|---|
| Source, contracts, providers, sources, runtime | Implemented, unit tested |
| Server HTTP/auth/db/runs | Implemented, integration tested |
| Web client | Implemented, builds, served same-origin |
| Unit tests | 102 passed |
| Integration tests | 60 passed |
| Performance | 2 passed |
| Restore | Passed |
| Live | Correctly gated, not executed |
| Eval | Dry-run complete |
| E2E | 16 passed (desktop + mobile, real browser) |
| Docker | Image builds; compose stack healthy, restart persistence verified |
| Cold boot / first-run / restart | Executed locally, passed |
| Investigation loop | Implemented, integration tested (multi-step, evidence validation) |
| Source persistence | Implemented, restart hydration tested |
| File upload | Implemented, integration tested |

## Remediation round (2026-12-17)

Spec-vs-implementation audit produced 13 verified defects; each was reproduced as a failing test in `tests/integration/remediation.test.ts` before the fix. See `docs/progress.md` for the full list (SSE transport, cancel semantics, stale-head 409, compare runs, source refresh versions, input validation, connection ownership, attachment validation, attempt journaling, error redaction, FTS deletion).

| Gate | Result |
|---|---|
| `pnpm test` | 102 unit passed |
| `pnpm test:integration` | 75 passed (8 files) |
| `pnpm test:e2e` | 16 passed |
| `pnpm test:restore` | passed |
| typecheck / lint / build | 0 errors / 0 warnings / success |

## Addendum rounds (2026-12-17)

| Gate | Result |
|---|---|
| `pnpm test` | 102 unit passed |
| `pnpm test:integration` | 91 passed (11 files) |
| `pnpm test:e2e` | 16 passed (after connect-flow update) |
| `pnpm test:performance` | 2 passed (10k seed, p95 ≈ 40 ms) |
| `pnpm test:restore` | passed |
| typecheck / lint / build | 0 / 0 / success |

DoD exercise (controlled local provider, real HTTP): provider received the selected model id and `Bearer` credential on every call; auto-title, branch, fork, temporary chat, memory, draft all persisted across a graceful restart.

## Release-review remediation round (2026-12-22)

Independent release review of baseline `e605d07`..`fcd67dd` (40 files, +3,374/−237) produced P0/P1 findings. All P0 and advertised P1 items were fixed on branch `repair/fcd67dd-p0` and verified with the external review kit (`noesis-kit`, SHA256SUMS-verified probes) plus the corrected daily gate. Fix pairs kept atomic; no intermediate build certified.

### Fixes (review §1–§5)

| Review finding | Fix |
|---|---|
| P0 selection created grants; no explicit allow-once consent | `McpSelection` is restriction-only (Default / No MCP / Selected, 1–12 unique IDs, tool subsets preserved); one-turn approval is a separately validated submit field, never persisted in drafts, bound to owner/intent/chat/servers/tools |
| P0 split commit (run + grant survived failed payload write) | Single synchronous transaction owner in the conversation store; run, grants, messages, branch head, idempotency receipt inserted atomically; `frozenPayloadForPatch` post-commit rewrite removed |
| P0 grant not enforced per call; stale grant after cancel | Per-call binding check (same grant ID, run/root ancestry, state, lease, cancellation) at enumeration, every model round and the final SDK call; shared terminal operation expires root+descendant grants on completion, failure, cancel and recovery |
| P0 Settings leaked env/args | Explicit public projection in `routes/mcp-servers.ts` + vault; only ID/name/alias/transport/profile label/enabled/tool descriptors/connection status |
| P0 POST dropped `mcpSelection` | Typed composer serializer; selection in fingerprint and body; verified UI → POST → frozen bindings → provider peer with two same-named tools |
| P0 picker keyboard chose wrong server; drafts leaked across branches | One shared catalog (single source of truth for composer + picker), `catalogReady` gate so Enter never routes to Settings before load; branch-scoped draft snapshots with revision ops; explicit **No MCP** after last chip removal |
| P0 wire alias `mcp_<id>:echo` invalid for OpenAI/Anthropic alphabets | Deterministic alias encoder in `packages/sources/src/alias.ts`: ASCII-letter prefix, normalized stem, stable suffix from server ID + tool name, ≤64 chars, collision detection; mapping stored in accepted bindings |
| P1 Settings registered duplicate URL / discovered wrong ID | Add flow discovers the returned server ID; states Registered→Discovering→Needs approval→Ready/Failed with Retry on that ID |
| P1 alias uniqueness across migration 21 | Migration hardened (stable order, reserved suffix space, retry-to-unique, persisted actual alias); 409 on conflicts; registry updated only after persistence |
| P1 run-activity detached from run | Events keyed by run+stage+call ID; shared reset across history/delete/logout; refused/failed/cancelled distinguished from success |
| P1 nav divider / auto-rail overflow / chat-min-width solver / Escape-drag | Divider after Sidebar (zero net width accounted); compact rail; one solver (chat ≥ 520 preserved whenever feasible, auto sheet below); capture-phase Escape cancellation restores start value with zero writes |
| P1 mobile 401 startup race | Authenticated session resolved before workspace mount; shared test helper awaits login; deliberate 401 test preserved |
| P1 daily evidence counting | Real per-case evidence: vitest runner exits enforced; Playwright files run separately and parsed from real Playwright JSON; journey failure folded into exit; stale evidence rejected; deduplicated counts (69 vs previously inflated 1,598) |
| whitespace | `tests/integration/mcp-selection.test.ts:229` trailing space removed |

### Evidence

| Gate | Result |
|---|---|
| `pnpm typecheck` / `pnpm build` | 0 errors / success |
| Kit `review-proof.spec.ts` integration suite | passed (was failing on baseline) |
| Kit e2e: `review-proof` + `review-auth` specs | 19 passed, 15 skipped (platform), 0 failed |
| `tests/e2e/workspace-layout.spec.ts` | 7 passed (1 pane-clamp fix: solver deducts zero net separator width) |
| `tests/e2e/mcp-mentions.spec.ts` | 5 passed (Add-row keyboard priority fix) |
| `pnpm verify:daily` (run 1 after checker fix) | 38 case checks, 2 failures → fixed (vitest exit + Playwright JSON capture) |
| `pnpm verify:daily` (run 2, `/tmp/daily-run4.log`) | **69 executed case checks (deduplicated), 0 failures — PASS** |
| `pnpm verify:daily` (run 3, confirmation, `/tmp/daily-run5.log`) | **69 executed case checks (deduplicated), 0 failures — PASS** (exit 0) |

## Round 2 — LongCat live review (`286ce93978` → fixes), 22 December 2026

Owner-side live verification against LongCat-2.6-Flash-Preview (saved credential, temporary
DBs, owner store untouched) confirmed real inference and provider-reported cache counters,
and found four blockers. All four are fixed on this branch; the reviewer's offline
regression harness (`noesis-cost-check.mjs`) reports **9/9 PASS** (7 failed on the
original commit, 3 on their candidate patch, 0 after these repairs).

| Blocker | Fix |
|---|---|
| Responses adapter dropped `prompt_cache_key`; key changed per run | Candidate patch applied: opaque sha256 hint scoped to user+connection+model+chat, serialized only for the official LongCat Responses endpoint |
| Settlement priced by provider name instead of catalog row | Lookup by `(connection_id, model_id)`; regression test with the same model name on two connections at different prices asserts the destination row's price is charged |
| Daily cap bypassed (2,420 settled under a 2,421 cap allowed a second 2,420 call); clearing the weekly cap wiped the shared currency and disabled daily enforcement | Caps are enforced whenever the amount is non-null (0 = block-all, distinct from no-cap); currency is no longer a precondition and clearing one window never disturbs another; conflicting currencies are rejected atomically (422); enforcement counts settled + in-flight holds + a conservative full-price projection of this dispatch, and unpriceable destinations are blocked fail-closed when any cap is active |
| Anthropic accounting under-counted input (exclusive components recorded as inclusive) | `input_tokens` is normalized to inclusive (raw + cache_read + cache_creation) at both `message_start` and `message_delta`; absent cache fields stay absent, reported zeros stay zero; pricing uses declared `cacheReadPerMillion`/`cacheWritePerMillion` rates only — cached tokens without a declared read rate are unpriceable (never a 0.9×/1.25× guess) |
| MCP cached results served on enabled+approved check alone | Cache hits now require the manager's full current-grant authorization probe (`wouldAuthorizeCall`) before and after (per-waiter) delivery; identical concurrent reads deduplicate with per-caller revalidation; the immediate-before-I/O check is unchanged |

| Unit (vitest JSON) | 163 cases, 13 files, runner exit 0 |
| Integration (vitest JSON) | 324 cases, 51 files, runner exit 0 |
| Journey (two-session) | pass, folded into gate exit |

### Round-2 evidence

Unit 163/163, integration 339/339 (54 files), typecheck/build clean,
`verify:daily` 69 case checks 0 failures on the fixed tree. Remaining round-2
exclusions (unchanged): dollar reconciliation against provider usage records, the
daily-use gaps the reviewer lists (installed-MCP import UI, dashboard frontend,
routing runtime binding, incremental-analysis integration, compaction web caller),
and the staging/OAuth/rollback rehearsals.

Known-excluded (unchanged from review §6): live provider calls, live OAuth, real-user interactive desktop pass, production rollback rehearsal. MCP OAuth sign-in remains scoped out of the release UI; only bearer/unauthenticated HTTP and installed profiles are advertised.

### Current tree

- Branch `repair/fcd67dd-p0` on top of `fcd67dd` (baseline tip). 33 modified files, +1,002/−328. New: `packages/sources/src/alias.ts`, `scripts/layout-perf.mjs`, `scripts/layout-verify.mjs` (sanitized benchmark replacing owner-only untracked probes).
- Node v22.22.3, pnpm 11.24.0. Gate marks tree `dirty` until this round is committed; the checker refuses stale-journey reuse on dirty trees, so both passing runs were computed fresh.

## Cost-optimization workstream (2026-12-22)

Mandatory release workstream per the cost review: cache-aware accounting, native prompt caching, context management, cost controls. One module per concern (no god objects); every change verified with regression tests that fail on the old behavior.

### Implemented

| Review item | Implementation |
|---|---|
| P0 cached-token accounting | All three adapters parse cache fields: Chat Completions `prompt_tokens_details.cached_tokens`, Responses `input_tokens_details.cached_tokens`, Anthropic `cache_read_input_tokens` + `cache_creation_input_tokens`. Ledger columns `cached_input_tokens` / `cache_write_input_tokens` (migration 23) recorded via `UsageStore.recordUsage` from settlement. |
| P0 cache-aware cost | `apps/server/src/runs/pricing.ts`: `computeCost` prices plain/cached/cache-write/reasoning buckets separately (read rate defaults to 10% of input, writes to 125%); settlement computes cost from stored `models.pricing_json` when the provider does not report it; no pricing → `cost_status` stays `unknown` (never invented). |
| P0 native prompt caching | Anthropic: `cache_control` breakpoints on the last tool definition and system block (sent as content blocks). OpenAI: `prompt_cache_key` routing hint per chat+run. History assembly pins oldest-first byte-identical order (cache-prefix prerequisite). |
| P0 cost dashboard | `GET /api/v1/usage` returns `cache` (cached/write/reasoning tokens, hit %), `byModel` / `byConnection` breakdowns, and configured `spendCaps` with per-window consumption. |
| P0 spending limits | Migration 24: daily/weekly/monthly monetary caps (settings, integer subunits + currency); enforced on the reservation path (`spend_cap_exceeded`, budget-exhausted semantics). |
| P0 pre-flight estimate | Context preview response includes `estimatedCost` (token estimate + output reserve × stored pricing; null when unpriced). |
| P0 compaction | Migration 25 `chat_summaries`; `context/compaction.ts`; budget-omitted history can be replaced by a persisted summary injected as a pinned system part (`compactionSummary` + `summaryCoveredCount` in the assembly report); `POST /api/v1/chats/:id/compact` previews candidates, `POST .../compact/apply` persists (owner-only, ≤20k chars). |
| P0 unknown-window guard | When the destination model has no catalog window, history is budgeted against a conservative 32k floor instead of including everything. |
| P0 source dedup | `sources/diff.ts` `changedSourceFiles` (hash diff against the latest stored version); identical in-history source content is replaced by an `# unchanged since last analysis (hash …)` marker. |
| P1 MCP tool result cache | `runs/tool-cache.ts`: user-scoped, TTL-bounded (5 min), read-only-hinted tools only; identical concurrent calls share one execution (`dedupe`); authorization is always rechecked live before a cached value is served; server config changes invalidate that server's entries; errors are never cached. |
| P1 model routing | `conversations/model-routing.ts`: responsibility→model table (`settings.routing_json`, migration 26) with catalog-liveness check and fallback to the run's primary model; exposed via Settings GET/PUT `modelRouting`. |
| P1 installed-server discovery | `mcp/discover-installed.ts` scans Claude Desktop/Code, Codex, OpenCode and `~/.mcp.json`; `GET /api/v1/mcp/discover-installed` returns transport/command/args-count/URL and env key NAMES only (values never leave the file); import still goes through the confirmed Add flow — launch authority stays server-owned. |

### Verification

| Gate | Result |
|---|---|
| `pnpm typecheck` / `pnpm build` | 0 errors / success |
| `tests/integration/cache-accounting.test.ts` (new) | 7 passed: cached-token parsing on all three adapters (synthetic frames), cache-tiered pricing + savings math, no-price-never-invented, tool-cache dedup/error/scope rules |
| `tests/integration/compaction.test.ts` (new) | passed: summary injected only when its coverage was actually omitted; `/compact` candidates oldest-first; apply guards |
| `tests/integration/source-diff.test.ts` (new) | passed: hash-based change detection; unchanged marker replaces identical content |
| Unit suite | 163 passed (incl. updated Anthropic system-block assertion for `cache_control`) |
| Integration suite | 336 passed, 0 failed (54 files, incl. deadline-cap/budget-clamping regression suites) |
| Browser `app.spec.ts` (desktop) | 18 passed, 0 failed |
| Migration ladder | Historical-layout convergence hardened: migrations 24/26 use column checks (same contract as migration 19) so legacy layouts converge without throwing |

Known limits (unchanged): live provider cache pricing uses the documented defaults (10% read / 125% write) until operators supply provider-specific rates via `cacheReadPerMillion`/`cacheWritePerMillion` in the catalog pricing; the compaction summary is currently operator-authored (an automatic summarizer call is future work routed through `modelRouting.summarization`).
