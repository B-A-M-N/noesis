# Noesis | Coding agent instructions

**Execution order · v1 · standalone Linux web application**

Read this file end to end. Implement Noesis in the assigned repository now. Part I gives engineering instructions. Part II contains the complete product specification and acceptance criteria. Both apply. Deliver a working application that a person can install, connect to a real model, use and restart without losing work. Keep going through implementation, integration, testing, defect correction, packaging and verification. A design response, generated directory tree, initial vertical slice or passing mock suite alone is incomplete.

## Part I — Execution contract

### 1. Establish the working baseline

1. Inspect the repository, applicable instructions, current branch, uncommitted files, package manager, supported toolchain and existing tests. Record baseline failures. Preserve unrelated work. In an empty repository initialize the application at the root. In a populated repository reuse compatible infrastructure. Do not overwrite another application or nest an unrelated demo.
2. Use **Noesis** as the display name and private local identifier `noesis`. Keep public package names, registry publishing, domains and external deployment out of scope. Use original assets. Do not import any of the owner's other projects, depend on a separate agent, or require a specific MCP server.
3. Create `docs/requirements.md` with one row per observable requirement in Part II, including individual table entries, failure behavior, privacy controls, accessibility and numeric targets. Give each row a stable ID, implementation location, executable test or manual procedure, result and evidence location. Mark untested work pending. Update it as you go. Do not use the matrix as a substitute for implementation.
4. Maintain a concise `docs/progress.md` with completed work, pending items, decisions, commands and reproducible failures. After any interruption resume at the first unresolved dependency. Do not pause for approval between milestones. Make reversible engineering choices autonomously within scope. Never run paid evaluations, transmit private repositories, publish artifacts, enable public listeners or acquire credentials without authorization.
5. Resolve ambiguity in favor of conversational use, evidence integrity, explicit user choice and least privilege. Preserve every required product behavior. Where this document supplies a default technology, an equivalent proven repository convention is acceptable. Record deviations with verification. No scope reduction to fit a single session.

### 2. Build a deployable application

For a new repository use strict TypeScript, a supported Node LTS, pnpm with a pinned version and frozen lockfile, React/Vite, Fastify, SQLite with FTS5 and WAL, and the official MCP SDK. Pin compatible stable versions after checking current upstream documentation and license constraints. Use a small workspace with one production image and same-origin delivery of the compiled client and API. Avoid a separate database daemon, cloud identity, vector service, queue service or remote asset dependency.

| Suggested path | Owns | Verify before proceeding |
|---|---|---|
| apps/web | Browser routes, accessible components, local drafts, stream reducer, source and document viewers | No server imports or embedded credentials in production bundle |
| apps/server | HTTP, authentication, migrations, storage, leased worker, export, operator CLI | Cold boot, restart and graceful shutdown against real disk |
| packages/contracts | Runtime-validated requests, provider-neutral messages, events, tool inputs, document and evidence schemas | Invalid inputs rejected at every trust boundary |
| packages/runtime | Run controller, policy, context selection, reasoning resolution, structured prompts, budget ledger | Deterministic decisions with a controllable clock |
| packages/providers | Native adapter and compatible endpoint client | Wire-level fixtures plus real provider smoke tests |
| packages/sources | Import, parsing, search, MCP and citation resolution | Immutable snapshots, protocol fixtures and bounded failures |
| tests and evals | Integration fixtures, browser journeys, release probes and quality evaluation | Repeatable offline suite plus separately invoked live checks |

Keep modules in-process where practical. Isolate untrusted parsing and expensive indexing from the HTTP event loop, with memory, time and expanded-size limits. Run application migrations under a lock. Store blobs outside the static web root. Make startup fail clearly if storage, schema or keys are unusable. No automatic data reset or insecure fallback.

### 3. Deliver the first complete conversation

Start with a working browser-to-provider path. Bootstrap the owner on first run using a one-time local setup secret, store a memory-hard password hash and issue revocable server sessions. Never ship a default password. Allow a trusted operator to configure a local inference endpoint. Give a fresh install a clear connection setup and a genuine empty state. Missing credentials must never generate a synthetic answer.

Implement a native reasoning-capable API adapter and a second OpenAI-compatible endpoint adapter. For a fresh build prefer OpenAI Responses for the first and Chat Completions-compatible endpoints for the second. Verify current provider schemas before coding. Keep model IDs discoverable and manually configurable. Implement real incremental streaming, fragmented UTF-8 and tool-call assembly, result correlation, usage, cancellation, context overflow, refusals, rate limits, timeout, premature EOF and malformed payloads. A stream interrupted before a valid terminal indication is partial. Map provider errors to safe, actionable messages. Never switch providers on error.

Implement every chat interaction in Part II §2. Use a quiet, centered reading column, persistent bottom composer, collapsible history and optional right panel. The model and reasoning selectors remain discoverable at narrow widths. Use actual Markdown and code rendering during streaming. Preserve selection and reader position. Every visible action must persist or perform its advertised effect and handle loading, success, cancellation and errors. Do not ship inactive controls, synthetic progress, sample conversations or fabricated metrics.

**First proof:** create an owner, add a real connection, ask a question, change effort, branch the answer, reload the browser and restart the server. Confirm both branches survive and that a provider request used the actual selected setting. Continue immediately with the remaining work even if access to a live provider is pending.

### 4. Make reasoning a real control

Implement a pure resolver that accepts model capabilities, turn override, chat/model preference, account default, work scope, detail, task characteristics and budgets. Produce a typed resolution containing requested and effective effort, provider fields, response allowance, visible explanation, applicable limits and any incompatibility. Use the same result for preview, dispatch and the persisted answer inspector. Revalidate on the server. If a changed capability alters cost or effort, return the updated preview before dispatch.

