# Noesis Progress Log

Concise record of completed work, pending items, decisions, commands, and reproducible failures.

## Completed

### 2026-12-21 (Acceptance round 3: permission re-checked at every use)

Starting HEAD `4668d3c` (round-2 doc correction), final HEAD `2d929618a7`.
Owner probes untouched; synthetic fixtures only; no live inference, external
calls, or pushes.

- **Delegation (§1).** The accepted child binding AND the parent's authority are
  persisted on the child run record at creation. A per-transport gate
  (`assertChildAuthority`) re-reads CURRENT owner consent and delegation
  allowance immediately before EVERY child transport — initial request,
  tool-result follow-up, retries and resumed work. A withdrawal during the
  child's authorized read stops the follow-up while preserving the first
  request's accounting (outcome `blocked`, reason persisted as `subagent.note`).
  `parentResourceDeps` and the `none()` fallbacks are gone; the same-provider
  default binding (modelRefId "") is captured at acceptance.
- **Grants (§2).** Enumeration is POSITIVE-grant based — a historic revocation
  is never a permanent veto; revoke-then-re-grant re-enumerates for newly
  accepted jobs. The accepted `acceptedTools` ceiling is frozen at acceptance
  (empty = explicit no-tools; null = legacy, fails closed); a later grant can
  never widen a pending job. The historic pre-loop/`revokedServerIds` vetoes
  are removed; the per-call gate (now with a REQUIRED invocation context on
  the production `callTool` path) checks the current positive grant
  scope-aware, immediately before each SDK effect.
- **Image (§3).** Edit preparation (source read, decode, mask conversion)
  completes BEFORE the reservation; `markAttemptDispatched` runs immediately
  before the transport; confirmed pre-I/O failures refund idempotently —
  zero dispatched rows, zero holds (probe: `image-prep` 422 path).
- **MCP (§4).** A per-server configuration generation is captured by every
  in-flight connect and validated after each await; a generation change
  during the handshake closes the stale transport and never caches it.
  Profile env additions reach the transport at registration and startup.
- **Windowing (§5).** The mounted slice is a moving range anchored to stable
  message IDs: older navigation slides BOTH edges back and evicts the far
  edge; `Show newer` is the inverse; return-to-latest re-anchors. The
  declared 240-row cap holds across ten backfills (`bound` probe: peak 240
  rows, DOM bounded ~4.5k elements vs 16,226 before).
- **Migration identity (§review).** Migration 16 remains `section_claims`
  exactly as first released (the 16→17 renumber was reverted); 17 = launch
  profiles. A populated version-16 database (real rows: chat, messages,
  grant, ledger) upgrades in place and retains everything across TWO
  restarts (direct upgrade test, not a fixture mock).
- **Proof.** New `tests/integration/acceptance-round3.test.ts` covers all six
  behaviors on production paths. Mutation checks (disposable archive):
  permanent-veto enumeration, ceiling removal, spawn-gate removal, and
  dispatch-mark-before-preparation each fail their named test for the
  intended reason; the untouched candidate passes.
- **Verification.** `git diff --check 4668d3c..2d92961` exit 0. Full
  `pnpm verify:offline` on `2d929618a7`: exit 0 (build, typecheck, lint, 163
  unit, 280 integration, 2 performance, restore, reasoning dry-run, 80 e2e).
  Fresh `git archive`: cold build exit 0; all seven acceptance probes —
  child-follow, late-grant, regrant, image-prep, oauth-pending, bound,
  root-queued — exit 0 (root-queued 3 consecutive passes); archive suites
  163 unit + 280 integration green. En-route catches: the moving window's
  first design gated the fetch button behind hidden-row count (button never
  rendered — found with an instrumented headless repro) and the armed slide
  consumed before the merge (rows invisible until the next click — fixed
  with an armed-at-length effect).

### 2026-12-21 (Acceptance round 2: delegation binding, per-call grants, operator profiles, evidence honesty, windowing)

Starting HEAD `c0424623e`, final HEAD `dd26934245` (six scoped commits). Owner probes
untouched (md5 `ac3143f…`); synthetic fixtures only; no live inference, external
calls, or pushes.

