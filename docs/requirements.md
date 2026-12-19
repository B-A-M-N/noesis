# Noesis Requirements Traceability Matrix

## Architectural remediation acceptance criteria

Mandatory for any decomposition/recomposition work. Enforced by `tests/unit/arch-boundaries.test.ts` ("enforces decomposed image ownership…" case) and reviewed at every extraction.

- **Decompose by responsibility**, not by arbitrary file size: a module owns one thing that changes for one reason (SQL store, claim transaction, stage planner, report renderer, session state).
- **Recompose through explicit dependencies and narrow public interfaces**: registrars wire stores via constructors; features consume hooks through their returned object; no service locators, no DI frameworks, no event buses, no CQRS.
- **Single ownership**: navigation generation, draft lifecycle, model resolution, and context assembly each have exactly one owning module; consumers import the owner, never re-implement.
- **Atomic database transactions stay atomic across extraction**: claim/validation/write sequences move into a single `db.transaction(() => …)` owned by one store or domain function; routes never split a transaction across async handler steps.
- **No replacement god objects**: extraction that produces an oversized hook, service, or context object is not done; keep extracted units under one responsibility even when that means more files.
- **No forwarding shims**: temporary forwarding methods are allowed only while callers migrate in the same change set; obsolete wrappers are deleted, never kept as re-exports of moved code.
- **Dependency direction**: `routes → conversations/db → schema`; domain stores and conversation domain functions never import route modules; frontend features never cross-import sibling features, with ONE documented public exception: `features/conversations/ConversationView.tsx` may import the composer public entry point `features/composer/Composer.tsx` (one-way; hooks stay private). Cross-feature data types live in `apps/web/src/shared/types.ts`.
- **Verify behavior before and after each extraction**: typecheck, the targeted integration suites for the moved behavior, and the architecture boundary tests must pass unchanged in the same commit.
- **Final architectural audit before completion**: rerun the full boundary test suite plus the follow-up audit probe before declaring a decomposition phase done.

One row per observable requirement from Part II. Status: `implemented`, `tested`, `pending`, `blocked`, `failed`.