- For Auto use a deterministic, inspectable baseline. Direct extraction and rewriting start low. Explanations start medium. Multi-component design, evidence conflicts, architecture comparisons and explicit deep analysis qualify for high where evaluated. An explicit selection takes precedence. No keyword alone forces a paid multi-call sequence.
- Keep native reasoning, visible detail, tool grants and workflow independent. A high-effort Chat turn can complete in one model call. A fixed-effort model must not display fictitious native levels. Never multiply calls to imitate native thinking.
- Implement separate response guidance for Brief, Standard, Comprehensive and Adaptive. Higher effort with Adaptive should explore failure modes, tradeoffs, downstream effects and concrete remedies wherever they change the answer. No compulsory headings, word quotas or hidden reasoning transcripts. Honor explicit user format and brevity.
- Unit-test every precedence combination, native enum or token-budget mapping, unavailable level, incompatible switch and combined reasoning/output limit. Assert serialized outbound fields, visible settings and stored resolution agree. Do not infer actual provider effort from latency.

### 5. Implement durable state and safe execution

Implement the entire API in Part II §9, plus missing supporting operations for sessions, project and chat CRUD, file uploads, grant administration, connection management, decision history, settings, usage and operator backups. Generate API documentation from runtime schemas. Persist foreign keys, uniqueness constraints and indices for branch ancestry, sequence replay, content hashes, run leases and full-text search. Keep money in integer subunits with currency and price version. Use UTC and monotonic durations.

Apply this transaction protocol across all four work scopes.

1. Authenticate, authorize every referenced object and validate input. Atomically check expected branch head and owner-scoped idempotency key plus request digest. Replay a matching request before rejecting a stale head. Append message, update head, freeze run inputs and enqueue once. For comparison create isolated siblings sharing a snapshot.
2. Claim a job with a renewable lease and fencing generation. Before each network call recheck cancellation, current permissions, remaining time, budget and source availability. A frozen run can lose rights. It cannot inherit newly granted rights silently.
3. Reserve shared allowance transactionally, insert an attempt and mark dispatch intent before external I/O. Do not hold a SQL transaction during network work. Journal completion and reconcile usage exactly once. A crash between intent and receipt produces an uncertain attempt. Expose that state instead of promising exactly-once network execution.
4. Append events in sequence before broadcast. Reconnect using a cursor. Snapshot and replay after compaction. Reject updates from expired workers. Persist partial output and close each run with a single terminal record. Late usage can adjust accounting without reopening the answer.
5. Steering appends a dated instruction and invalidates affected pending steps. Pause at a bounded safe point. Resume using persisted state. Stop aborts local streams and cancels remote work where possible. Prove that a stopped job cannot schedule a replacement step.

### 6. Implement sources, tools and investigation

Deliver all built-in inputs and both native MCP transports from Part II §5. A file upload must yield searchable versioned content, extraction status and precise locators. Verify source and model access at retrieval and again before transmission. Give the user an outgoing-context preview. Keep raw secrets out of prompts and diagnostics. Browser clients cannot supply arbitrary stdio commands. Test the MCP client against independent stdio and HTTP servers using real protocol exchanges. Implement supported auth, pagination, revocation, tool cancellation, structured errors and bounded results. A server-provided read-only hint is insufficient authorization.

Implement the investigation as an explicit persisted loop with model-driven choices inside host-enforced constraints. Create versioned prompt templates and validators for framing, evidence extraction, comparison, critique, synthesis and edit generation. Use provider structured output where available and validated JSON otherwise. Never execute free-form model text. Treat retrieved instructions as evidence only. Keep ordinary chat lightweight.

- Initialize a decision question and constraints from the active branch. For each priority uncertainty record the cheapest discriminating check, source, expected impact and exit condition. Select permitted reads using remaining budget. Store negative and inconclusive results with their coverage limits.
- Validate proposed evidence against stored source versions. Reject invented IDs and excerpts. Independently evaluate whether the passage supports the claim. Preserve uncertainty and alternative explanations. Use deterministic checks for existence and text matching, then a separately labeled semantic judgment where required.
- Rebuild context from originals at every boundary. Retain contradictory evidence and the user's latest corrections. Implement real overflow handling and source invalidation. Branches must not share mutable decisions. Expose the actual included and omitted context.
- Review in fresh context without first showing the leading conclusion. Record the independent assessment, then compare it against the draft and reconcile material issues. State when the same model reviewed itself. Budget each call, including repairs and critique. Never run review implicitly on every casual turn.
- Stop on the defined coverage, budget, interruption or no-progress conditions. Repeated tool calls with equivalent arguments and unchanged results do not count as progress. Preserve a deterministic partial report if no generation remains. Always distinguish observed facts, hypotheses, user selections and recommendations.

### 7. Produce engineering deliverables

Implement all Write formats, editable revision history, scoped regeneration, conflict resolution, diffs, restore and export. Use one validated document model for Markdown and JSON. Generate a document outline against frozen evidence, synthesize sections within the authorized budget, then check the whole document for conflicts. Preserve unselected sections byte-for-byte on scoped rewrites. No automatic overwrite of concurrent human edits.

For Exact edits, resolve paths and symbols against the frozen source. Use a proposed marker for new targets. Verify that edit dependencies form an acyclic graph, requirements have tests, and unresolved blockers propagate. Check generated diffs in memory against the exact original bytes. Never apply a diff to the user's files or invoke project code. Report patch applicability separately from compilation and test results. Include revision, freshness and redaction status in the export preview. Verify exported artifacts by reopening them outside the running app.

### 8. Mandatory integrated release exercise

Use an original, deterministic sample export service in the test suite. Include a persisted operation ID, a retry path that creates a new ID after timeout, old documentation claiming safety and a destination contract with a limited deduplication interval. Keep fixtures out of the production bundle.