- **`7b8e208` + `80abebb` — delegation and grants.** Child destinations bind at
  acceptance (`FrozenSubagents.childBindings`, connection/revision/protocol/model);
  `resolveSubagentConfig` selects ONLY from the accepted set — live config can shrink
  authority, never redirect it. A per-spawn gate re-reads CURRENT owner consent from
  the DB (the pre-loop snapshot predates the round's async wait). Child task text
  inherits the parent round's resource deps. Image edit completes all preparation
  (source read/decode/mask) before the final reservation + re-verification. The
  compulsory per-invocation grant check (`mcp.authorizeCall`) fires after slot wait and
  connection setup, immediately before the SDK effect, scope-aware (run's chat/project
  or global) for model/child/structured/manual callers.
- **`6d161b9` + `dd26934` — operator profiles and bounded history.** Migration 18
  persists `launch_profile_id/hash`; startup re-resolves the CURRENT operator profile
  and disables servers whose profile is missing, changed, or legacy-unbound. Cached
  MCP clients retire on credential/endpoint changes. ConversationView mounts a bounded
  trailing window (ref-based; a render-time state clamp caused a render loop and broke
  15 e2e journeys — root-caused by bisecting web-only changes). Window expansion must
  not clamp to the pre-backfill list length (each backfill batch otherwise only became
  visible on the following click).
- **`fee65da` — evidence honesty.** Substring/whole-document inference removed from
  the document revision writer; document-level edges carry forward at their honest
  scope when any prior section is preserved (an appended note inherits nothing but
  cannot void prior support). A synthesis mapping naming only unknown packet IDs
  marks the run partial.
- **Proof.** Mutation checks (disposable or temporary-mutate-restore): forged child
  binding, stale-consent trust, live destination substitution, and raw
  `dispatchModelStream` bypass each fail the named regression test. En-route catches:
  a mutation-restore checkout briefly lost the per-spawn consent gate (re-added,
  re-proven, committed before further mutation runs); the first windowing attempt
  broke 15 e2e journeys (render-loop state clamp).
- **Verification.** `git diff --check c042462..dd26934` exit 0. Full
  `pnpm verify:offline` on `dd26934245`: exit 0 (build, typecheck, lint, 163 unit,
  276 integration, 2 performance, restore, reasoning dry-run, 80 e2e). Fresh
  `git archive`: cold build exit 0; the complete c042462 acceptance kit — child,
  grants, active, paraphrase, mapped, profile, oauth, traverse, history10k — all
  exit 0. history10k p95 open 337ms (1440 fresh 413/701, 390 fresh 311/337),
  search p95 ≤204ms, jump p95 ≤167ms; traverse rendered 880 rows over 10 backfills
  with every returned oldest message verified.
  **Correction (2026-12-21 review):** the kit passing did not establish completion.
  Six later behavioral checks failed twice on `73ba573` — child consent re-check
  during the child's own read, grant widening after acceptance, re-grant veto,
  image dispatch recorded before preparation, in-flight MCP connection surviving an
  authorization change, and unbounded mounted rows (880 by the tenth backfill).
  Those remain open below until corrected.

### 2026-12-20 (Architectural refactor, round 1 — partial; corrected 2026-12-21)

**Status after independent acceptance review of `c042462`: INCOMPLETE.** The six probe
scripts cited below cover the d72a79f findings only; the five delegation/grant defects
from the 3e03fec review still reproduce (child dispatch after consent withdrawal or
attachment deletion, dispatch to a replaced child endpoint, duplicate tool call after
in-call revocation, queued-call dispatch after revocation). Additional accepted gaps:
operator profile snapshots trusted after profile removal, cached HTTP clients not
retired on credential change, evidence fallback still infers by substring, and history
backfill accumulates unboundedly. Retained, verified work is marked below; the
remaining items are being implemented in the follow-up round.

Starting HEAD `3e03fecc12`, final HEAD `902046d45a` (two scoped commits). Owner probes
untouched (md5 `ac3143f…`); no live inference, external calls, or pushes.

- **`3e34223` — single accepted-input contract + mandatory prepared-request dispatch.**
  `AcceptedInputV2` (`apps/server/src/runs/accepted-input.ts`) is the one versioned,
  runtime-validated discriminated union (turn / image_generate / image_edit). Producers
  build only through `buildAcceptedInput` (refuses to build an unbound executable job);
  consumers decode only through `decodeAcceptedInput` (fails closed: `legacy_unbound`
  rows stay read-only with a resubmit action; unknown shapes refuse). All six producers
  migrated; the worker routes via `readAcceptedOperation` (routing only, no authority);
  `execute-turn`/`execute-image` no longer re-parse `frozen_input_json`. The prepared-
  request builder (`prepared-request.ts`) constructs content and its resource
  dependencies together for every real model dispatch (chat rounds, structured stages,
  children, image); `resourceDeps` is a REQUIRED typed field in
  `reserveModelAttempt`/`dispatchModelStream` — an empty set must be claimed explicitly,
  so "no protected content" stays verifiable. Boundary tests added to
  `tests/unit/arch-boundaries.test.ts`: single decode path (4 provenance-read
  exceptions documented in-test) and dispatch-boundary exclusivity.
- **`902046d` — operator MCP stdio profiles, OAuth transport wiring, explicit citation
  mappings, bounded history.** stdio launch authority moved to operator profiles in
  `<NOESIS_DATA_DIR>/mcp-launch-profiles.json`; the browser may only reference
  `profileId` (contract no longer accepts command/args/cwd; Settings UI is a profile
  picker). Profiles re-read at registration; transport merges only the profile's bounded
  env over a clean baseline. OAuth access tokens now reach the actual HTTP transport
  (startup hydration prefers `oauth_secret_ref`; authorization re-registers the config;
  revocation drops the warm client). `SynthesisOutput.supportedByEvidence` makes the
  synthesis name the accepted packet IDs that substantiate it; the publisher validates
  IDs against this run's packets and binds section claims ONLY through that explicit
  mapping (substring inference removed). `GET /chats/:id` gained `beforeMessageId`
  backfill; `activeRun` resolves from branch state, not visible-page membership; the web
  client gained `Load older messages` with branch-checked serialized backfill.
- **Proof.** New permanent coverage: contract tests (6), arch-boundary enforcement (+2),
  MCP post-wait authorization + slot release, per-section evidence carry-forward through
  an editorial append (review2). Mutation harness on a disposable copy: raw
  `dispatchModelStream` bypass, optional-`resourceDeps` rogue caller (compile-fails),
  decoder fail-open, substring citation inference, activeRun suppression, and post-wait
  recheck removal each fail the named test for the intended reason; the untouched
  candidate passes.
- **Verification.** `git diff --check 3e03fecc..902046d` exit 0. Full
  `pnpm verify:offline` on the exact candidate: exit 0 (build, typecheck, lint, 163
  unit, 274 integration, 2 performance, restore, reasoning dry-run, 80 e2e). Fresh
  `git archive` of `902046d45a`: cold build exit 0; all six probe scripts
  (rounds/derived/legacy-chat/capacity/search-send/append) exit 0; Responses check
  8/8; 274 integration + 163 unit green on the archive; 80 e2e green on the archive.

### 2026-12-20 (Release-review P0/P1 remediation: restore, deletion, provider authority, context agreement, run controls)

All six observational probes from the review kit reproduced their findings
on `a6cdb133` in a disposable build before any edit. Fixes by commit:

- **`f28ff8c6` — restore trustworthiness + draft deletion (A, B).**
  Reproduced: missing-blob CLI restore exited 0; in-process service restore
  left the old handle serving two chats while a fresh handle saw one;
  purged temporary chat kept its draft in the live DB and the next backup.
  Now: single read-only verifier (versioned manifest, DB digest, schema
  range, integrity, FK, every retained shard); offline staged restore into
  EMPTY targets only; HTTP live-swap retired with an explicit 503;
  snapshots sanitize sessions/setup-state/credentials; migration 11 gives
  drafts a branch FK; one transactional deletion path (delete, project
  cascade, TTL) signals the worker; draft PUT rejects deleted/expired
  scopes in-transaction. 17 permanent cases.
- **`ac134e1b` — provider authority (C).** Reproduced: queued turn
  dispatched after the connection was disabled; endpoint-A listing landed
  on the B configuration. Now: connection `config_revision` (migration 12)
  bumped on identity changes; acceptance captures the revision; execute-turn
  rechecks enabled+revision before EVERY outbound round and settles partial
  with a recoverable explanation (zero requests, no rerouting); discovery
  discards stale or superseded listings via revision + per-connection
  sequence. Scale probe now: `requests seen after disable []`.
- **`830dac12` — context agreement (D, J writeFormat).** Reproduced: all
  four modes dispatched zero personal/project markers while preview
  contained both; requested `decision_record` stored as markdown. Now:
  shared `applicableInstructionParts` builder used by preview, chat and
  every investigation stage (all retries/follow-ons); preview names its
  workScope; documents honor the frozen writeFormat. Scope probe:
  markers present in every mode, `stored format decision_record`.
- **`7f7672ff` — run controls (E, F, G, H).** Reproduced: 1-token daily cap
  still dispatched; 500 ms budget left the run running at ~1.8 s and
  accepted the late answer; empty stop and refusal-only settled
  completed/complete/""; 3,000-event replay needed seven connections;
  child-cancel payload 400; fresh-screen text leaked into an opened chat;
  attachment chips lost on reload. Now: daily cap enforced at reservation
  (settled + all unresolved holds; two-writers safe); root deadline aborts
  the composed signal, distinguishes timeout from user cancellation,
  preserves the prefix ("Wall-clock time limit reached (500 ms active)…");
  blank terminal responses settle partial with a safe reason (EOF positive
  control keeps partial + text); replay drains all pages on one connection;
  run views go through one camelCase mapper (numeric stateVersion, parsed
  budget/consumption, frozen prompt and lease fields withheld); composer
  draft identity and attachment snapshots persist and rehydrate.

Deferred (explicitly, per review J/K): stage-checkpoint pause/steer
remains unimplemented — the pausing state transitions exist but no safe
stage boundary pauses yet; operators should treat Pause/Steer as
unavailable until then. Browser history rendering (I) and the operator
stdio launch-profile boundary (J) remain open and stdio stays disabled by
default. Live provider qualification (K.3) and the blinded reasoning
protocol (K.4) need separate authorization. `verify:offline` now builds
before typecheck and includes performance, restore and the reasoning
dry-run.

### 2026-12-19 (Multi-turn rejection scope + peer-audited positive control)

Independent review of the addendum commit reproduced a multi-turn false
completion: a rejected-only tool round in a chat that already contained a
successful assistant answer settled `completed` with the prior answer's
text satisfying a conversation-wide check, and the assistant row/status
diverged from the run state. Root cause in `execute-turn.ts` — the
rejection check scanned the whole `convo` history instead of the current
run's own output, and `messageStatus` was computed through a separate
`rejectedOnlyTerminal` flag.

Fix (upstream patch applied and verified): the terminal decision now uses
only this run's accumulated `fullText`; `messageStatus` mirrors the same
`finalStatus`, removing the divergent-state family. Regression coverage is
`it.each([false, true])("rejected-only turn settles partial with earlier
answer = %s")` in `tests/integration/responses-conflict.test.ts`
(reproduced failing-before: run `completed` with empty content; passes
after; negative control — reverting to the conversation-wide check fails
the `earlier answer = true` case again).

The standalone consistent-tool-call positive control was raised to the
same peer-audited standard as the sibling test (it previously accepted
any non-failed outcome): actual MCP invocation audited at the stdio peer
(`[["echo", { message: "marker_positive" }]]` exactly once), exact
arguments, correlated `function_call_output` (call_P, marker content),
completed run with the expected nonempty answer, exactly one terminal
event, exactly two provider requests. Fixture note: the advertised alias
is the namespaced `<serverId>:echo`, so the fixture reads the alias from
the user marker rather than `tools[0]` (cross-server alias-map order makes
`tools[0]` unstable).

Sibling audit for the same defect family (2026-12-19): no remaining
conversation-wide text scans (`convo` is append-only in `execute-turn.ts`);
run/message terminals are written in one fenced transaction
(`finalizeRunFenced`) from the same `finalStatus`; investigation stages
and subagents already treat rejected-only rounds as failures/unverified;
image runs dispatch through a separate executor and regeneration/continue
reuse `executeClaimedRun`, so the correction covers them.

Verification at this commit: supplied diagnostic 2/2, conflict suite 5/5,
153 unit, 213 integration, both reasoning journeys, Responses check 8/8,
tsc/lint clean.

### 2026-12-19 (Addendum: rejected tool-only honesty, visible fallback notice, diagnostics contract)
Scope note: three focused corrections on top of the daily-use closure, driven by `Noesis-3eb5e7a-check.sh` (2/10 initial → all ported cases green) plus the persistent browser journey. All provider traffic loopback-only; synthetic 409 bodies ≠ real user data.

**1. Rejected tool-only responses no longer fake success** (reproduced: 202 accepted, empty assistant row `complete`, run `completed` with zero executions). The Responses adapter now emits a typed `protocol_violation` chunk (`packages/contracts/src/provider.ts`) carrying safe identifiers only; `dispatch-attempt.ts` collects them per round; `execute-turn.ts` persists `partial` with a bounded explanation ("Provider tool call rejected by protocol validation (N call(s) rejected; no usable output)") and exactly one terminal event when no usable text or eligible call survives. Investigation stages record an `activity` event and never treat a rejected call as evidence; subagent rejected-only rounds settle `failed`. Verified: mixed trace (A conflicts twice, B completes) → B executes exactly once at the real stdio MCP peer (audit file), follow-up request carries one `function_call_output` correlated to `call_1` with `marker1`, run settles without a compensating dispatch; rejected-only → `partial` + explanation, zero peer invocations, no empty-complete row; negative control (sibling drain suppressed in a disposable dist mutation) fails the sibling test; guard removal fails the false-success test. Ported into `tests/integration/responses-conflict.test.ts` (4 cases, peer-audited; the earlier test asserted only provider HTTP counts — replaced, not weakened).

**2. Reasoning fallback is visible** (reproduced: 202 carried `resolution.explanation`, UI showed nothing). `useTurnActions` stores a per-accepted-turn `fallbackNotice` from the resolution (requested/effective provenance, not string matching); `ConversationView` renders a dismissible notice; chat navigation/reload clears it; the saved default is untouched. A capable-model send supersedes the notice. Also fixed en route: a background chat load resolving after a page load no longer clobbers a model pick made while it was in flight (`getDeliberateModelId` pre-load snapshot in `useModelPicker`), and the "unverified capability" note no longer masquerades as a fallback `explanation`. Journey (`default-reasoning.spec.ts`, desktop+mobile) now uses two explicitly registered models (no conditional option-count branch), asserts the exact model field and wire effort for the low-only target, the visible notice, its scope, and the return-to-capable High; the 60s default was raised for the six-send journey. Negative control: notice-suppressed resolution fails the journey's visible-notice assertion (exercised via the supplied runner's SECOND MODEL expectation).