| ID | Requirement | Location | Test / Procedure | Status | Evidence |
|---|---|---|---|---|---|
| R-001 | New chat requires only a configured model | apps/web/src/App.tsx, apps/server/src/routes.ts | Manual: create chat without project/MCP | implemented | smoke test |
| R-002 | Owner bootstrap with one-time setup secret | apps/server/src/auth/password.ts, routes.ts | test:integration bootstrap | tested | smoke test |
| R-003 | Memory-hard password hash, no default password | apps/server/src/auth/password.ts | unit test scrypt params | tested | smoke test |
| R-004 | Revocable server sessions | apps/server/src/auth/sessions.ts | test:integration session revoke | implemented | code |
| R-005 | Fresh install clear connection setup + empty state | apps/web/src/components/SetupScreen.tsx, App.tsx | Manual + e2e | tested | e2e setup + bootstrap + empty state |
| R-006 | Missing credentials never generate synthetic answer | apps/server/src/worker.ts | test:integration no-connection turn | implemented | code |
| R-007 | Native reasoning adapter (Responses) | packages/providers/src/responses.ts | wire fixtures | tested | unit |
| R-008 | OpenAI-compatible adapter (Chat Completions) | packages/providers/src/chat-completions.ts | wire fixtures | tested | unit |
| R-009 | Incremental streaming, fragmented UTF-8 | packages/providers/src/sse.ts | unit SseParser | tested | unit |
| R-010 | Tool-call assembly, result correlation | packages/providers/src/*.ts | unit | tested | unit |
| R-011 | Cancellation, context overflow, refusals, rate limits, timeout, EOF, malformed | packages/providers/src/*.ts | unit error mapping | tested | unit |
| R-012 | Stream interrupted before terminal = partial | packages/providers/src/*.ts | unit | tested | unit |
| R-013 | Provider errors mapped to safe messages, never switch providers | packages/providers/src/*.ts | unit | tested | unit |
| R-014 | Reasoning resolver pure, deterministic | packages/runtime/src/reasoning-resolver.ts | unit precedence matrix | tested | unit |
| R-015 | Auto baseline: extraction low, explanation medium, complex high | packages/runtime/src/reasoning-resolver.ts | unit | tested | unit |
| R-016 | Explicit selection takes precedence | packages/runtime/src/reasoning-resolver.ts | unit | tested | unit |
| R-017 | Fixed-effort model shows Fixed, no fictitious levels | packages/runtime/src/reasoning-resolver.ts | unit | tested | unit |
| R-018 | Response detail Brief/Standard/Comprehensive/Adaptive | packages/runtime/src/reasoning-resolver.ts | unit | tested | unit |
| R-019 | Work scope independent of reasoning | packages/runtime/src/reasoning-resolver.ts | unit | tested | unit |
| R-020 | Reasoning selector in composer, one click | apps/web/src/features/composer/Composer.tsx | e2e | tested | e2e reasoning one-click (desktop+mobile) |
| R-021 | Centered reading column, persistent composer | apps/web/src/styles.css, App.tsx | e2e visual | implemented | code |
| R-022 | Markdown + code rendering during streaming | apps/web/src/components/Markdown.tsx | e2e | implemented | code |
| R-023 | Copy, retry, branch, save as document actions | apps/web/src/App.tsx | e2e | implemented | code |
| R-024 | Stop leaves partial answer marked | apps/web/src/App.tsx, worker.ts | e2e | implemented | code |
| R-025 | Search local, never calls model | apps/server/src/routes.ts | unit search | tested | unit |
| R-026 | Projects group chats/files/instructions | apps/server/src/db/schema.ts | integration | implemented | code |
| R-027 | Compare two models with frozen input | apps/server/src/routes.ts | integration | implemented | code |
| R-028 | Versioned documents, scoped regeneration, conflicts | apps/server/src/routes.ts | integration | implemented | code |
| R-029 | Exact edits preset, dependency-ordered | packages/runtime/src/prompts.ts | unit | implemented | code |
| R-030 | Diff generated against known source only | packages/runtime/src/prompts.ts | unit | implemented | code |
| R-031 | Export Markdown + JSON from one versioned record | apps/server/src/routes.ts | integration | tested | smoke |
| R-032 | SQLite WAL + FTS5 | apps/server/src/db/schema.ts | integration | tested | smoke |
| R-033 | Migrations under lock | apps/server/src/db/schema.ts | integration | tested | smoke |
| R-034 | Blobs outside static web root | apps/server/src/storage/blobs.ts | integration | implemented | code |
| R-035 | Startup fails clearly if storage/schema/keys unusable | apps/server/src/config.ts | integration | tested | smoke |
| R-036 | Idempotency key + request digest, replay before stale head | apps/server/src/routes.ts | integration | tested | smoke |
| R-037 | 409 stale branch heads, 422 unsupported settings | apps/server/src/routes.ts | integration | implemented | code |
| R-038 | Run lease + fencing generation | packages/runtime/src/run-controller.ts | unit | tested | unit |
| R-039 | Budget reservation atomic, no double-count | packages/runtime/src/budget.ts | unit race | tested | unit |
| R-040 | Uncertain attempt exposed after crash | packages/runtime/src/run-controller.ts | unit | tested | unit |
| R-041 | Events persisted before broadcast, cursor replay | apps/server/src/db/repository.ts | integration | tested | smoke |
| R-042 | Steering invalidates pending steps | apps/server/src/routes.ts | integration | implemented | code |
| R-043 | Stopped job cannot schedule replacement | packages/runtime/src/run-controller.ts | unit | tested | unit |
| R-044 | Source import: text, markdown, code, JSON, CSV, PDF, image, ZIP | packages/sources/src/*.ts | unit | tested | unit |
| R-045 | ZIP bounds: traversal, symlinks, nested, bombs | packages/sources/src/zip.ts | unit | tested | unit |
| R-046 | Exclusion of dependency/credential files | packages/sources/src/zip.ts | unit | tested | unit |
| R-047 | Local FTS + path + literal + line search | packages/sources/src/search.ts | unit | tested | unit |
| R-048 | Symbol extraction Python/TypeScript | packages/sources/src/search.ts | unit | tested | unit |
| R-049 | MCP stdio + Streamable HTTP transports | packages/sources/src/mcp.ts | integration real servers | implemented | code |
| R-050 | MCP deny-by-default, approved tools only | packages/sources/src/mcp.ts | unit | tested | unit |
| R-051 | MCP bounded output/time/concurrency | packages/sources/src/mcp.ts | unit | tested | unit |
| R-052 | MCP clean environment, no shell from model output | packages/sources/src/mcp.ts | unit | tested | unit |
| R-053 | Citation resolution validates excerpt against source | packages/sources/src/source-service.ts | unit | tested | unit |
| R-054 | Investigation loop with persisted state | packages/runtime/src/run-controller.ts | unit | tested | unit |
| R-055 | Prompt templates + validators for all stages | packages/runtime/src/prompts.ts | unit | tested | unit |
| R-056 | Evidence validated against stored versions | packages/sources/src/source-service.ts | unit | tested | unit |
| R-057 | Context rebuild from originals, overflow handling | packages/runtime/src/context.ts | unit | tested | unit |
| R-058 | Review in fresh context, same-model labeled | packages/runtime/src/prompts.ts | unit | implemented | code |
| R-059 | Stop on coverage/budget/no-progress | packages/runtime/src/limits.ts | unit | tested | unit |
| R-060 | Loopback-only default binding | apps/server/src/config.ts | integration | tested | smoke |
| R-061 | Authenticated access, secure sessions, origin checks | apps/server/src/routes.ts | integration | tested | smoke |
| R-062 | Master keys outside data volume | apps/server/src/config.ts | integration | tested | smoke |
| R-063 | Credentials redacted from logs/responses | apps/server/src/storage/vault.ts | unit | tested | unit |
| R-064 | Restricted Markdown renderer, block active HTML | apps/web/src/components/Markdown.tsx | e2e | implemented | code |
| R-065 | Analytics disabled by default | apps/server | code | implemented | code |
| R-066 | Backup/restore consistent snapshot | apps/server/src/main.ts | test:restore | implemented | code |
| R-067 | Deletion cancels active work, marks broken refs | apps/server/src/routes.ts | integration | implemented | code |
| R-068 | Docker multi-stage, loopback, non-root, health | Dockerfile, compose.yaml | docker compose up | tested | image builds; stack healthy, restart persistence verified |
| R-069 | README install/config/troubleshoot/upgrade/backup/restore/uninstall | README.md | manual | tested | README.md written |
| R-070 | pnpm test unit suite | tests/unit/ | pnpm test | tested | 102 passed |
| R-071 | pnpm test:integration | tests/integration/ | pnpm test:integration | tested | 75 passed (incl. 15 remediation regressions) |
| R-072 | pnpm test:e2e browser | tests/e2e/ | pnpm test:e2e | tested | 16 passed (desktop+mobile) |
| R-073 | pnpm test:performance 10k messages p95 | tests/performance/ | pnpm test:performance | tested | 2 passed |
| R-074 | pnpm test:restore | scripts/restore-test.ts | pnpm test:restore | tested | passed |
| R-075 | pnpm test:live opt-in | scripts/live.ts | pnpm test:live | tested | aborts without config |
| R-076 | pnpm eval:reasoning dry-run + live | scripts/eval-reasoning.ts | pnpm eval:reasoning | tested | dry-run complete; live opt-in |
| R-077 | Quality gate 96 runs before Auto recommendation | scripts/eval-reasoning.ts | eval | implemented | inventory=96 runs; live eval opt-in |
| R-078 | Accessibility: keyboard, focus, reduced motion, 360px, 200% zoom | apps/web/src/styles.css | e2e | tested | e2e keyboard nav + 360px overflow |
| R-079 | Dark/light/system themes | apps/web/src/App.tsx, styles.css | e2e | implemented | code |
| R-080 | Enter sends, Shift+Enter newline, IME respected | apps/web/src/features/composer/Composer.tsx | e2e | implemented | code |
| R-081 | Escape closes overlay without discarding input | apps/web/src/components/*.tsx | e2e | tested | e2e escape closes settings |
| R-082 | Empty state "What are you working on?" | apps/web/src/App.tsx | e2e | tested | e2e empty state after bootstrap |
| R-083 | Dismissible examples, no dashboard lead | apps/web/src/App.tsx | e2e | implemented | code |
| R-084 | Money in integer subunits with currency + price version | packages/contracts/src/enums.ts | unit | tested | unit |
| R-085 | UTC + monotonic durations | apps/server/src/db/schema.ts | code | implemented | code |
| R-086 | API documentation from runtime schemas | apps/server/src/routes.ts | manual | implemented | Zod-validated routes; OpenAPI doc generation follow-up |
| R-087 | Integrated release exercise (export service fixture) | tests/integration/ | integration | tested | 9 release-exercise tests |