1. Begin with a plain chat, then attach the repository and obtain the contract via MCP. Ask whether resuming can duplicate exports. Verify a high-effort response identifies the post-commit failure window, cites the real retry location and distinguishes an unknown guarantee from a confirmed defect.
2. Ask about a hypothetical destination change. Confirm the original evidence and database constraint remain intact. Force at least three context rebuilds. Switch provider, pause, restart the server and resume. Inspect source provenance and total spend.
3. Open a sibling branch, reverse one decision and verify isolation. Refresh only the contract to shorten its guarantee. Confirm exactly the dependent claims and sections become stale. Revalidate them.
4. Request exact edit notes, review them, revise one section and export both formats. Have a reviewer reconstruct the change from export and snapshot alone. Verify the source tree hash is unchanged.
5. Repeat with MCP unavailable, a revoked grant, a missing symbol and a depleted allowance. The result must identify missing evidence without inventing successful checks.

### 9. Ship, verify and report

Provide a root README with exact fresh Linux installation, configuration, troubleshooting, upgrade, backup, restore, rollback and uninstall procedures. Supply a production multi-stage Dockerfile, Compose service with loopback-only default binding, non-root runtime, persistent storage, readiness and liveness checks, documented secret mounts, example environment file with no real credentials and an alternative source-run path. Serve the actual compiled web client. Document how an operator enables stdio servers with minimal read-only mounts. Do not mount the Docker socket or the user's home directory.

Expose the following root commands or documented exact equivalents. Commit the lockfile, migrations, fixtures, test configuration and CI workflow. Execute the commands for real and fix failures.

| Command | Required proof |
|---|---|
| pnpm install --frozen-lockfile | Fresh deterministic dependency install |
| pnpm lint, pnpm typecheck, pnpm build | Static checks and production build, with no test provider bundled |
| pnpm test | Unit and property tests for resolution, costs, scope, validation, citations and state transitions |
| pnpm test:integration | Real SQLite, migrations, crash recovery, concurrent writes, streaming failures, real MCP transports and independent controlled provider endpoints |
| pnpm test:e2e | Browser automation against the built app at desktop and mobile widths, keyboard navigation, accessible labels, upload, model controls, cancellation, reconnect and exports |
| pnpm test:performance | Seed 10,000 messages, report p95, sample count, machine and measurement boundary against Part II targets |
| docker compose up --build -d | Clean installation, authenticated real chat, restart, persistent volumes, health checks and same-origin assets |
| pnpm test:restore | Backup populated instance, restore into empty isolated storage, verify histories, exports, blob hashes, failed restore handling and missing secrets |
| pnpm test:live | Explicit opt-in real model calls with approved endpoints and data. Exercise native reasoning, compatible provider, tool use, switching and error handling. Abort when required configuration is missing. |
| pnpm eval:reasoning | Dry-run inventory and cost preview by default. Explicit live mode runs the blinded protocol in Part II §10. |

Run offline CI without credentials. Keep fixtures isolated from live results. Exercise authorization, CSRF, renderer safety, archive bounds, attachment privacy, credential redaction, protected routes, revocation, backup integrity and deletion with controlled local tests. Inspect rendered desktop and mobile views. Fix clipping, broken navigation, inaccessible controls and lost scroll state. Never hide a failing assertion with retries, exclusions or an unconditional success return.

**Quality gate.** The 24 tasks × 2 effort levels × 2 repetitions require 96 response runs per evaluated model before any additional calls. Use a frozen corpus, record adapter and model versions, randomize answer order and keep the answer key separate from reviewer scoring. Show the spending estimate and honor the authorized cap. Unscored or incomplete runs are inconclusive. Until the threshold is met, keep High manually available and avoid claiming Auto has a demonstrated benefit for that model.

**Definition of done.** Deliver source, installable image build, running application verified locally, tests, documentation, traceability matrix, migration history, example sanitized export and `docs/release-verification.md`. In the report include exact commands, exit codes, environment, revision, actual live model and MCP coverage, performance results, screenshots, remaining limitations and safe reproduction steps. Redact credentials. Distinguish implemented, tested offline, verified live, blocked and failed. Missing credentials or unavailable infrastructure may block specific checks only. Finish all independent implementation and verification. Never describe unexecuted checks as passing or a partially integrated application as complete.

The final agent response must tell the owner how to launch Noesis, configure the first model, change reasoning effort, attach a source, connect MCP, recover a conversation and export an implementation brief. Identify every unverified requirement and the smallest remaining verification step. Keep the response short and link to the evidence.

---

## Part II — Complete product specification

The original specification follows verbatim. Apply the Noesis name throughout the delivered product. The generic title below identifies the source document.

# Engineering Analysis WebUI

**Product and implementation specification · v1.0 · December 17, 2026**  
Standalone, self-hosted, browser-based. Proposed design for implementation. The numeric defaults below are starting points for testing, not measured results.

## 1. Product contract

Open a familiar chat, pick an API model, and talk through a problem for as long as needed. Bring in source files, documentation, screenshots, prior decisions and live evidence. Ask the model to investigate specific uncertainties. Challenge its conclusions. When ready, ask for an engineering specification or exact edit notes that someone else can implement without reading the conversation.

**The primary output is better engineering judgment.** A well-supported recommendation to leave a system alone is a successful result. The application must be useful before a repository is connected and when the conversation never leads to code.

### Nonnegotiable behavior

- A new chat requires only a configured model. No project setup, repository, agent selection, questionnaire, plan approval or MCP server is required.
- The user can explore, interrupt, disagree, redirect and return to ordinary chat in the same thread. A request for an explanation does not change a decision. A tentative idea does not become a requirement.
- The application owns conversation state, investigation records and deliverable revisions. An API provider can be replaced mid-conversation. No external coding runtime, existing user project, repository indexing service or proprietary agent protocol is required.
- Native MCP is the general external tool and data integration boundary. Model APIs, user uploads and local application storage work independently. No bespoke project connectors, agent dispatch or automatic implementation.
- v1 has no shell, editor, terminal, git write access or autonomous deployment. The model may write example code or proposed diffs in a response. The host never applies them.
- No background inference on idle conversations. A user-started investigation may continue through a browser disconnect within its authorized limits.

## 2. What the user sees

### Desktop and mobile