**3. Copy details honors the server's decision** (reproduced: 409 `code:conflict, retryable:false` copied as `code:null, retryable:true`). The response parser (`apps/web/src/api.ts`) now reads the envelope `code` (allowlisted `[a-z0-9_]+` — arbitrary server strings stay out of the clipboard) and an optional boolean `retryable`, preserving an explicit false; `toConversationError` lets a known server decision override the status heuristic (409 stale-head/idempotency conflicts are NOT blanket-retryable; unknown statuses omit the disposition). Verified in the journey's synthetic-409 block (`{"code":"conflict","retryable":false,"requestId":"req-fixture42"}`, marker excluded, draft preserved, no auto-resubmission) and by unit tests for explicit-false-on-409, explicit-true-on-422, heuristic fallbacks, unknown disposition, and non-HTTP failures. Negative control: dropping the code parse fails the journey's `code` assertion.

**Promoted restart/clear evidence** (`tests/integration/default-reasoning.test.ts`, now 8 cases): an actual server restart with fresh login where the legacy-only default shows in Settings AND the provider request carries `reasoning_effort:"medium"` (reload ≠ restart), and the cross-route clear (`PUT /effort-preference` null clears what `PUT /settings` wrote, both directions).

**Runner compatibility note:** `Noesis-3eb5e7a-check.sh`'s disposable integration probe slices `responses-conflict.test.ts` by exact source anchors; after the permanent port the anchors no longer align, so its generated file fails to parse — its cases are nonetheless green as committed tests (4/4), and the runner's e2e half (SECOND MODEL + DIAGNOSTICS) passes on both viewports. HI #1504 (requested vs served identity) and #2108 (effort mapping) remain open upstream concerns, deliberately untouched here.

### 2026-12-19 (Daily-use gap closure at `d69deba` → this commit)
Scope note: these entries distinguish observed failures (reproduced against `d69debaf4ae54991be66ab53b47171a4af8a2fe0` with the supplied runners) from verified behavior. All provider traffic stayed on loopback fixtures; no FI/Staging, live providers, real OAuth, or owner installations were contacted. Page reload ≠ server restart; synthetic 422 bodies ≠ real user data.
- **Copy-details disclosure (reproduced: synthetic private marker copied, `retryable:true` fabricated)**:
  - Rewrote `CopyErrorDetails.tsx` to copy ONLY controlled fields: operation tag, HTTP status, error code, request ID, run ID, timestamp, and the KNOWN retry disposition (omitted when unclassified). Display text never flows into the copy payload; a failed clipboard/`execCommand` path no longer reports "Copied".
  - `ApiError` now carries the envelope `code`; `toConversationError()` in `api.ts` builds the typed record (display text separate from safe fields), and every error write in `App.tsx`, `useTurnActions.ts`, `ConversationView.tsx` uses it with a per-operation tag (`send_turn`, `compare`, `branch`, `fork`, `regenerate`, `continue`, `cancel_run`, `load_chat`, `new_chat`, `delete_chat`).
  - Verified: browser runner — copied payload contains no private marker, `retryable:false` honored, request ID preserved. Draft preservation and no auto-resubmission covered by the runner's rejection flow.
- **First-launch setup recovery (reproduced: lost setup file → no usable setup path; SetupScreen pointed at logs)**:
  - `db/owner.ts` `ensureSetupSecretIssued()` now uses `node:crypto` `randomBytes` and throws if already bootstrapped; `main.ts` recovers a missing setup file at startup (invalidates the prior pending hash first, reissues under local control, keeps an intact pending file untouched, never reissues after bootstrap, actionable error with no dangling hash on write failure).
  - `SetupScreen.tsx` label/help now direct users to `<NOESIS_DATA_DIR>/setup-secret`, never logs.
  - Permanent test `tests/integration/startup-safety.test.ts` case: missing file → restart → fresh secret, old value 403s, bootstrap once, file consumed, later restart cannot re-bootstrap (existing normal/unwritable-path cases retained, 4/4 green).
- **Responses tool-call isolation (reproduced: sibling lost its name after a conflict; repeated terminal event re-emitted the rejected call; incomplete-prefix call dropped)**:
  - `ToolCallAccumulator` (`packages/providers/src/responses.ts`) redesigned: rejection is LOCAL to the correlated item id (typed `ToolCallRejection` outcome, no global conflict text); per-response `rejectedItems`/`emittedItems` sets make repeats terminal; a matching incomplete fragment prefix is superseded by the final complete payload; raw argument values never appear in diagnostics (lengths only).
  - Integration `responses-conflict.test.ts` adds the real-stdio-MCP case: the rejected call produces zero tool events/invocations while the stream continues (3/3 green); provider unit suite 30/30; original 8-check Responses diagnostic exit 0.
