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