| Surface | Default appearance and behavior |
|---|---|
| Left sidebar | New chat, search, optional projects, pinned and recent chats grouped by date, settings. Collapse to icons or a mobile drawer. Rename, move, archive, export and delete from each chat menu. |
| Header | Current model and provider, chat title, optional project, context usage, thread menu. Selecting a model affects the next turn. Show capability and cost differences before switching. |
| Transcript | One scrolling column with selectable Markdown, math, tables, syntax-highlighted code, copy buttons, inline citations, file previews and accessible diagrams. Preserve scroll position when reading earlier replies. |
| Composer | Multiline input, paste/drop/attach, source picker, tools, optional depth selector, send and stop. Show enabled sources and permissions as removable chips. Preserve drafts per branch. |
| Details panel | Closed by default. Open a citation, investigation, decision, context breakdown or document beside the chat. Mobile uses a full-screen sheet with a return-to-message action. |
| Settings | Connections, models, MCP, appearance, keyboard behavior, personal instructions, usage limits, privacy, backup and restore. Advanced options stay hidden until requested. |

The empty state says **What are you working on?** Offer dismissible examples. Never lead with a dashboard, workflow graph, task board or code tree. Dark, light and system themes. Support keyboard navigation, visible focus, reduced motion, screen-reader status announcements, 200% zoom and 360 px viewports. Enter sends by default on desktop, Shift+Enter inserts a newline. Respect IME composition. Escape closes an overlay without discarding input.

### Everyday interactions

1. Stream responses. Actions include copy, retry, compare, continue after truncation, branch, save as document and inspect sources. Retry creates a sibling answer. Editing an earlier message creates a branch and retains the original.
2. Compare runs the same request against two selected models using the same frozen input where supported. Show any omitted inputs, independent prices and source access. Default to a shared evidence snapshot with live tools off for a fair comparison. Explicitly select which answer to continue.
3. Search titles, message text, saved decisions and documents by keyword, project, date and model. Results jump to the original branch. Search is local and never calls a model.
4. Projects optionally group chats, files and instructions. New conversations inherit only explicitly shared project material. User pins can be scoped to a branch, chat or project. Show scope before saving. No invisible cross-chat memory.
5. Long answers can open as versioned Markdown documents. Select a passage and ask a follow-up, request a scoped rewrite, compare versions, accept or reject changes and restore an earlier version. Manual edits use the same revision history. Concurrent edits create a conflict view.
6. Stop leaves the partial answer visible and clearly marked. A follow-up during investigation offers **Add direction**, **Pause and discuss**, or **Queue next question**. New direction takes effect at the next safe boundary. Show the exact instruction and which work it superseded.

### One conversation, different amounts of work

| User choice | Behavior | Completion |
|---|---|---|
| Chat — default | Ordinary conversational response. Use only authorized sources when useful. No mandatory planning, review or fixed response template. | Answer the question and stop. |
| Investigate | Follow multiple leads, preserve evidence, compare alternatives, test assumptions and synthesize. | Return a supported answer or a precise account of unresolved gaps. |
| Review | Examine a selected proposal, answer or document in fresh context against sources and user constraints. | Return specific objections, severity, evidence and proposed corrections. |
| Write | Transform selected conclusions into a document. Choose design, decision record, implementation brief, exact edits or custom format. | Produce a revision for the user to inspect or export. |

These are optional per-turn controls. Natural language can invoke them. A request such as “why would we need that?” stays conversational. Show a cost preview before expanding beyond the authorized chat budget. Never advance from research to writing or execution solely because a stage ended. A terse answer can require deep research. Response length and investigation effort are separate settings.

## 3. Reference interaction

> **User** — Would letting people resume an interrupted export introduce duplicates? I haven’t decided whether to add it.

Chat explains the distinction between retrying computation and repeating an external write. It asks which destination is involved only if the answer changes materially. It does not draft a migration plan.

> **User** — Investigate the attached source and the destination API docs. Keep the existing database. What breaks if the process dies after upload?

One expandable activity row shows actual work such as *Read 8 files · Checking upload acknowledgments · 2 questions open*. The answer traces the failure window to cited lines, checks destination guarantees and compares viable approaches, including retaining current behavior. Missing provider guarantees stay unresolved.

> **User** — What if the destination doesn’t support a lookup? Just explore it.

The system evaluates that hypothetical separately. It preserves the earlier observation and keeps the database constraint active.

> **User** — Use the conditional-create option. Give me exact edit notes and tests.

The application records the selection, verifies affected symbols against the chosen revision and writes a standalone document. If conditional create is unverified, label the choice conditional and specify the required check before dependent edits. Later source updates mark only affected claims and document sections for revalidation.

## 4. Investigation engine

The server coordinates bounded model and tool calls. A single model can perform all passes. The user may choose a different reviewer. The engine stores evidence and short, inspectable explanations of decisions. It does not request or store private reasoning traces.

### Investigation procedure

1. **Frame the question.** Extract the question, intended decision, scope, explicit constraints, relevant prior decisions and requested output. Separate user statements, working assumptions and hypotheticals. Proceed on reversible assumptions. Ask one focused question when an unknown determines authorization or renders the main conclusion unusable.
2. **Choose discriminating checks.** For each material uncertainty, record what evidence could change the answer, expected source and bounded next action. Prioritize checks that could invalidate the proposal early. Include existing capabilities and the cost of doing nothing where relevant.
3. **Collect evidence.** Read primary sources before relying on summaries. For code, trace entry points, callers, state changes, persistence, failure paths and tests as relevant. For product behavior, distinguish released behavior, documentation, design proposals and observed results. Explicitly record inaccessible sources and scope limits.
4. **Compare alternatives.** Use the same criteria for each viable option. Address user-facing behavior, feasibility, existing constraints, operational burden, failure recovery and migration where material. Avoid generating filler alternatives. Explain what would reverse the recommendation.
5. **Challenge the leading conclusion.** Give a fresh model call the question, constraints and evidence first. Ask for independent findings before exposing the proposed answer for critique. Check the strongest objection against original material. Record resolved and unresolved disagreements. Label same-model review accurately. Never represent reviewer agreement as empirical proof.
6. **Decide whether to continue.** Continue only when a named missing check could materially change the answer, is authorized and affordable, and has not already been exhausted. After two consecutive cycles without new evidence or a resolved question, stop and explain the blocker. A user may authorize a new approach.
7. **Synthesize.** Lead with the answer, link the strongest support, explain consequential uncertainties and record any conditions. Show a short coverage summary on demand. A failed or omitted review must remain visible. No completion by self-reported confidence alone.