- **Reasoning preference coherence (reproduced: `PUT /effort-preference` clear left Settings at High; legacy-only Medium shown but not dispatched; inherited High 422'd on a low-only model; composer Auto sent High)**:
  - ONE shared writer `writeUserDefaultEffort()` (`resolve-model-settings.ts`) now backs both `PUT /settings defaultEffort` and `PUT /effort-preference {scope:user}` — canonical preference and legacy mirror stay coherent on set AND clear in one transaction; `lookupEffortPreference()` is the ONE shared reader that folds the legacy column as least-specific fallback, distinguishing missing/cleared/set including Off.
  - `resolveModelEffort()` gained `inherited` provenance: an inherited incompatible level degrades to the model's supported Auto behavior with a visible explanation (preference preserved); an EXPLICIT incompatible level still 422s before dispatch. Wired into submit-turn, Continue, Regenerate, and both Compare sides.
  - Composer: the duplicate "Auto" option was removed (server treats omitted and `auto` identically — inheritance — so it had no independent semantics); "Default" inherits and is labeled with the owner default source; Settings keeps "Reset to Auto" (renamed "Auto (no saved default)"); `ContextPanel.tsx` keeps omitting the inherit value.
  - Integration `default-reasoning.test.ts` now 6 cases incl. restart-legacy dispatch, low-only fallback (explicit 422 + inherited proceeds + preference preserved), and per-side compare effort; e2e `default-reasoning.spec.ts` covers save→wire→override→Default→model-change→Reset on desktop+mobile (2/2 green).
- **Compare API identity (reproduced: opaque refs dispatched as internal `mdl_…` ids)**:
  - `compare.ts` normalizes each side ONCE against its OWN connection: opaque reference must belong to that connection; raw id must exist in that connection's catalog; cross-connection/mismatched input rejected before either side dispatches. Resolved raw id drives capability lookup, scoped effort lookup, durable run identity, and the provider payload.
  - New integration case captures both provider `model` fields: refs → `["shared-model","shared-model"]`, wrong-connection ref rejected with zero dispatches, duplicate names across connections stay scoped (`["high","low"]`), raw ids accepted (UI parity).
- **Navigation test exactness (unchanged in cdf3bbc..d69deba; loops/sleeps corrected)**:
  - `navigation-ownership.spec.ts` replaced its retry loops (drawer select, New chat barrier, Move menu, Delete menu) and fixed sleeps with ONE actionable activation + exact acknowledgement (URL/id, parked-request barrier, DELETE response, menu visibility, marker poll, history-length poll). Exact request matching preserved. 24/24 green after the change — the single-activation pattern passes, confirming the loops were test weakness, not product defects.
- **Gates at close (this commit)**: unit 145/145, integration 209/209 (incl. +4 new), e2e 80/80 desktop+mobile, `git diff --check` clean; fresh-archive verification recorded in the final commit message.

- **Architectural remediation (3a08800 follow-up)**: completed decomposition + deliberate recomposition per the strengthened review. Frontend: `useSession`, `useTheme`, `features/images/useImageWorkspace`, `features/conversations/useChatLifecycle` extracted from App.tsx (695 → 591 lines, composition + wiring only). Backend: image subsystem split into `db/images.ts` (ImageStore SQL owner), `conversations/image-claims.ts` (idempotent claim transactions), thin `routes/images.ts` (859 → 539); investigation split into `runs/evidence-store.ts` (material + evidence persistence), `runs/investigation-plan.ts` (stage planner + branch history), `runs/investigation-report.ts` (renderer), loop file 845 → 478; MCP server/OAuth routes split out of `sources-mcp.ts` into `routes/mcp-servers.ts` (532 → 297 + 252). Acceptance criteria recorded in `docs/requirements.md`; enforced by new `arch-boundaries.test.ts` case (image SQL ownership, investigation decomposition, registrar split, App shell composition, dependency direction). Verified: typecheck clean, image suites 13/13, audit-kit regressions 2/2, arch boundaries 6/6, Noesis audit follow-up probe 16/16.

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

## Regression prevention discipline

Every behavior change must name the state or side effect it touches, find the
other callers sharing that state, test one normal case plus one failure or
overlap case, verify the durable/externally observable outcome, and add a
regression test for any defect found. The durable cases live in the normal
offline commands: unit + integration suites (`pnpm test`, `pnpm test:integration`)
cover server contracts (SSE replay, zombie-run recovery, document CAS,
tool-call rejection family, evidence identity/pagination chains, peer-scoped
receipt grouping, Responses tool-call conflicts, default-reasoning
resolution, startup safety), and `tests/e2e/navigation-ownership.spec.ts` +
`tests/e2e/default-reasoning.spec.ts` + `tests/e2e/app.spec.ts` cover the
browser journeys (held-response races, theme persistence, draft isolation,
settings-to-wire reasoning journeys). `pnpm verify:offline` runs all of them;
test discovery is glob-based, so new files under `tests/unit` and
`tests/integration` are picked up automatically.

Daily-use additions (this round): persistent Default reasoning (Settings →
General → Default reasoning, canonical scoped preference store; the composer
Default inherits it, one-turn overrides clear after acceptance); the setup
secret is delivered only through the owner-only setup file (never logs) and
consumed on bootstrap; error envelopes carry a stable request ID surfaced by
the client's Copy details.

## Reproducible failures

- None currently: all offline gates (unit, integration, e2e, performance,
  restore) pass. Known policy open point (deliberate, not a failing test):
  an authorized read whose scope cannot be established (e.g. a free-text
  first-line-only request) keeps the conservative `partial` outcome with a
  coverage disclosure instead of claiming completion.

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

## Addendum implementation rounds (2026-12-17)

General-purpose WebUI addendum (A-E), implemented and verified on top of the remediation round:

- **A — Provider setup**: preset catalog endpoint (OpenAI, Anthropic, Google, OpenRouter, Ollama, LM Studio, vLLM, llama.cpp, custom); Connect-a-model screen after bootstrap (preset → credential → discovered/manual model); model catalog endpoint with atomic default-model persistence; test-connection populates catalog (listing ≠ inference test); no implicit first-row routing (422 when no model resolvable); worker investigation stages use the run's real model (was literal "investigation"); header model picker with (connectionId, modelId) identity.
- **B — Branching**: branch here / fork into new chat (independent copies with fresh IDs, provenance, survives original deletion); branch-scoped chat detail returns exactly one ordered ancestor path; regenerate (sibling assistant child of the same user turn); continue (extends partial answers via replayed prefix); message actions wired in UI.
- **C — Everyday**: temporary chats (excluded from history/search, TTL purge); user memories (inspectable, scoped, deletable); per-branch composer drafts (debounced save/restore); automatic local titles; connect-screen dismissal persists.
- **D — Capability gating**: settings show per-model capabilities with verification state and unknown pricing flagged; unavailable features (voice, image generation, realtime audio) explicitly declared unavailable, not advertised.
- **E — Verification**: full DoD exercise script ran clean-install → preset connection → 3-turn chat (provider saw exactly the selected model + credential) → branch/fork → temp/memory/draft → graceful restart (messages, branches, fork, session, memory all survive).

New tests: addendum-a (5), addendum-b (5), addendum-c (6). E2E updated for the connect flow: 16/16 pass. Suite totals: 102 unit, 91 integration, 16 e2e, performance 2, restore passed.

## Consolidated HI-port brief rounds (2026-12-18)

Executed the Noesis-Implementation-and-HI-Port brief (§1, §4, §5, §6, §10) on top of round-3 remediation (3ccc409):

- **§4.1 SSE framing** (1af6618): SseParser pending-CR held across pushes; event blocks span from the last blank line; field-level CR stripped. Exhaustive byte-split test (38 splits, CRLF + UTF-8) plus one-byte-per-push; repro at split 13 fixed.
- **§4.2 Tool-call correlation** (43ee5fc): Responses item_id→call_id accumulator (complete-at-done, exactly-once, incomplete never dispatches); Chat Completions choice+tool-index slot keying (index 0 is a key); synthetic trace + interleave tests.
- **§4.2 dispatch authorization** (2a7b611): dispatchTools via public approvedTools(); per-request alias map (manufactured names get correlated errors, no I/O); receipts clear outcome_unknown; migration 5 messages.parts_json persists correlated tool_call/tool_result pairs.
- **§1 send lifecycle** (dba2eb8): discriminated submit result — composer clears only on acceptance; ordered multi-file attachment intake with bounded concurrency, paste/drop, per-item retry; e2e asserts removed marker absent from provider body with retained positive control.
- **§5.1 attempt authority**: both attempt paths reserve→dispatch→receipt; recovery only relabels expired-lease attempts (unchanged, verified).
- **§2 scoped sources + FilePicker** (5fc1d98, c171e2c): listScopedSources (chat-owned/library/project); GET /sources?chatId=; shared FilePicker (search, sort-preserving-selection, bounded escaped preview, Escape); turn acceptance rejects out-of-scope source IDs 404 before mutation or I/O.
- **§3 authoritative context assembly** (10f0a83): assembleRequest in packages/runtime shared by dispatch and GET /chats/:id/context; preview read-only, zero inference calls, dispatch matches reported ancestry.
- **§4 response controls** (5604283, ac5b579): message DTO serialization (settings/usage reach the client); finishReason persisted; collapsed response details (model/reasoning/finish/outcome/tokens); Continue highlights on length stop; temperature/topP/maxOutputTokens frozen per turn and transmitted (omitted stays off the wire).
- **§6 context controls** (be67151): migration 6 context_excluded + PATCH endpoint; pins and exclusions flow through the authoritative assembly (reversible, reported); sourceVersionIds frozen at acceptance — refresh never substitutes content mid-conversation, vanished version fails visibly.

Gates at be67151: typecheck 0, lint 0, build ok, unit 111, integration 118, e2e 20/20, restore PASS (5 fixtures), performance p95 ≈ 28 ms, Noesis-227e2694-check 15/15 exit 0. Commits 1af6618…be67151.

Remaining (live/credential-blocked or tracked): OAuth/PKCE MCP flows (fixture exists, no live claim), image/voice modalities (declared unavailable in UI), live provider inference (opt-in only), Anthropic Messages adapter (not started — marked unavailable rather than routed through Chat).

## §2A extraction + §7 subagents (2026-12-18, continuing)

- **§2A boundary check** (arch commit + lint fix commit): tests/unit/arch-boundaries.test.ts — contracts never import implementations, packages never import apps/*, web never imports server/db internals, workspace graph acyclic. Verified with an injected violation (fails) then reverted.
- **§2A dependency decoupling**: sources gains a lightweight `./util` subpath export; runtime's estimateTokens/newId/nowIso imports no longer pull the full sources package (MCP SDK, fflate).
- **§2A.2 turn acceptance**: apps/server/src/conversations/submit-turn.ts owns reference checks, scope eligibility, model resolution, reasoning resolution, version freeze and the repository transaction. Route keeps HTTP concerns. Behavior preserved (replay, idempotency conflict, stale-head 409, 422-before-mutation, resolution in response).
- **§2A.3 route groups**: routes/runs.ts (run state, SSE replay, actions) and routes/http.ts (shared error envelopes/validate); routes.ts 1,121→962 lines.
- **§2A.7 tool resolution**: resolveTurnTools() is the single authorized enumeration producing wire definitions and the per-request alias map (replaces dispatchTools/buildToolAliasMap duplication).
- **§2A frontend**: components/MessageView.tsx (rendering, outcome details, actions) and hooks/useRunStream.ts (placeholder, deltas, seq/state-version reconciliation, terminal close, cleanup) extracted from App.tsx; composition unchanged.
- **§7 subagents**: TurnRequest.subagents {enabled, maxChildren≤2} default Off, frozen with the turn; composer toggle; worker exposes one internal noesis_spawn_investigation tool only when enabled. Child = one isolated model call (task text only) through the parent's adapter/signal/budget. Migration 7: runs.parent_run_id/root_run_id/objective. Child events resync the parent seq; child rows excluded from chat history. Tests: off, on-but-unused, child-context isolation (no parent leak), shared budget (3 model calls charged), cap refusal with explanatory tool result, history isolation.
- **Verification**: Noesis-443a0f4-check.mjs absent — recorded as not run; nine-check equivalents live in remediation/round3 suites (26 pass) and Noesis-227e2694-check.mjs exits 0.
- **Live/external**: local gateway probes for qwen4-35b-a3b returned model_not_routed (gateway-side); no local-gateway use in tests or claims per owner instruction.

## Refactoring, §1 A–J remediation, subagents & Anthropic Messages (2026-12-18)

- **§2.3 Architectural boundaries**: hardened `tests/unit/arch-boundaries.test.ts` to parse side-effect imports, type imports, re-exports, dynamic `import()`, and `require()` while ignoring comments, mapping `.js`→`.ts/.tsx`, strictly enforcing `package.json` `exports` (no fallback to `.`), blocking cross-app imports (including aliases), runtime heavy-sources imports, and contract→implementation imports.
- **§2.2 / §3 Worker decomposition & unified accounting**:
  - `apps/server/src/worker.ts` reduced from 1,183 → 203 lines (bounded concurrency, periodic `renewLease` with fencing check, tracked task drain on shutdown, root + child expired-lease recovery).
  - `apps/server/src/runs/dispatch-attempt.ts`: single atomic reservation/dispatch/receipt/usage path + independent `reserveToolRead` (eliminates local `executed` double-count and guarantees `reserveMargin: 1` for parent synthesis).
  - `apps/server/src/runs/execute-turn.ts`, `runs/subagents.ts`, `runs/investigation.ts`, `runs/tools.ts`, `context/assemble-turn.ts`, `routes/connections.ts`, `routes/sources-mcp.ts`.
  - Removed `ServerContext.worker` and unwritten `pendingPreviewScope`.
  - **Migration 8**: `attempts.{root_run_id,finish_reason,error,cost_status}`, partial unique index `idx_events_one_terminal`, `runs.{result_excerpt,subagent_call_id}`, `attachments.{owner_user_id,project_id,source_version_id}`, `settings.subagents_json`, `projects.{icon,color,default_model_ref_id,archived}`, `prompt_presets`, `mcpservers.{oauth_json,oauth_secret_ref}`.
- **§1 A–J reproduced & fixed**:
  - **A**: Fixed stale `subagents`/`subagentsAvailable` in `Composer.tsx` and `pickedSourceIds` in `App.tsx`; verified in Playwright E2E (desktop + mobile).
  - **B**: Snapshot-keyed `idempotencyKey` in `Composer.tsx` reused across uncertain network retries; verified in Playwright E2E.
  - **C**: `reserveToolRead` separated from `noesis_spawn_investigation` so `maxToolReads=0` never blocks tool-free children and `maxToolReads=2` executes exactly 2.
  - **D**: Subagent cap matrix (1, 2, 3, 4 with 2 parallel children) verified with durable child attempt rows, usage, and synthesis reservation.
  - **E**: Added typed `subagent.*` events to `@noesis/contracts` (`RUN_EVENT_TYPES`), derived `apps/web/src/api.ts` `RUN_EVENT_NAMES` directly from contract, added collapsed Activity panel with per-child Cancel in `App.tsx` + Subagents tab in `SettingsPanel.tsx`.
  - **F**: Explicit `(sourceId, versionId)` pairs (`sourceRefs`) and frozen `attachmentRefs` at acceptance; `investigation.ts` uses frozen snapshots instead of `latestSnapshot`.
  - **G**: Replaced `GET /api/v1/chats/:id/context` with `assembleTurnContext` and added read-only `POST /api/v1/chats/:id/context/preview` supporting non-default branches and unsent drafts.
  - **H**: Fencing-checked `renewLease` and `finalizeRunFenced` + atomic `appendEventAuto` & `cancelRunAtomic`.
  - **I**: Attachment owner/chat/project scope enforced at acceptance & dispatch; `resolveTurnTools` reserves `noesis_*` namespace and disambiguates duplicate aliases deterministically.
  - **J**: Verified Fastify `preHandler` protects `/api/v1/runs/*` (401 unauthenticated); added CSRF `Origin` validation (403 on cross-origin state-changing requests); fixed `.github/workflows/ci.yml` (single E2E pass, package scripts, loopback-only container smoke with mounted read-only master key and `trap` cleanup).
- **§4 MCP OAuth/PKCE**: Added `POST /api/v1/mcp/servers/:id/oauth/start`, `POST .../oauth/callback`, `DELETE .../oauth` with PKCE S256 verifier binding, state/redirect validation, and vault-only token storage; verified against local mock issuer (live OAuth withheld).
- **§6 Frontend split**: Extracted `useModelPicker` (opaque `models.id`), `useChatFiles`, `useBranchAttachments`; `Composer.tsx` passes single immutable `ComposerSubmitPayload`.
- **§7 Provider work**: Added native `AnthropicMessagesAdapter` (`packages/providers/src/anthropic-messages.ts`), exhaustive factory switch, fixed Chat Completions trailing usage-only frames, wired Anthropic preset & SettingsPanel option. Live provider inference and voice/image/realtime modalities remain withheld/unavailable (declared honestly in UI).

## WebUI completion & §2 catalog/settings/replay corrections (2026-12-18)

- **§2.1 Model catalog ID preservation**: `Repository.setConnectionModels` now upserts by `(connection_id, model_id)` in one atomic transaction, preserving existing opaque `models.id`, writing `reasoning_json` and capabilities atomically, preserving valid defaults when omitted, and rejecting duplicate IDs or out-of-catalog capabilities without corrupting prior state.
- **§2.2 Catalog-backed parent & child resolution**: Added `apps/server/src/conversations/resolve-model-settings.ts`; `submit-turn.ts` and `execute-turn.ts` resolve parent and child effort independently against actual catalog `reasoning_json` & protocol, enforce durable owner `maxChildren` ceiling and `crossProviderConsent`, and refuse explicitly when a configured child model is missing, disabled, unauthorized, or incompatible (never silently falling back to the parent). Removed hardcoded `maxChildren: 2` in `App.tsx`.
- **§2.3 Canonical idempotency replay**: `submitTurn` persists `resolution` in the idempotency record and `submit-turn.ts` checks replay before stale-head checks, returning identical IDs and resolution on accepted-but-unacknowledged retries (verified in both integration and Playwright `route.fetch()` + abort E2E).
- **§3 WebUI & routes**:
  - Extracted `apps/server/src/routes/documents.ts` (fixes empty revision 1 and JSON export missing sections/editRecords; adds scoped listing and atomic `POST /documents/:id/restore`) and `apps/server/src/routes/projects.ts` (full Projects CRUD with icon/color/defaultModelRefId/archived, Memories edit/delete, Pins list/delete). Added private conversation export/import (`GET /chats/:id/export`, `POST /chats/import`).
  - Added `ContextPanel.tsx` (live `POST /context/preview`, branch pins, reversible message exclusions) and `DocumentPanel.tsx` (reopen, edit, compare-and-set revision save, restore, Markdown/JSON Blob downloads).
  - Upgraded `Sidebar.tsx` (debounced search, Projects CRUD, temporary chat, rename/pin/archive/export/delete), `MessageView.tsx` (Save as document, Edit & resend, browser Read aloud), `SettingsPanel.tsx` (Memory & Presets tab, connection removal), and `App.tsx` (immediate empty-state typing with lazy chat creation, URL `?chat=&branch=&project=` + `popstate`, branch switcher, theme toggle).
- **Verification**: 119 unit, 139 integration, 26 E2E (13 desktop + 13 mobile, including lost-ack retry, native Anthropic Messages browser flow, lazy chat, Context panel, Documents edit/restore/export, Projects UI), performance (2/2), restore (PASS), `Noesis-227e2694-check.mjs` (15/15).

## 32554ce Review Corrections, Stream/Budget/Regenerate/UI Polish (2026-12-18)

- **Budget enforcement (Commit `f61dbd2`, Migration 9)**: Added `maxInputTokens`/`maxOutputTokens` to `TurnRequest.budget` and `attempts.{reserved_output_tokens,reserved_input_tokens}`. `reserveModelAttempt` atomically enforces `remaining = rootLimit - settledUsage - inFlightReservations - protectedSynthesis` and clamps provider `max_tokens` before dispatch; `AnthropicMessagesAdapter` never raises `max_tokens` above the clamped limit. Verified in `tests/integration/budget-clamping.test.ts` (2/2) and `Noesis-32554ce-check.mjs` (`max_tokens === 9`).
- **Provider stream & tool identity (Commit `4fd1d32`)**: Removed instance-level `pendingTail`/`toolSlots`/`lastToolCallId` in `ChatCompletionsAdapter` and `pendingTail` in `ResponsesAdapter`. All chunks in a single SSE frame (including two simultaneous tool calls) are yielded; `finish_reason` (`length`/`tool_calls`/`content_filter`) is preserved across `[DONE]` with a single terminal `finish` chunk; combined and trailing usage frames parse `reasoning_tokens`; `ResponsesAdapter` emits usage once and maps `response.incomplete` (`max_output_tokens`) to `finish: "length"` preserving partial text. Verified in `tests/unit/providers.test.ts` (22/22) and `Noesis-32554ce-stream.mjs` (9/9).
  - **HI candidate note**: Chat Completions SSE streams delivering two `delta.tool_calls` entries in a single frame previously dropped the second tool call when a single-slot queue was drained once per event; yielding all chunks per frame with per-stream `toolSlots` resolves this cleanly.
- **Regenerate, Continue, Compare & Root Edit (Commit `771eccd`)**: Fixed `POST /chats/:id/regenerate` to preserve the original turn's non-default connection/model and frozen inputs (no connection-0 fallback), fork at `userMessage.id`, attach the assistant placeholder to `userMessage.id`, set `runs.assistant_message_id` and branch head atomically, and replay idempotently. Updated `/continue` and `/compare` to use catalog-backed `resolveModelEffort` and atomic transactions. Added `TurnRequest.editMessageId` for atomic root and non-root edit-and-resend without 409 conflicts (`MessageView.tsx` keeps editor open on failure). Verified in `tests/integration/regenerate-and-edit.test.ts` (2/2) and `Noesis-32554ce-regenerate.mjs` (6/6).
- **Live Context Preview & Project Membership (Commit `b0e380a`)**: Wired `Composer`'s live draft (`text`, ready `attachmentIds`, `effort`, `detail`, `workScope`) into `ContextPanel` so opening Context previews the real unsent turn without a separate disconnected input. Added `normalizeChat()` in `apps/web/src/api.ts` so snake_case `project_id` maps consistently to `projectId` across reloads. Verified in `Noesis-32554ce-check.mjs` (8/8).
- **Presets, Command Palette, PNG/JPEG Image Input, Archive & Import (Commit `5d7f6b7`)**: Added Composer `Presets` insert popover (no auto-send), `Ctrl/Cmd+K` command palette with live search and actions, magic-byte-validated PNG/JPEG binary image upload (`sources-mcp.ts` → `assemble-turn.ts` `image` `ContentPart` → provider wire), Sidebar Archived view/restore and JSON Import chooser, and atomic graph validation (cycles, duplicate IDs, dangling refs) on `POST /chats/import`. Verified in `tests/integration/image-and-import.test.ts` (2/2).
- **Verification gates (final)**:
  - `pnpm install --offline --frozen-lockfile`: PASS
  - `pnpm typecheck`: PASS
  - `pnpm lint`: PASS (0 errors; 1 warning only on untracked supplied probe `Noesis-32554ce-regenerate.mjs`)
  - `pnpm build`: PASS
  - `pnpm test`: 123/123 unit tests PASS
  - `pnpm test:integration`: 20/20 files, 145/145 integration tests PASS
  - `pnpm test:e2e`: 26/26 Playwright tests PASS (desktop + mobile)
  - `pnpm test:performance`: 2/2 PASS (10k msgs: transcript p95=23.57ms, FTS p95=0.11ms)
  - `pnpm test:restore`: PASS
  - Diagnostic probes: `Noesis-32554ce-stream.mjs` (9/9 PASS), `Noesis-32554ce-regenerate.mjs` (6/6 PASS), `Noesis-32554ce-check.mjs` (8/8 PASS), `Noesis-227e2694-check.mjs` (ALL PASS).
- **Withheld / Deferred**: Live provider inference (`pnpm test:live`), FreeInference/FreeInferenceStaging live gateways, real OAuth/PKCE, audio/voice input, image generation, and PDF rasterization remain intentionally withheld/unavailable without live credentials or extra runtime dependencies.

## 04f6e46 Remediation + Complete Image Workflow Stages 1–3 (2026-12-18)

- **04f6e46 remediation (`95964ab`, `460e069`, `58ae90e`, `026ff6d`, `2090b69`, `2efc05a`)**:
  - **Continue, Inherited Edit & Regenerate**: Enforced tip-only resumable Continue (`409` on stale head, `422` on completed answers, atomic CAS inside tx, history-only assembly without synthetic empty user draft), `ancestorPath` membership for inherited edits on regenerated branches, and explicit cap/model preservation on Regenerate.
  - **Shared Budget Holds**: Preserved unresolved token reservations on `uncertain` and usage-less `received` attempts (`dispatch-attempt.ts`) so explicit hard caps are never reissued when a provider omits usage frames.
  - **Import DAG & Stream Termination**: Extracted topological DAG validator (`apps/server/src/conversations/import-chat.ts`) validating branch + message graphs independently (handling child-before-parent arrays and rejecting branch cycles/missing parents atomically with 422); buffered pre-ID tool argument fragments per slot and ended iterator immediately on `[DONE]` before transport EOF (`packages/providers/src/chat-completions.ts`).
  - **WebUI & Deterministic Cancel**: Fixed Composer preset range replacement (`abXYZcd` → `abINSERTcd`), extracted `CommandPalette.tsx` with ArrowDown/ArrowUp/Enter/Escape keyboard nav, and stabilized `remediation.test.ts` F2 cancel test with a deterministic HTTP latch barrier + separate 409 stale-version check (3/3 consecutive passes).
- **Image Workflow Stages 1–3 (`9af31af`, `ef79719`, `e707861`, `0d9f4b3`)**:
  - **Stage 1 (Authoritative Decode & Backup Retention)**: Added `sharp` strictly to `@noesis/server` (`apps/server/src/storage/images.ts`) with 10 MiB / 8,192px / 32M-pixel / concurrency-4 bounds, EXIF upright normalization, metadata-stripped derivatives, `GET /api/v1/attachments/:id/content`, vision capability guard (`vision=0` → 422), Migration 10 (`image_assets`, `image_revisions`, `image_selections`, `models.image_capabilities_json`, `settings.default_image_model_ref_id`), and fixed `backup-service.ts` `retainedBlobHashes()` to retain standalone image attachments, revisions, and masks while excluding temporary-only blobs.
  - **Stage 2 (Contextual Image Workspace & Region Analysis)**: Added pure view-transform geometry (`apps/web/src/components/images/geometry.ts`), lazily code-split `ImageWorkspace.tsx` (`15.90 kB` / `4.88 kB` gzipped — never loaded on ordinary text chat), pan/zoom/point/rect/brush/lasso tools, side-by-side compare (zero model calls), persisted selections, and server-side `cropRegionPng` isolating selected quadrant pixels without leaking outside regions.
  - **Stage 3 (OpenAI Images Generation & RGBA Regional Editing)**: Added `OpenAiImagesAdapter` (`packages/providers/src/images.ts`) for `POST /images/generations` (JSON) and `POST /images/edits` (multipart) rejecting URL-only responses; added thin authenticated `apps/server/src/routes/images.ts` reusing durable runs/attempts/budgets, `toOpenAiAlphaMaskPng`, local 4-channel RGBA `compositeAndVerifyMaskedEdit` (catching alpha-only leaks outside the mask), explicit candidate Accept (with two-tab CAS 409) / Reject / non-destructive Restore, and Composer thumbnail/paste/Create-image controls.
- **Final Verification Gates**:
  - `pnpm install --offline --frozen-lockfile`: PASS
  - `pnpm typecheck`: PASS
  - `pnpm lint`: PASS (0 errors, 0 warnings on tracked code)
  - `pnpm build`: PASS (`ImageWorkspace` code-split into lazy chunk)
  - `pnpm test`: **131/131** unit tests PASS (10 files)
  - `pnpm test:integration`: **152/152** integration tests PASS (22 files)
  - `pnpm test:e2e`: **26/26** Playwright browser tests PASS (13 desktop + 13 mobile)
  - `pnpm test:performance`: **2/2** PASS
  - `pnpm test:restore`: PASS
  - All 7 diagnostic probes: `04f6e46-{stream,state,browser}` (3/3, 13/13, 6/6 PASS), `32554ce-{stream,regenerate,check}` (9/9, 6/6, 8/8 PASS), `227e2694-check` (ALL PASS).
- **Live / Deferred**: Live image/vision provider calls, `pnpm test:live`, FreeInference/staging gateways, real OAuth/PKCE, voice/audio, and PDF rasterization remain withheld/excluded.

## e304bff Remediation — Image Privacy, Mask Geometry, Durable Execution & E2E (2026-12-18)

- **Privacy, Scope, EXIF Stripping & Preview Alignment (`080a0a7`)**:
  - `apps/server/src/storage/images.ts` & `routes/sources-mcp.ts`: detected EXIF/XMP/IPTC/tEXt metadata chunks (`hasMetadata`) so metadata-bearing images always emit a stripped `normalized_blob_ref` while clean upright PNGs preserve byte-identity.
  - `apps/server/src/conversations/submit-turn.ts` & `context/assemble-turn.ts`: enforced chat/project scope on `imageSelections` (404 before mutation on cross-project access), required `mask_blob_ref` for `lasso`/`brush` selections (422), transmitted `normalizedBlobRef ?? blobRef` (EXIF-stripped), suppressed only the parent image attachment for crop-only selections while preserving companion attachments (`notes.txt`), and wired `imageSelections` into `POST /chats/:id/context/preview`.
- **Single-Owner Durable Image Execution & Strict Review (`568e4d1`)**:
  - Added `apps/server/src/runs/execute-image.ts` invoked exclusively by `RunWorker` (`worker.ts`) under lease/fencing with `reserveModelAttempt` → `markAttemptDispatched` → `settleAttemptReceipt` → `finalizeRunFenced` and `waitForImageRun` so overlapping same-key requests share one run and one provider call.
  - Slimmed `apps/server/src/routes/images.ts`: removed direct provider I/O from HTTP handlers; atomic SQLite idempotency pre-claim + durable run creation for standalone and chat-linked image ops; required rasterized mask PNG for `lasso`/`brush` with authoritative bbox derived from selected pixels; `POST /restore` rejects `rejected` or unaccepted `candidate` revisions with `409`.
- **Settings Capabilities, Model Picker, Lasso Rasterization, Scoped Selections & Reopen UI (`58f8af0`)**:
  - `apps/web/src/hooks/useModelPicker.ts` preserved `vision` and `image_capabilities_json` on `ModelCatalogRow`.
  - `apps/web/src/components/SettingsPanel.tsx` replaced the unavailable notice with per-model `Vision`, `Image generation`, `Edit`, and `Masked edit` controls persisting via `saveConnectionModels(..., { mode: "merge" })`.
  - `apps/web/src/components/images/ImageWorkspace.tsx` rasterizes freehand `lasso` polygons and `brush` strokes to full-resolution masks (`maskBase64`), passes `parentAttachmentId` on `Ask about selection`, and hides `Restore` for non-accepted revisions.
  - `apps/web/src/App.tsx` & `ContextPanel.tsx` scope selections by `draftScopeKey` (clearing on New chat / branch / project switches), share `computeEffectiveAttachmentIds` between Context preview and turn submit, and add a topbar `My images` reopen list persisting across reload.
- **Desktop + Mobile Image Workflow E2E & Polish (`62aa0a1`)**:
  - Added full browser E2E in `tests/e2e/app.spec.ts` covering lazy chunk non-load, Settings capability toggles, Create image, diagonal Lasso triangle mask + pixel preservation outside triangle, `Ask about selection`, `+ New chat` scope isolation, and `My images` reopen after reload (both desktop and mobile).
- **Final Verification Gates**:
  - `pnpm install --offline --frozen-lockfile`, `pnpm typecheck`, `pnpm lint` (0 errors, 0 warnings on tracked files), `pnpm build`: PASS
  - `pnpm test`: **131/131** PASS | `pnpm test:integration`: **152/152** PASS | `pnpm test:e2e`: **28/28** PASS (14 desktop + 14 mobile) | `pnpm test:performance`: **2/2** PASS | `pnpm test:restore`: PASS
  - All 11 diagnostic probes PASS (exit 0): `e304bff-{scope,region,execution,workflow}` (3/3, 10/10, 8/8, 7/7), `04f6e46-{stream,state,browser}` (3/3, 13/13, 6/6), `32554ce-{stream,regenerate,check}` (9/9, 6/6, 8/8), `227e2694-check` (15/15).
- **Withheld / Excluded**: `pnpm test:live`, FreeInference/FreeInferenceStaging gateways, real provider credentials, live OAuth/PKCE, voice/audio, and PDF rasterization.

## f274464 End-to-End Verification & Repair (2026-12-18)

- **Correction to prior `62aa0a1` claim**: `tests/e2e/app.spec.ts` at `62aa0a1` verified Settings toggles, Create image, Lasso mask persistence, edit pixel sampling via API, and `My images` visibility, but did not send an Ask-about-selection vision turn from an empty chat, exercise UI Accept/Reject/Restore/Download, or verify lost-reply image retry or 7-model Settings serialization. Those gaps are now covered by tracked integration and browser tests below.
- **Root-cause fixes (`e3ec9f3`, `2872071`, `8652027`, `387f0c0`)**:
  - **§1 Fenced transactional publication (`e3ec9f3`)**: Extended `Repository.finalizeRunFenced` with `nowMs` lease-expiry verification, conditional `UPDATE runs ... WHERE lease_owner = ? AND fencing_generation = ?` row-count check, and an atomic `onAuthorized` hook with `FencedRollbackError` rollback. `executeImageRun` now settles confirmed provider usage before fenced publication, performs attachment/asset/revision/idempotency writes + terminal transition inside one SQLite transaction, and never emits stale success. `waitForImageRun` follows durable SQLite state across cancel/recovery/restart/transfer, and `RunWorker.recoverExpired` finalizes expired image runs cleanly.
  - **§3, §4, §6 Revision history, branch scope & temporary privacy (`2872071`)**: Required `expectedHeadRevisionId` on `/accept` and `/restore` and enforced stale-head `409` inside `claimTx` on `/edit` (after idempotency replay); restricted `/accept` and `/reject` to `candidate` revisions only so accepted history stays immutable and restorable; validated chat/branch ownership in `resolveOwnedChatAndBranch`; excluded temporary and orphaned-chat assets from global `GET /api/v1/images` and blocked expired temporary fetches; enabled `PRAGMA foreign_keys = ON` BEFORE deleting temporary chats in `backup-service.ts` so temporary image assets/revisions/selections cascade out of backups.
  - **§5 Preview/send parity (`8652027`)**: Extracted read-only `resolveTurnImageSelections` in `conversations/submit-turn.ts` and shared it with `POST /chats/:id/context/preview` so scope, revision, mask, parent-suppression, and vision checks agree identically.
  - **§2, §4, §7 Image retry, chat adoption & serialized Settings (`387f0c0`)**: Bound immutable `idempotencyKey` per logical Generate/Edit action in `ImageWorkspace.tsx` with explicit `Retry` button and synchronous double-click guard; adopted server-created `(chatId, branchId)` from `onImageCreated` / `onAskAboutSelections` in `App.tsx`; removed the 6-model slice in `SettingsPanel.tsx` and added per-row serialized/coalesced capability save queues with retry on failure.
- **Permanent tests & repeatable offline command (`b3b30f8`)**:
  - Added `tests/integration/image-f274464-hardening.test.ts` (5 integration tests covering §§1–6, including backup/restore temporary-media cascade and expiry purge).
  - Added `tests/e2e/image-journeys.spec.ts` (6 Playwright executions: desktop + mobile covering full Create → Download → Lasso → Edit/Reject/Accept/Restore → Ask vision → My images reopen, lost-reply Generate + Edit retry, and 7-model delayed Settings saves).
  - Added `pnpm verify:offline` in `package.json`.
- **Clean-archive verification at `b3b30f8`**:
  - `pnpm install --offline --frozen-lockfile`: exit 0
  - `pnpm verify:offline`: exit 0 (`typecheck` 0, `lint` 0 errors/0 warnings on 133 files, `build` ok, `test` 131/131, `test:integration` 157/157, `test:e2e` 34/34 [17 desktop + 17 mobile], `test:performance` 2/2 [transcript p95 19.17ms, FTS p95 0.36ms], `test:restore` PASS)
  - External `Noesis-f274464` kit (`run.sh`): 6/6 scripts exit 0 (`journey`, `retry`, `state`, `fence`, `settings`, `preview` — 24/24 PASS)
  - Owner `Noesis-32554ce` probes: 3/3 exit 0 (`stream`, `regenerate`, `check` — 23/23 PASS)
- **Exclusions**: `pnpm test:live`, FreeInference/FreeInferenceStaging gateways, live providers/credentials, real OAuth/PKCE, voice/audio, and PDF rasterization remain excluded/withheld.

## WebUI Completions & UI Polish Pass (`18d0184..a2c1afb`, 2026-12-18)

- **Native MCP startup hydration & tool approval UI (`18d0184`, `d0c3a70`)**:
  - Hydrated persisted `mcpservers` rows (including vault-decrypted bearer tokens, `approved_tools_json`, `disabled`, and cached `discovery_json`) on server startup in `apps/server/src/main.ts`.
  - Added `PATCH /api/v1/mcp/servers/:id` (`apps/server/src/routes/sources-mcp.ts`) restricting approved tools to discovered names and syncing live `McpClientManager` config + discovery approval flags (`packages/sources/src/mcp.ts`).
  - Added Discover/Refresh, Enable/Disable, per-tool approval/revocation checkboxes, and optional Advanced stdio args / write-only HTTP bearer token inputs in `SettingsPanel.tsx`.
  - Verified in `tests/integration/mcp-approval-restart.test.ts` (register → reject undiscovered → discover → approve → execute → server restart → re-execute → revoke → deny).
- **Archived projects, chat move, Sign out, Compare UI & Document conflicts (`2e03d21`, `d0c3a70`)**:
  - Added `Archived projects` list with Restore, per-chat `Move to project` selector, and visible `Sign out` action (closing active SSE stream and clearing session state) in `Sidebar.tsx` + `App.tsx`, plus URL `?project=` cleanup when archiving/deleting the active project.
  - Added compact two-connection **Compare** action (`⇄`) on user turns in `MessageView.tsx` wired to `POST /api/v1/compare`.
  - Updated `DocumentPanel.tsx` to read actual conflicting revision from `ApiError.details.actual` on 409 and added a working **Save as copy** action preserving unsaved edits.
  - Verified in `tests/e2e/webui-completions.spec.ts` (4 executions: desktop + mobile).
- **WebUI visual & mobile layout polish (`7d0e801`, `a2c1afb`)**:
  - Adopted the Graphite + Mint dark/light palette (`apps/web/src/styles.css`), slanted-N mark (`NoesisMark.tsx`), right-aligned user bubbles, unboxed assistant prose, `Run details` toggle, smart auto-scroll with `Jump to latest`, and mobile drawer auto-close on Settings open.
  - Removed hardcoded dark highlight.js stylesheet from `Markdown.tsx` and replaced it with theme-scoped CSS variables + dedicated `<figure class="code-block">` header (language label, `Copy code` preserving newlines, horizontal overflow).
  - Compacted the `360×740` phone header (`<=56px`) and composer (`<=120px`, leaving `>=560px` for transcript) with full in-bounds hit-testing for primary controls.
  - Verified in `tests/e2e/webui-polish.spec.ts` (2 executions: desktop + mobile, asserting phone geometry budgets, center hit-tests, WCAG `>=4.5:1` code contrast in both dark and light themes, exact `Copy code`, and post-reload `Run details`).
- **Clean-archive verification at `a2c1afb`**:
  - `pnpm install --offline --frozen-lockfile`: exit 0
  - Cold `pnpm build` (before typecheck): exit 0
  - `pnpm verify:offline`: exit 0 (`typecheck` 0, `lint` 0 warnings/0 errors on 139 files, `build` ok, `test` 131/131, `test:integration` 162/162, `test:e2e` 46/46 [23 desktop + 23 mobile], `test:performance` 2/2, `test:restore` PASS)
  - `Noesis-b3b30f8` kit (`run-review.sh`): 8/8 scripts exit 0 (`branch`, `context`, `conversations`, `drafts`, `firstsend`, `projectimage`, `scopes`, `reload`)
  - `Noesis-f274464` image regression kit (`image-regression/run.sh`): 6/6 scripts exit 0 (`journey`, `retry`, `state`, `fence`, `settings`, `preview`)
  - Owner `Noesis-32554ce` probes: 3/3 exit 0 (`stream`, `regenerate`, `check`)
- **Exclusions**: Real physical phone keyboard testing (emulated Chromium viewports only), `pnpm test:live`, FreeInference/FreeInferenceStaging gateways, live provider credentials, real OAuth/PKCE, voice/audio, and PDF rasterization remain excluded/withheld.

### 2026-12-18 (Release Review `8560b87` Remediation)
- **Compare freezing, `liveTools: false`, and browser Compare URL/evidence**:
  - Extracted `apps/server/src/conversations/compare.ts` and `apps/server/src/routes/compare.ts` from `routes.ts`. Compare now writes canonical `sourceRefs`, `sourceVersionIds`, `sourceScopeIds`, and `liveTools` into `frozen_input_json`, and `resolveFrozenSourceRefs` normalizes legacy `frozenSourceRefs` at the read boundary.
  - Added `includeExternalTools` to `resolveTurnTools` (`apps/server/src/runs/tools.ts`) and enforced `frozen.liveTools !== false` in `apps/server/src/runs/execute-turn.ts` so `liveTools: false` omits external MCP definitions and refuses unsolicited tool execution.
  - Added optional `sourceMessageId` to `CompareRequest` (`packages/contracts/src/api.ts`), inherited originating user turn frozen evidence/attachments/selections in `submitCompareTurn`, and updated `App.tsx` `onCompare` to pass `sourceMessageId` and navigate with URL sync (`loadChat(activeChatId, firstBranch, true)`).
- **Navigation generation guard & versioned branch drafts**:
  - Extracted `apps/web/src/hooks/useConversationNavigation.ts` (memoized monotonic `viewGen`) and guarded `loadChat`, `handleSubmit`, `onSelectProject`, `popstate`, and `onLogout` in `App.tsx` so delayed `GET` or `202` responses from an earlier chat cannot overwrite a newer active view.
  - Extracted `apps/web/src/hooks/useBranchDraft.ts` with `(projectId, chatId, branchId)` scope isolation, flush-on-branch-leave before the 500ms debounce, versioned `updateDraft` (used by typing, seeds, and preset insertion), and version-checked `clearAfterSubmit` so typing during an in-flight 202 never loses or cancels the newer draft's save timer.
- **Branch model continuity & Settings isolation**:
  - `GET /api/v1/chats/:id` now resolves and returns `branchModelRefId` from the active branch ancestry; `useModelPicker.ts` applies precedence `deliberate -> branchModel -> projectDefault -> saved/catalog default`.
  - Split `SettingsPanel.tsx` into focused per-resource loaders (`loadConnectionsAndModels`, `loadMcp`, `loadMemories`, `loadPresets`, `loadSubagents`, `loadUsage`) so saving a preset or capability never resets unsaved Subagents form state.
  - Loaded owner `settings.subagents_json.enabledByDefault` on bootstrap and after Settings saves, wired `subagentsDefaultEnabled` into `Composer.tsx` with inherited-vs-override state.
- **Document conflict guard & mobile surface**:
  - Guarded `Reload latest` and `selectRevision` in `DocumentPanel.tsx` with explicit discard confirmation (`window.confirm`) when `dirty` is true.
  - Rendered active Composer popovers (`.reasoning-popover`, `.scope-popover`, `.presets-popover`) as direct children of `.composer` outside horizontally scrolling `.composer-controls` so they are never clipped at `360px`.
  - Unified `.code-line-numbers` and `.code-block pre` typography/padding via `--code-fs`, `--code-lh`, `--code-pad-y` custom properties on `.code-block-body` across desktop and `≤640px`.
  - Separated mobile drawer open/close from desktop rail collapse in `Sidebar.tsx` (`if (collapsed && !open)`, closing the drawer on mobile Collapse so Settings stays reachable on reopen).
- **Permanent regressions & deterministic Continue test**:
  - Refactored `tests/integration/addendum-b.test.ts` Continue test to use a controlled loopback streaming peer returning `finish_reason: "length"` instead of port 9 + direct SQL mutation.
  - Added `tests/integration/review-8560b87-regressions.test.ts` and `tests/e2e/review-8560b87.spec.ts`.

### 2026-12-18 (Audit Kit `ef7c265` Remediation)
- **MCP protocol & schema enforcement**:
  - Paginated `McpClientManager.discover()` across `nextCursor` for tools/resources/prompts with cycle and page bounds (`packages/sources/src/mcp.ts`).
  - Preserved bounded `structuredContent` and `peerTruncated` on `McpToolResult` (`packages/sources/src/mcp.ts`).
  - Upgraded `validateToolSchema` (`apps/server/src/runs/tools.ts`) to enforce declared types, numeric/string/array bounds, enums, nested properties, and `additionalProperties: false` without coercion.
  - Revoked tool approval automatically on schema hash change during rediscovery and persisted updated `approved_tools_json` (`packages/sources/src/mcp.ts`, `apps/server/src/routes/sources-mcp.ts`).
- **Chat response detail & Review/Investigate/Write evidence integrity**:
  - Wired `detail` (`brief` vs `comprehensive`) into `assembleTurnContext` system guidance and default output caps (`1024` vs `4096`, always honoring explicit `maxOutputTokens` ceilings).
  - Unified frozen sources AND frozen text attachments in `apps/server/src/runs/investigation.ts`, added `boundedHeadTail` so long-file tails remain visible within stage budgets, advertised authorized read tools, passed validated evidence packets (`id`, `sourceLocator`, `excerpt`, `claim`) to comparison/critique/synthesis, appended validation feedback to retry prompts, marked rejected-only sourced runs `partial`, and fenced Write document+revision publication storing the validated `edits` array.
- **Terminal reconciliation, DTO cycle removal, and E2E stability**:
  - Fixed React 19 `needsReconcile` race in `apps/web/src/hooks/useRunStream.ts` so non-streamed Review/Investigate/Write answers render live without reload.
  - Extracted `apps/server/src/routes/message-dto.ts` to eliminate the `routes/conversations.ts -> routes.ts` import cycle and tightened `tests/unit/arch-boundaries.test.ts`.
  - Stabilized `tests/e2e/image-journeys.spec.ts` bootstrap/login readiness and added `tests/integration/audit-kit-regressions.test.ts`.
  - Verified `Noesis-Audit-Probe.mjs --browser`: **21 passed, 0 gaps**.

## 2026-12-22 — daily-driver pass (D1–D8), HEAD e3ec6e470e

- `pnpm verify:daily` (scripts/verify-daily.mjs) — the daily gate: runs
  `verify:offline` once (build, typecheck, lint, 163 unit, 299 integration,
  2 performance, restore, reasoning dry-run, 80 e2e), then checks D1–D8
  through executed runner results. Final run on e3ec6e470e: exit 0,
  1,523 executed case checks, 0 failures. Evidence: `.verify-daily/`.
- D1: migration 19 converges real historical layouts (c042462/16, af852c7/17,
  73ba573/18) with zero row loss; backup publishes only after the staged
  snapshot passes the read-only verifier; future-schema snapshots fail
  closed. `pnpm d1:history-chain` proves the chain against actual historical
  builds (21/21). Permanent: tests/integration/d1-recoverability.test.ts.
- D7: tests/e2e/refactor-journey.spec.ts — two browser contexts on the real
  server: bootstrap, two loopback providers sharing one model, project,
  PDF+text upload, provider-selected turn, compare, fork, A/B draft race,
  export, operator backup.
- D8: docs/operations.md runbook; scripts/d8-startup-proof.mjs (11/11) —
  secret hygiene, bootstrap consumption, restart without re-issue, 401
  guards, graceful SIGTERM.
- D6: scripts/bench-history.ts (pnpm bench:history) — 10k mixed-content
  messages + forks + documents, 30 fresh + 30 reused contexts per viewport;
  the bench ASSERTS thresholds (open p95 < 1 s controlled, search/jump p95
  < 500 ms, <= 240 mounted rows). tests/integration/r10-traversal.test.ts
  proves both-direction bounded traversal against the built client.
- Remaining for the next milestone: L1 direct-provider check (needs explicit
  authorization), release-gate items (verify:refactor R13 mutation evidence,
  R14 recorded offline gate) stay as recorded; no live inference was run.
