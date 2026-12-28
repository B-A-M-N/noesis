# Owner-Operated Production Validation Checklist — Kontrol Integration

**Run this through the normal authenticated Noesis UI at `http://127.0.0.1:8787` after the `2c03312` deploy.**
Everything below is owner-executed; none of it was live-verified by the agent. Distinguish each pass/fail in the box column.

**Precondition:** `systemctl --user status noesis.service` → active; `GET /api/v1/health` → `bootstrapped: true`; you are signed in as the owner.

## Stage C-1 — Catalog review (read-only, no authority change)

| # | Step | Expected | Pass |
|---|------|----------|------|
| 1 | Settings → Tools & connectors → Kontrol card → expand | Tool filter shows `185 tools…`; discovered count 185 | ☐ |
| 2 | Type `await` in the tool filter | Only wait-style tools listed, with descriptions | ☐ |
| 3 | Click **Review suggested read-only…** | Dialog shows a proposal summary (currently approved 0 → proposed = read-only subset); **nothing approved yet** | ☐ |
| 4 | In the dialog, uncheck a few suggested tools, then **Apply N approvals** | Card shows the resulting approved count; revisiting the dialog shows your exact selection | ☐ |

## Stage C-2 — Narrowed selection + one-turn consent (single non-mutating operation)

| # | Step | Expected | Pass |
|---|------|----------|------|
| 5 | New chat; type `@kontrol` in the composer | Permission dialog opens (no standing grant for this chat): **D discovered · A approved · 0 selected**, searchable tool list. Record the ACTUAL D and A — the catalog is live, do not assume 185 | ☐ |
| 6 | Click **Select none** (the dialog may preselect the whole approved set), then tick exactly ONE read-only tool (e.g. a single `kontrol_get_*`-equivalent), then **Allow once (this turn)** | Chip appears with `· 1 tool`; Settings → Security & access → MCP tool grants shows NO new row (allow-once mints nothing) | ☐ |
| 7 | Send: "List <that thing> using the mentioned tool" | Turn completes; the answer reflects the tool result; run state `completed` | ☐ |
| 8 | Send a second message WITHOUT re-consenting | The tool is NOT offered again (allow-once consumed); model answers from text only | ☐ |

## Stage C-3 — Standing grant path

| # | Step | Expected | Pass |
|---|------|----------|------|
| 9 | Mention Kontrol again; choose **Allow for this chat** (chat-scoped) | Grant visible in **Settings → Security & access → MCP tool grants** (scope `chat`, with Revoke available); chip has no `needs permission` suffix on later turns | ☐ |
| 10 | Send another tool question | Tool offered and executes without a consent prompt | ☐ |

## Stage C-4 — Workflow loop feasibility (budget check)

| # | Step | Expected | Pass |
|---|------|----------|------|
| 11 | In a **workflow-scope** run (expanded analysis mentioning Kontrol), do inspect → claim/edit → verify | Run does NOT cut off at 4 model calls / 6 tool reads (workflow budget is 24 calls / 60 reads) | ☐ |

## Stage C-5 — Cross-check against Kontrol itself

| # | Step | Expected | Pass |
|---|------|----------|------|
| 12 | Verify the returned data against Kontrol's own interface for the same query | Values match; no fabricated fields | ☐ |
| 13 | Settings → Usage & limits | The Kontrol turns' tool calls appear in usage; no unexpected spend spikes | ☐ |

## Failure triage

- Tool call returns "not authorized…": check the grant in **Settings → Security & access → MCP tool grants** (revoke there if needed), and that the tool is in the approved list (Stage C-1 #4).
- Provider `EPROTO`/TLS text: per `PRODUCTION-AUDIT.md` appendix, capture the emitting process first (`journalctl -t`) — the Dec 26 occurrence was external tooling against LongCat, retried automatically, not reproducible today.
- Timeout on long waits: the per-server timeout is whatever is SAVED in Settings → Tools & connectors → Kontrol → Tool call timeout — verify the actual value there, do not assume 180 s. Raise it if a workflow needs longer; restart is not required (the PATCH re-registers the client in place).