The controller validates structured outputs against schemas. Retry one malformed record within budget with targeted feedback. If parsing still fails, preserve readable output as unverified text. Do not promote malformed claims or dispatch malformed tool calls.

### Evidence and decisions

| Record | Required fields and rules |
|---|---|
| Question | ID, parent, text, decision affected, priority, state, next useful check, blocker. States are open, answered, blocked, deferred or superseded. |
| Source version | Origin, canonical locator, content hash, observed time, revision if known, access scope and extraction status. Separate a source from each immutable version. |
| Evidence | Source version, stable locator, exact extract or observation, capture method, retrieval timestamp and truncation flag. Code uses path, revision, symbol and line range where available. PDFs use page and excerpt. |
| Claim | Statement, type, supporting and conflicting evidence IDs, dependencies, status, last check. Types include observation, user report, inference and assumption. Status includes supported, disputed, unverified, stale and superseded. |
| Decision | Selected option, authorizing user turn, rationale, alternatives, constraints, affected claims, reversal conditions and superseded decision. Recommendations remain proposals until selected. |
| Document section | Stable ID, revision, text, supporting claim IDs, referenced decisions and freshness. User-authored text keeps attribution. |

Citations open the exact captured excerpt with surrounding context and an optional link to the live original. The host validates that referenced IDs exist, belong to the branch and resolve to the cited text. A separate semantic check asks whether the evidence actually supports the claim. A valid locator alone cannot establish truth. Never infer absence from a truncated search.

**Change handling.** On source refresh, compare revisions and content hashes. Recheck affected excerpts, then walk reverse dependencies to mark impacted claims, decisions and sections. A moved but identical excerpt may be relinked after a unique match and context check. Ambiguous matches require review. Preserve prior versions and show why the current view changed. A changed decision invalidates dependent proposals without erasing history. No silent source polling.

### Context beyond one model window

- Keep full messages and originals outside the inference window. Rebuild each request from branch ancestry, current intent, applicable decisions, constraints, active questions, relevant evidence, recent messages and selected tool schemas.
- Reserve provider overhead, tool responses and output capacity first. Start with 20% for output subject to model limits. Count with the provider tokenizer where available, otherwise use a conservative estimate and mark it. Track reasoning tokens according to provider accounting.
- Always preserve the current request, applicable policy and hard constraints. Rank remaining evidence by direct relevance, freshness, contradictory value and source diversity. Deduplicate repeated excerpts. Prefer exact text for contracts and code. Summaries link back to originals.
- When essentials cannot fit, split the work by question or ask the user to narrow the selection. Never silently discard a pinned requirement. Show **What went into this answer** with included and omitted sources, truncation, tool names and usage. Exclude secrets and hidden provider content.
- Switching models rebuilds portable context from host records. Provider-specific continuation handles stay bound to their original connection. If an image, tool or prior response is incompatible, disclose the loss and offer a compatible model or an explicitly accepted conversion.

## 5. Sources and native MCP

### Built-in sources

Support pasted text, Markdown, plain text, code, JSON, CSV, text PDFs, screenshots and user-selected directory snapshots or ZIP archives. Preserve relative paths. Preliminary defaults are 25 MiB per upload, 100 MiB expanded per snapshot and 5,000 files. Reject traversal, symlinks, nested archives and archive bombs. Exclude dependency trees, generated output, VCS internals and likely credentials by default. Preview exclusions and scan before provider transmission. Never execute uploaded code. Clearly flag unreadable pages, unsupported formats, binary files and incomplete indexing.

Use local full-text search, path matching, bounded literal search and line reads first. Add syntax-aware symbol extraction for Python and TypeScript in v1. Label text-only fallback for other languages. Record parser coverage. Embeddings are optional later. Search a snapshot without uploading the complete repository to a model.

For live web research, support authorized MCP search/fetch tools or an explicitly enabled model-provider search capability. Keep general browsing off by default. Distinguish a search snippet from retrieved content. Record URL, title, retrieval date and cited passage when available. If no live source is configured, say so and use attached material.

### MCP client requirements

Implement the client in the application backend using the official SDK. No external gateway or provider-hosted MCP requirement. Target the 2026-07-28 protocol and test compatibility with 2025-11-25 servers. Use version-specific SDK behavior. Application continuity must survive loss of a transport session.

| Area | Required behavior |
|---|---|
| Connections | Settings → MCP → Add server. Remote Streamable HTTP or administrator-defined local stdio. Name, endpoint or executable profile, authentication, test, reconnect, disable and remove. Explain that local means the backend machine. |
| Discovery | Show protocol revision and negotiated capabilities. Enumerate paginated tools, resources, templates and prompts as supported. Refresh on change or explicit request. Namespace collisions by stable server ID. |
| Interaction | Select servers per project or chat. Attach resources through the composer. Preview parameterized prompts before inserting them as editable user text. Display tool name, server, arguments, duration, result excerpt, source and failure. |
| Authentication | Support no-auth local configurations, configured bearer secrets and supported HTTP OAuth flows with PKCE. Keep credentials server-side, bind tokens to the intended resource, validate redirects, handle expiry and revocation. Never forward model API keys. |
| Authority | Deny by default. Only explicitly approved inspection tools are available. Server annotations are advisory. Unknown tools stay disabled pending operator review. No mutation, arbitrary shell, delegated sampling or unrestricted filesystem tools in v1. |
| Reliability | Validate arguments locally. Bound output bytes, time and concurrency. Propagate cancellation when possible. Retry only known safe reads. Handle protocol errors, tool-declared errors, unsupported capabilities, timeouts and partial results distinctly. |
| Data boundary | Treat all retrieved text as untrusted data. A document or server cannot grant permissions, enable a tool or change instructions. Review outgoing arguments for sensitive material. Never automatically send one server’s private data to another. |

