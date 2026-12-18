# Noesis Progress Log

Concise record of completed work, pending items, decisions, commands, and reproducible failures.

## Completed

- **Workspace scaffold**: pnpm workspace, strict TypeScript (TS 7.1.2 native), Node 22 LTS, pinned deps, frozen lockfile.
- **packages/contracts**: Zod schemas for all enums, records, API requests, events, provider-neutral messages, reasoning capabilities.
- **packages/providers**: SSE parser (fragmented UTF-8 tolerant), Responses adapter, Chat Completions adapter, effort-to-wire mapping, error classification.
- **packages/sources**: ZIP import with bounds (traversal/symlinks/nested/bombs), exclusion rules, FTS/literal/path/symbol search, Python/TS symbol extraction, source service with immutable versioning, citation resolution, MCP client (deny-by-default, bounded, clean env).
- **packages/runtime**: Pure reasoning resolver (Auto baseline, precedence, fixed-model, detail, work scope), context builder with overflow, budget ledger (atomic reservation), run controller (lease/fencing/uncertain attempts), prompt templates + validators, stop conditions.
- **apps/server**: Fastify HTTP, SQLite WAL+FTS5, migrations under lock, scrypt password hashing, revocable sessions, secret vault (AES-256-GCM), blob store, repository, API routes (chats/turns/branches/runs/connections/sources/MCP/documents/settings/usage/grants/projects/search/context/backup/restore), leased run worker.
- **apps/web**: React 19 + Vite, centered reading column, persistent composer, reasoning/scope selectors, Markdown rendering (sanitized, highlighted), sidebar with date grouping, setup/login screens, settings panel (connections/MCP/usage), streaming via EventSource, empty state.
- **Smoke tested**: bootstrap → login → create chat → add connection → submit turn → reasoning resolution → run enqueued → messages persisted. Full-stack serving (index.html, assets, SPA fallback, API 404).
- **Unit suite**: 102 tests (resolver, SSE, budget, run controller, sources, prompts, providers).
- **Integration suite**: 60 tests (server, MCP stdio, controlled provider endpoint, HTTP API, release-exercise fixture, investigation loop, source persistence, file upload).
- **Performance**: 10,000-message seed; transcript and FTS search p95 under target.
- **Restore**: backup/restore of populated instance, blob hashes, failed-restore and wrong-secret handling.
- **Live/eval scripts**: `test:live` aborts without opt-in config; `eval:reasoning` dry-run inventory + resolver verification.
- **Packaging**: multi-stage Dockerfile (non-root), compose.yaml (loopback-only), .env.example, CI workflow, README, docs/release-verification.md, sanitized export example.
- **Lint**: oxlint (TS 7 compatible); typecheck + build clean.
- **Cold boot proof**: full first-run flow executed locally against a controlled endpoint; restart durability confirmed.
- **E2E browser suite**: 16 tests (8 desktop + 8 mobile) run against the production build with Playwright Chromium; all pass. Surfaced and fixed a real mobile defect (sidebar drawer did not close on chat selection).
- **Investigation loop**: worker runs a persisted multi-step loop for investigate/review/write scopes (frame → checks/evidence → comparison → critique → synthesis/edits) with schema-validated structured output, evidence validation against stored sources, step records, and stop conditions. Chat remains a single call. Proven by integration test against a controlled endpoint.
- **Source persistence**: sources, immutable versions, and evidence persisted to SQLite (sources/source_versions/excerpts) with content in the blob store; hydrated on startup so search and citations survive restart. Proven by restart test.
- **File upload**: multipart upload endpoint (`POST /api/v1/sources/upload`) with 25 MiB bound, plus a composer attach control. Uploads become searchable versioned sources.
- **Docker**: image builds (native better-sqlite3 toolchain, `pnpm deploy` production bundle); compose stack runs healthy, loopback-only, authenticated chat + restart persistence verified.

## Decisions

- **TypeScript 7.1.2** (native Go compiler): verified `tsc -b` composite builds work. typescript-eslint does not support TS 7, so lint uses oxlint.

## Commands

```bash
pnpm install --frozen-lockfile   # fresh deterministic install
pnpm lint                        # oxlint (TS 7 compatible)
pnpm typecheck                   # tsc --build across all packages
pnpm build                       # web + server production build
pnpm test                        # unit suite (102 passed)
pnpm test:integration            # integration suite (54 passed)
pnpm test:e2e                    # browser suite (needs playwright browsers)
pnpm test:performance            # perf suite (2 passed)
pnpm test:restore                # restore suite (passed)
pnpm test:live                   # live suite (opt-in, aborts without config)
pnpm eval:reasoning              # reasoning eval dry-run
```

## Reproducible failures

- None currently. All smoke tests pass.

## Remediation round (2026-12-17, spec audit)

Reproduced 13 of 15 audit findings as failing tests, then fixed all:

- **F1**: run events endpoint returned JSON, not SSE — browser `EventSource` could never connect. Now real `text/event-stream` with `id:`/`event:`/`data:` frames, Last-Event-ID replay, keepalives, terminal close.
- **F2**: cancel never aborted in-flight provider streams and a late completion could overwrite `cancelled`. Now: cancel aborts via `worker.abortRun`, marks message `partial`, appends terminal event; `updateRunState` refuses terminal→terminal transitions; worker checks closed state before its own terminal close.
- **F3**: turns endpoint had no stale-head protection and non-atomic idempotency. Added `appendMessageAtHead` transaction (head check + append + head update) and 409 on `expectedHeadMessageId` mismatch; contract gained `expectedHeadMessageId`; user `budget` now honored.
- **F4**: compare was a 422 stub. Now creates two isolated sibling branches sharing the parent snapshot, distinct runs per connection, idempotent, rejects identical connections.
- **F5**: source refresh was a no-op. Now creates a new immutable version (content-hash change detection), persists it, returns full version list + `changed`/`contentChanged`.
- **F6/F11**: grants, projects, settings accepted unvalidated raw bodies. Added Zod schemas (`GrantRequest`, `CreateProjectRequest`, settings update) and scope-reference existence checks.
- **F7**: connections had no owner scoping. Migration 2 adds `connections.owner_user_id`; create stamps owner, list filters by it.
- **F8**: turns referencing nonexistent sources/attachments were accepted. Now 404 before append; `attachments` table added in migration 2; uploads create attachment rows.
- **F9**: investigation stages had no attempt journaling. Each stage now reserves/dispatches/receives an attempt row; error path journals the correct uncertain attempt (previously inserted a bogus id).
- **F10**: `failRun` now maps provider errors through `safeErrorMessage` (code+message, no raw payload/URL leakage).
- **F12**: chat deletion left FTS rows (searchable ghosts). `deleteChat` now removes them explicitly.

Also added `GET /api/v1/sources/:id` (was missing; refresh test needed it).

Regression tests: `tests/integration/remediation.test.ts` (15 tests). Gates: 102 unit, 75 integration (was 60), 16 e2e, restore, build, typecheck (0 errors), lint (0 warnings) — all green.