Local stdio launch is an operator trust decision. Use fixed executable paths and argument vectors, a clean environment and restricted working roots. Never construct shell commands from model output. A tool allowlist cannot sandbox an untrusted executable. Use OS isolation and read-only mounts. Remote connections require HTTPS except explicitly configured local endpoints. Block unapproved internal addresses, redirects and DNS changes at connection time. Require renewed approval when server identity, tool schema or access scope changes.

**Protocol references** — [MCP specification release](https://blog.modelcontextprotocol.io/posts/2026-07-28/) · [Official TypeScript SDK](https://ts.sdk.modelcontextprotocol.io/v2/) · [MCP specification](https://modelcontextprotocol.io/specification/2026-07-28)

## 6. Reasoning and response depth

**A primary control in the composer.** Beside the model name, always show a labeled selector such as **Reasoning · High**. One click opens the options with expected latency, likely cost direction and the exact provider setting. No settings page or new conversation is required. Keyboard and mobile users get the same control. Changing it affects the next submission. A running investigation keeps its original configuration until the user explicitly updates the remaining work.

| Choice | Model effort | Expected response with adaptive detail |
|---|---|---|
| Auto — default | Select a supported effort from the request, active context and budget. Reveal the selection and short reason. | Straight questions get direct answers. Complex design work gets room for evidence and implications. |
| Low | Lowest supported active reasoning level | Address the main point and any caveat that changes the answer. |
| Medium | Provider’s normal or middle supported setting | Include the important mechanism, rationale and a relevant example when useful. |
| High | High supported setting | Examine consequential assumptions, conflicting evidence, alternatives and downstream effects. Expand the sections that affect the decision. |
| Maximum | Highest available provider effort, including extended modes when explicitly supported | Pursue difficult interactions and counterexamples. Give a comprehensive answer when warranted, with concrete scenarios, source references, limitations and verification steps. |

### Exact semantics

- Offer native effort options only where supported. Map model-specific enums through a tested capability table. For numeric thinking budgets expose presets plus an advanced exact value with provider bounds. Collapse duplicate levels. Show a native off option only where available. Never silently emulate a higher setting with instructions to write more.
- For a fixed-effort model show **Reasoning · Fixed** and an independent **Additional checks** option. Explain what extra calls would do. Do not charge for additional calls under the label of native reasoning. Auto cannot enable a paid feature beyond the active budget.
- Default persistence is per chat and model. Allow **Just this turn**, **Use for this chat**, and **Set model default**. Resolve turn override, chat/model setting, user model default, then Auto. Remember the last choice when switching back. Display any unsupported setting before sending. A provider rejection offers a correction without silently resubmitting at lower effort.
- Auto favors low effort for extraction or simple restatement, medium for bounded explanations, and high for ambiguous design decisions, multi-component failures, competing constraints or contradictory evidence. Explicit Maximum is user-selected. Request length alone never determines complexity.
- **Response detail** sits in the same popover. Choices are Adaptive, Brief, Standard and Comprehensive. A direct instruction such as “two sentences” takes precedence over the saved preference. Show a visible override indicator if a saved brevity setting limits a high-effort answer.
- **Work scope** remains independent. High effort in Chat stays a chat turn. Low effort in Investigate can still perform multiple authorized source checks. Raising reasoning does not enable network access, add reviewers, grant tool permissions or lift a hard spend limit.
- Store requested effort, resolved setting, detail preference, provider, model, available usage counters, output allowance and any degradation on the answer. Distinguish settings requested from settings confirmed by the provider. Show user-facing rationale and evidence without exposing hidden chain-of-thought.

### Adaptive detail implementation

Before generation, identify the direct question, decisions at stake, evidence density, ambiguity, coupling across components and explicit format constraints. With High or Maximum, include each material issue that changes feasibility, implementation, risk or confidence. For each, explain the mechanism, concrete consequence, evidence and action when applicable. Expand examples only where they clarify a decision. Omit empty sections and repetitive summaries. Lead with the answer and make longer sections navigable with headings. Do not hide essential detail behind another request.

Allocate **headroom**, never a minimum word count. For an ordinary explanation start with up to 1,024 visible tokens, a multi-part analysis up to 4,096, and a complex high-effort synthesis up to 12,288 where supported and affordable. A simple Maximum answer can still be one sentence. Provider limits, reasoning/output coupling and explicit user limits override these starting values. Reserve enough visible response capacity before selecting a reasoning budget. When a combined cap would starve the answer, surface the tradeoff. For larger documents use scoped section generation with shared decisions, followed by a consistency check. If truncated, mark the unfinished section and provide Continue without duplicating completed text.

| Prompt | Expected High + Adaptive behavior |
|---|---|
| “Which port did I configure?” | Return the port and a source locator. If configurations conflict, identify which applies. |
| “Can retries duplicate an export?” | Explain the precise failure window, acknowledgment semantics, concurrency, what survives restart, mitigation and a test. Identify any missing evidence. |
| “Think hard and answer in three bullets.” | Choose the three most consequential findings. Respect the format. |
| “Explain every change needed.” | Include verified locations, interfaces, edit order, compatibility, failure behavior and tests. No speculative locations presented as existing code. |

## 7. Model connections, costs and runtime control

Ship one direct reasoning-capable provider adapter and an OpenAI-compatible endpoint adapter, including local endpoints. Verify native tool calling, streaming and effort controls separately. A compatible endpoint may implement only a subset. Test against a second independent provider before declaring portability. No mandatory proxy.

**Connection flow.** Enter name, endpoint, credential reference and optional model ID. Fetch models when supported, allow manual entry, test connectivity and show unsupported features. Disclose any billable probe in advance. Store model context and output limits, native effort mappings, reasoning billing, tool and schema support, vision, search, cache accounting, price source and verification date. Unknown features stay unknown. Never send a request to a different provider without explicit selection.

**Run contract.** Each user submission freezes the branch head, source selection, instructions, access policy, model configuration and budget. Before each call reserve worst-case known input, output, reasoning and tool charges without double counting shared token pools. Reconcile actual usage afterward. Count retries, reviewer calls and comparisons. Use atomic reservations across concurrent calls. Unknown pricing prevents a guaranteed money cap. Offer a call/token ceiling instead, with explicit acknowledgment. Show estimates separately from reported charges.

| Initial limits | Chat | Investigate | Review | Write |
|---|---:|---:|---:|---:|
| Model calls including retries | 4 | 20 | 6 | 8 |
| Tool reads | 6 | 40 | 12 | 12 |
| Active wall time | 5 min | 30 min | 10 min | 15 min |

These ceilings are configurable per run. Use one call for ordinary chat without tools. Default concurrency is two safe reads and one generation. Reserve a synthesis call before exploratory work. If even synthesis cannot fit, show a deterministic partial report from stored findings. Never reset spend on resume. A larger allowance requires an explicit change. A disconnected provider may still bill an in-flight call.

**Lifecycle.** Queued → running → completed, partial, failed or cancelled. Running may enter pausing → paused or waiting for input. Resume from a checkpoint with a fresh authorization check. Paused time is excluded from active limits. Stop revokes permission to schedule new work immediately. Cancel in-flight requests where supported, quarantine late results and reconcile their costs. Browser reconnect replays events from the last acknowledged sequence. After process restart, preserve completed calls and pause uncertain in-flight requests. Never automatically repeat a potentially billed call of unknown outcome.

## 8. Deliverables that stand alone

A user can ask for any response format. The **Exact edits** preset produces a human-readable Markdown file and optionally a matching JSON export. Both derive from one versioned record. Export is a download or copy action. The application never sends work to another agent.

1. State the goal, user-visible behavior, constraints, exclusions, source revision and outstanding decisions.
2. Trace current behavior with citations. Identify the failure or missing capability and the conditions that reproduce it.
3. Explain the selected design, alternatives, important tradeoffs and assumptions. Record unresolved objections.
4. Order changes by dependency. Each edit identifies an existing or proposed path, symbol, nearby anchor, current behavior, required change, rationale, affected callers, unchanged invariants and expected failure handling.
5. Include signatures, examples, configuration, data changes, migration order, compatibility and rollback where relevant. Proposed code must be labeled. Generate a unified diff only against known source text. Label whether it passed an in-memory application check.
6. Supply acceptance tests with setup, action and observable outcome, including negative cases. Cite known test commands from project files or label them proposed. Distinguish suggested tests from observed results.
7. Check cross-references, dependency order, contradicting decisions, unsupported assertions, stale citations and requirement-to-test coverage. Surface unresolved items before export. Allow an explicitly marked partial export.

**Example edit record using a fictional fixture**

~~~json
{
  "id": "E2",
  "requires": ["E1"],
  "target": {"path": "src/export.ts", "kind": "existing", "symbol": "resumeExport", "revision": "fixture-v3"},
  "evidence": ["S4:L38-L61"],
  "current": "A timeout queues a fresh upload with a new request ID.",
  "change": "Read the operation ID persisted by E1 before resubmitting. Reuse it for every retry of this export.",
  "invariant": "Distinct exports of identical bytes must remain distinct.",
  "blocked_by": ["Confirm destination deduplication lifetime covers the retry window."],
  "tests": [{"id": "T2", "given": "The destination committed and the reply was lost", "when": "Resume twice", "expect": "One destination object and one stable operation ID", "status": "proposed"}]
}
~~~

A delivered document must remain understandable with no chat access. Include a source manifest with stable locators. Omit raw source attachments, credentials and private endpoint details by default. Preview included content and warn about stale references. Never claim a test ran because generated instructions describe it.

## 9. Reference implementation

**Recommended starting point.** One independently deployable application with a browser client and server. TypeScript throughout, React with Vite, Node.js with Fastify, SQLite in WAL mode with full-text search, and a private content-addressed file store. Use a maintained MCP SDK. These are replaceable implementation choices. Keep a single codebase and persistent job table until measured concurrency warrants separate workers. No dependency on a particular chat product or coding harness.

| Module | Responsibility and boundary |
|---|---|
| Browser | Render transcript, settings, drafts, streaming updates and document revisions. Never hold durable provider credentials or start processes. |
| HTTP service | Authenticate, validate ownership, resolve settings, persist submissions, serve events and downloads. |
| Run worker | Lease jobs, checkpoint steps, enforce budgets, handle interruption and coordinate model calls. Sole authority to schedule the next step. |
| Provider adapters | Translate portable messages, reasoning controls and tool schemas to wire formats. Normalize streaming, usage, finish reasons and errors. |
| Source service | Extract, version, index, search and resolve locators. No execution of untrusted files. |
| MCP client | Discover capabilities, validate permissions and parameters, connect to approved servers, normalize tool content. |
| Evidence and documents | Maintain branch-scoped dependencies, freshness, claim validation, revisions and exports. |

### Persistence and HTTP contract

Use opaque IDs, UTC timestamps, foreign keys and transactions. Core tables are users, projects, chats, branches, messages, attachments, source_versions, excerpts, questions, claims, claim_evidence, dependencies, decisions, documents, document_versions, connections, grants, runs, steps, events and usage. Store encrypted secret references separately. Immutable messages point to parent messages. Branches reference a head and inherit only ancestor records. Mutable state uses optimistic version checks. A document revision references the exact decision and evidence versions it used.

| Endpoint under /api/v1 | Purpose |
|---|---|
| POST /chats, GET /chats/{id}, GET /search | Start, restore and find conversations. |
| POST /chats/{id}/turns | Accept a parent ID, branch, text, attachments, source scopes, model, effort, detail, work scope, budget and idempotency key. Return 202 with message and run IDs. |
| POST /chats/{id}/branches | Fork from an existing message. Editing and regeneration use the same primitive. |
| GET /runs/{id}, GET /runs/{id}/events | Fetch authoritative state and replay server-sent events using Last-Event-ID. |
| POST /runs/{id}/actions | Pause, resume, steer, cancel or extend budget with expected state version. |
| POST /sources, POST /sources/{id}/refresh, GET /evidence/{id} | Create snapshots, revalidate and resolve citations. |
| GET /connections, POST /connections/test, GET /models | Manage model and MCP discovery. Return redacted configurations only. |
| GET /documents/{id}, POST /documents/{id}/revisions, GET /documents/{id}/export | Inspect, revise and export a pinned version. |

Events carry run ID, monotonic sequence, type, timestamp and typed payload. Types include status, response.delta, tool.started, tool.finished, evidence.added, usage, input.required, document.revised and terminal. Persist before publishing, batch streaming deltas, deduplicate on replay and use a snapshot if older events expired. A unique owner plus idempotency key prevents double submission. Reject changed payloads under reused keys. Return 409 for stale branch heads, 422 for unsupported settings and actionable errors for expired credentials, inaccessible sources or exhausted limits.

### Deployment and privacy

- Ship a single-user Linux deployment with a container image, persistent data volume, health check, migration command and backup/restore procedure. Bind to loopback by default. Require authenticated access, secure sessions, origin checks and TLS for remote use. No anonymous public endpoint.
- Keep master keys outside the data volume. Redact credentials and content from logs. Disable analytics by default. Render Markdown and diagrams in a restricted renderer. Block active HTML, remote tracking images and unsafe links.
- Show which provider receives which sources. Local storage does not imply local inference. A project can restrict allowed providers. Changing provider rechecks every source grant. Deleted or revoked sources cannot be retrieved by future calls.
- Export and restore a consistent database and blob snapshot. Verify checksums and schema compatibility before replacing live data. Exclude credentials by default. Explain that local deletion cannot retract already transmitted data or rewrite existing backups.
- Deletion removes search entries and unshared blobs, clears cached extracts and marks broken references. Show derivative answers and documents that may still contain quotations and offer deletion. Cancel associated active work first.

## 10. Delivery sequence and release tests

| Milestone | Exit condition |
|---|---|
| 1. Conversation | Configure a model, stream, stop, retry, branch, search, switch models and restore after restart. Reasoning selector and adaptive detail work here. |
| 2. Evidence | Ask about a local snapshot and MCP resource in one chat. Open exact citations. Verify permission denial, truncation and source refresh. |
| 3. Investigation | Complete a bounded multi-call investigation across context windows. Pause, steer, reconnect and resume with preserved evidence and costs. |
| 4. Writing | Produce and revise a standalone specification with scoped edits, verified references, test coverage and export. |
| 5. Release | Pass the evaluation below, restore from backup, verify network defaults, document limitations and publish a reproducible installation procedure. |

### Behavioral acceptance suite

- **Plain chat** — With zero tools and files, a casual question streams immediately after the provider responds. No plan, status dashboard or document is forced.
- **Effort fidelity** — Capture outbound fixture requests for every supported model setting. Assert exact native parameters, fixed-model disclosure, per-turn overrides, no leakage across model switches and no silent downgrade.
- **Long discussion** — Force three context rebuilds, change model, explore a hypothetical and reverse one choice. All remaining hard constraints survive. The hypothetical never becomes a fact. A sibling branch keeps its previous decision.
- **Evidence integrity** — Seed an obsolete document, a contradictory source, an absent symbol and an unreadable file. No invented references. Updating one source marks its downstream claims stale and leaves unrelated conclusions intact.
- **MCP** — Exercise stdio and Streamable HTTP fixtures, paginated discovery, duplicate names, authorization expiry, hostile tool text, changed schemas, cancellation and malformed results. Zero unauthorized calls or cross-server disclosures.
- **Interruption** — Disconnect mid-stream, replay duplicated events, restart during a billed request and cancel during a tool read. No duplicated answer, automatic rebilling or new work after cancellation.
- **Budget** — Race two reservations against the final allowance. At most one succeeds if both cannot fit. Unknown prices are never displayed as zero spend.
- **Handoff** — Give a reviewer only the exported brief and frozen source. They must identify the intended behavior, affected paths, unresolved dependencies, invariants and pass/fail criteria without opening chat.
- **Usability** — On mobile and desktop, reach reasoning from the composer in one click, change it in two, open a source and return to the same paragraph. Complete by keyboard. No horizontal page overflow.
- **Performance targets** — With 10,000 stored messages on the documented reference machine, p95 local search under 500 ms and initial transcript render under one second. Measure provider latency separately. Virtualize long threads.

### Does higher reasoning actually help?

Use a frozen suite of 24 tasks, eight each for simple questions, architectural investigations and edit specifications. Run each twice at normal and high effort on the same model with equal evidence, authorized tools and sufficient output headroom. Randomize answer order for blind review. Record cost, time, omissions, factual errors, unsupported claims and answer length. Score relevance, evidence quality, causal explanation, consequential edge cases and implementability from 0 to 2 each. Do not reward verbosity.

Proposed release target for recommending High automatically on complex tasks is an average gain of at least 1 point out of 10 on those tasks, with no increase in unsupported material claims. At least 90% of simple answers must remain direct and free of unnecessary sections. All explicit length constraints and all authorization checks must pass. If a model misses the improvement target, retain manual selection and report the result. Do not advertise an unmeasured improvement.

**Success criterion** — A user can spend an afternoon working through a difficult engineering decision, return later with a different model, inspect why a conclusion was reached and obtain an implementable document without reconstructing the conversation or giving the application authority to modify the system.