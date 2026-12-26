import { useEffect, useRef, useState } from "react";
import { api } from "../../api.js";

/** Public schedule shape (mirrors the backend's publicJob view). */
interface Schedule {
  id: string;
  name: string;
  enabled: boolean;
  cron: string;
  timezone: string;
  startAt: string | null;
  expireAt: string | null;
  overlapPolicy: string;
  maxDurationMs: number | null;
  chatId: string | null;
  maxModelCalls: number | null;
  maxCostAmount: number | null;
  maxCostCurrency: string | null;
  nextRunAt: string | null;
  lastRunAt: string | null;
}

interface OccurrenceRun {
  id: string;
  scheduledFor: string;
  state: string;
  runId: string | null;
  chatId?: string | null;
  error: string | null;
}

const CRON_PRESETS = [
  { label: "Every 15 minutes", value: "*/15 * * * *" },
  { label: "Hourly", value: "0 * * * *" },
  { label: "Daily at 09:00", value: "0 9 * * *" },
  { label: "Weekly (Monday 09:00)", value: "0 9 * * 1" },
  { label: "Custom…", value: "" },
] as const;

function formatWhen(iso: string | null): string {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  } catch {
    return iso;
  }
}

/** Settings → Automations: a first-class workspace for recurring AI tasks.
 * Create (prompt + cron + timezone + budgets), enable/disable/pause, run
 * history per schedule. Execution limits mirror the backend: per-occurrence
 * model-call and cost budgets; no shell execution exists anywhere in this
 * path. */
export function Automations({ onError, onOpenChat }: { onError: (msg: string | null) => void; onOpenChat?: (chatId: string) => void }) {
  const [schedules, setSchedules] = useState<Schedule[] | null>(null);
  const [historyFor, setHistoryFor] = useState<string | null>(null);
  const [history, setHistory] = useState<OccurrenceRun[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const loadSeq = useRef(0);

  // Create form state.
  const [name, setName] = useState("");
  const [preset, setPreset] = useState<string>("0 9 * * *");
  const [customCron, setCustomCron] = useState("");
  const [timezone, setTimezone] = useState(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  const [prompt, setPrompt] = useState("");
  const [maxModelCalls, setMaxModelCalls] = useState("10");
  const [maxCostAmount, setMaxCostAmount] = useState("");
  // Currency of the cost cap. Empty = no currency — valid only when the cap
  // itself is empty. Dispatch refuses a cap without one (unlike currencies
  // cannot be aggregated), so the form derives the default from the selected
  // model's pricing currency and never silently assumes USD.
  const [maxCostCurrency, setMaxCostCurrency] = useState("");
  const [overlapPolicy, setOverlapPolicy] = useState<"skip" | "allow">("skip");
  /** Original workScope of the schedule being edited (form doesn't expose it). */
  const editWorkScopeRef = useRef("chat");
  // Destination binding (REQUIRED — a schedule without a model can never
  // execute; enforced in the form before submit).
  const [models, setModels] = useState<Array<{ id: string; label: string }>>([]);
  /** Pricing currency per model ref (from the catalog's pricing_json), used
   * to default the cost-cap currency. No pricing = no default; the user
   * must pick one explicitly — USD is never assumed. */
  const [modelCurrencies, setModelCurrencies] = useState<Record<string, string>>({});
  /** True while the cap currency was derived from the model's pricing (not
   * chosen by the user) — such a default is recomputed when the model
   * changes. An explicit user selection clears it. */
  const [autoCurrency, setAutoCurrency] = useState(true);
  const [modelRefId, setModelRefId] = useState("");
  /** True while the cap currency was derived from the model's pricing (not
   * chosen by the user and not loaded from a saved schedule) — such a
   * default is recomputed when the model changes. An explicit user
   * selection or an edit-form prefill clears it. */
  const [autoCurrency, setAutoCurrency] = useState(true);

  const load = async () => {
    const seq = ++loadSeq.current;
    try {
      const [res, catalog] = await Promise.all([
        api.listAutomations(),
        api.listModels().catch(() => ({ models: [] as Array<Record<string, unknown>> })),
      ]);
      if (seq !== loadSeq.current) return;
      setSchedules(res.schedules as unknown as Schedule[]);
      const rows = (catalog.models ?? []) as unknown as Array<{ id?: string; connection_id?: string; model_id?: string; connection_name?: string; pricing_json?: string | null }>;
      // Label shows the connection too: bare model ids collide across
      // connections (the same model frequently exists on several).
      setModels(
        rows
          .filter((m) => m.id && m.connection_id && m.model_id)
          .map((m) => ({ id: m.id!, label: m.connection_name ? `${m.model_id} — ${m.connection_name}` : `${m.model_id}` })),
      );
      // Derive the cap currency default per model ref from its declared
      // pricing (never silently assume USD; no pricing = no default).
      const currencies: Record<string, string> = {};
      for (const m of rows) {
        if (!m.id || m.pricing_json == null) continue;
        try {
          const parsed = JSON.parse(m.pricing_json) as { currency?: unknown };
          if (typeof parsed.currency === "string" && /^[A-Za-z]{3}$/.test(parsed.currency)) {
            currencies[m.id] = parsed.currency.toUpperCase();
          }
        } catch {
          /* unparsable pricing = no default currency for that model */
        }
      }
      setModelCurrencies(currencies);
      onError(null);
    } catch {
      if (seq !== loadSeq.current) return;
      onError("Could not load automations. Check your connection and retry.");
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const setError = (msg: string) => setMessage(msg);

  const loadHistory = async (id: string) => {
    if (historyFor === id) {
      setHistoryFor(null);
      setHistory(null);
      return;
    }
    setHistoryFor(id);
    setHistory(null);
    try {
      const res = await api.automationHistory(id);
      setHistory(res.runs as unknown as OccurrenceRun[]);
    } catch {
      setError("Could not load run history.");
    }
  };


  const create = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const cron = preset === "" ? customCron.trim() : preset;
      if (maxCostAmount.trim() !== "" && maxCostCurrency.trim() === "") {
        setError("A cost cap needs a currency (the selected model's pricing currency is preselected when known).");
        setBusy(false);
        return;
      }
      await api.createAutomation({
        name: name.trim(),
        cron,
        timezone,
        frozenInput: { text: prompt.trim(), workScope: "chat", connectionId: null, modelId: null, modelRefId },
        overlapPolicy,
        maxModelCalls: maxModelCalls.trim() === "" ? null : Number(maxModelCalls),
        maxCostAmount: maxCostAmount.trim() === "" ? null : Number(maxCostAmount),
        maxCostCurrency: maxCostAmount.trim() === "" ? null : maxCostCurrency.trim().toUpperCase(),
      });
      setMessage("Automation created.");
      setMaxCostAmount("");
      setMaxCostCurrency("");
      // Reset the provenance flag too: the next form open must start as a
      // pricing-derived default, not inherit this session's pin.
      setAutoCurrency(true);
      setCreating(false);
      setName("");
      setPrompt("");
      await load();
    } catch (err) {
      const detail = err instanceof Error ? err.message : "";
      setError(detail.includes("Cron") || detail.includes("timezone") ? detail : "Could not create the automation. Check your connection and retry.");
    } finally {
      setBusy(false);
    }
  };

  const runNow = async (s: Schedule) => {
    setBusy(true);
    setMessage(null);
    try {
      await api.runAutomationNow(s.id);
      setMessage(`Run queued for "${s.name}". Check History in a moment.`);
      await load();
    } catch {
      setError("Could not queue the run.");
    } finally {
      setBusy(false);
    }
  };

  /** Currency options for the cap: the selected model's pricing currency
   * first (the honest default), then any currency already in use by the
   * owner's schedules — never an assumed fiat list. */
  /** A cap needs a currency to dispatch, so the option list can never be
   * empty while a cap is entered: model pricing currency + currencies in
   * use by the owner's schedules + the current selection. Only when none
   * of those exist does the select fall back to a manual entry prompt —
   * and the form surfaces that the model has unknown pricing instead of
   * presenting an impossible choice. */
  const currencyOptions: string[] = (() => {
    const set = new Set<string>();
    const selected = modelCurrencies[modelRefId];
    if (selected) set.add(selected);
    for (const s of schedules ?? []) {
      if (s.maxCostCurrency) set.add(s.maxCostCurrency);
    }
    if (maxCostCurrency) set.add(maxCostCurrency);
    return [...set].sort();
  })();

  const startEdit = async (s: Schedule) => {
    setBusy(true);
    try {
      const res = await api.getAutomation(s.id);
      const cfg = (res.schedule as { config?: { text?: string; modelRefId?: string | null; workScope?: string } }).config ?? {};
      editWorkScopeRef.current = cfg.workScope ?? "chat";
      setEditingId(s.id);
      setName(s.name);
      setPrompt(cfg.text ?? "");
      setModelRefId(cfg.modelRefId ?? "");
      // Pre-fill every editable field — an edit form that silently resets
      // cron/timezone/budget on save is worse than no form.
      // Derive from CRON_PRESETS — the hardcoded copy drifted (it listed a
      // monthly option absent from the select), so a monthly schedule's
      // value had no <option> and the browser snapped the select to
      // option 0, silently converting "monthly" to "every 15 minutes"
      // on save.
      const knownPresets: string[] = CRON_PRESETS.filter((p) => p.value !== "").map((p) => p.value);
      if (knownPresets.includes(s.cron)) {
        setPreset(s.cron);
        setCustomCron("");
      } else {
        setPreset("");
        setCustomCron(s.cron);
      }
      setTimezone(s.timezone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"));
      setMaxModelCalls(s.maxModelCalls != null ? String(s.maxModelCalls) : "");
      setMaxCostAmount(s.maxCostAmount != null ? String(s.maxCostAmount) : "");
      setMaxCostCurrency(s.maxCostCurrency ?? "");
      // A saved schedule's currency is an explicit past choice, not a
      // pricing-derived default: switching models in the edit form must
      // not overwrite it.
      setAutoCurrency(s.maxCostCurrency == null);
      setOverlapPolicy((s.overlapPolicy as "skip" | "allow") ?? "skip");
      setEditing(true);
      setCreating(false);
    } catch {
      setError("Could not load the automation for editing.");
    } finally {
      setBusy(false);
    }
  };

  const saveEdit = async () => {
    if (!editingId) return;
    setBusy(true);
    try {
      const cron = preset === "" ? customCron.trim() : preset;
      if (maxCostAmount.trim() !== "" && maxCostCurrency.trim() === "") {
        setError("A cost cap needs a currency; the schedule cannot dispatch without one.");
        setBusy(false);
        return;
      }
      await api.updateAutomation(editingId, {
        name: name.trim(),
        cron,
        timezone,
        overlapPolicy,
        maxModelCalls: maxModelCalls.trim() === "" ? null : Number(maxModelCalls),
        maxCostAmount: maxCostAmount.trim() === "" ? null : Number(maxCostAmount),
        maxCostCurrency: maxCostAmount.trim() === "" ? null : maxCostCurrency.trim().toUpperCase(),
        // Preserve the schedule's original scope — edit changes the prompt/
        // schedule, not the run mode (which the form does not expose).
        frozenInput: { text: prompt.trim(), workScope: editWorkScopeRef.current, connectionId: null, modelId: null, modelRefId },
      });
      setMessage("Automation updated.");
      setEditing(false);
      setEditingId(null);
      setName("");
      setPrompt("");
      setModelRefId("");
      setMaxCostAmount("");
      setMaxCostCurrency("");
      setAutoCurrency(true);
      await load();
    } catch {
      setError("Could not update the automation.");
    } finally {
      setBusy(false);
    }
  };

  const cancelEdit = () => {
    setEditing(false);
    setEditingId(null);
    setName("");
    setPrompt("");
    setModelRefId("");
    setMaxCostAmount("");
    setMaxCostCurrency("");
    setAutoCurrency(true);
    setPreset("0 9 * * *");
    setCustomCron("");
  };

  const toggle = async (s: Schedule) => {
    setBusy(true);
    try {
      await api.updateAutomation(s.id, { enabled: !s.enabled });
      await load();
    } catch {
      setError("Could not update the automation.");
    } finally {
      setBusy(false);
    }
  };

  const remove = async (s: Schedule) => {
    setBusy(true);
    try {
      await api.deleteAutomation(s.id);
      await load();
    } catch {
      setError("Could not delete the automation.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <h3>Automations</h3>
      <p style={{ fontSize: 13, color: "var(--text-muted)" }}>
        Recurring AI tasks on a cron schedule. Each run executes as a normal durable run with the budgets you set —
        model-call cap, cost cap, wall-clock cap — and never touches the shell. Missed occurrences during downtime are
        caught up (bounded) and any beyond the bound are recorded honestly as skipped.
      </p>
      {message && <p role={message.includes("Could not") ? "alert" : "status"} style={{ fontSize: 13 }}>{message}</p>}
      {schedules === null ? (
        <p role="status">Loading…</p>
      ) : (
        <>
          <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8 }}>
            <button type="button" className="primary" onClick={() => { setCreating((v) => !v); if (editing) cancelEdit(); }}>
              {creating ? "Cancel" : "New automation"}
            </button>
            {editing && <span style={{ fontSize: 13 }}>Editing — change the prompt/name, then Save.</span>}
          </div>
          {(creating || editing) && (
            <div style={{ border: "1px solid var(--border)", borderRadius: 6, padding: 12, marginBottom: 12, display: "grid", gap: 8 }}>
              <label htmlFor="automation-name">Name
                <input id="automation-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={200} style={{ width: "100%" }} placeholder="Weekly repo review" />
              </label>
              <label>Schedule
                <select value={preset} onChange={(e) => setPreset(e.target.value)} style={{ width: "100%" }}>
                  {CRON_PRESETS.map((p) => <option key={p.label} value={p.value}>{p.label}</option>)}
                </select>
              </label>
              {preset === "" && (
                <label>Cron expression (minute hour day month weekday)
                  <input value={customCron} onChange={(e) => setCustomCron(e.target.value)} placeholder="30 2 * * *" style={{ width: "100%" }} />
                </label>
              )}
              <label>Timezone
                <input value={timezone} onChange={(e) => setTimezone(e.target.value)} style={{ width: "100%" }} />
              </label>
              <label htmlFor="automation-model">Model (required)
                <select
                  id="automation-model"
                  value={modelRefId}
                  onChange={(e) => {
                    setModelRefId(e.target.value);
                    // The cap currency follows the model's pricing ONLY while
                    // it is still a pricing-derived default (autoCurrency). A
                    // saved currency loaded by startEdit or an explicit user
                    // selection must never be overwritten by a model change.
                    const next = e.target.value;
                    if (autoCurrency) {
                      setMaxCostCurrency(modelCurrencies[next] ?? "");
                    }
                  }}
                  style={{ width: "100%" }}
                >
                  <option value="">Choose a model…</option>
                  {models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
                </select>
              </label>
              <label htmlFor="automation-prompt">Prompt (executed each occurrence)
                <textarea id="automation-prompt" value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={3} maxLength={100_000} style={{ width: "100%" }} placeholder="Summarize new commits and flag risky changes…" />
              </label>
              <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
                <label>Max model calls
                  <input type="number" min={1} value={maxModelCalls} onChange={(e) => setMaxModelCalls(e.target.value)} style={{ width: 90 }} />
                </label>
                <label>Max cost (subunits)
                  <input
                    type="number"
                    min={0}
                    value={maxCostAmount}
                    onChange={(e) => {
                      setMaxCostAmount(e.target.value);
                      // Clearing the cap clears the currency with it: a stale
                      // currency without an amount must not survive the edit.
                      if (e.target.value.trim() === "") setMaxCostCurrency("");
                    }}
                    style={{ width: 110 }}
                    placeholder="no cap"
                  />
                </label>
                <label>Cap currency
                  <select
                    value={maxCostCurrency}
                    onChange={(e) => {
                      const v = e.target.value;
                      // An explicit selection (or a manual entry) is no longer
                      // a pricing-derived default: model changes must not
                      // overwrite it.
                      setAutoCurrency(false);
                      if (v === "__manual__") {
                        const code = window.prompt("3-letter ISO 4217 currency code (e.g. USD):");
                        if (code && /^[A-Za-z]{3}$/.test(code.trim())) {
                          setMaxCostCurrency(code.trim().toUpperCase());
                        }
                        return;
                      }
                      setMaxCostCurrency(v);
                    }}
                    style={{ width: 90 }}
                    disabled={maxCostAmount.trim() === ""}
                  >
                    <option value="">{maxCostAmount.trim() === "" ? "no cap" : "choose…"}</option>
                    {maxCostAmount.trim() !== "" && maxCostCurrency.trim() !== "" && !currencyOptions.includes(maxCostCurrency) && (
                      <option value={maxCostCurrency}>{maxCostCurrency}</option>
                    )}
                    {currencyOptions.map((c) => <option key={c} value={c}>{c}</option>)}
                    {/* Always available while a cap is entered: the model may
                        have unknown pricing and the user must never be trapped
                        on another schedule's currency. */}
                    {maxCostAmount.trim() !== "" && (
                      <option value="__manual__">enter code…</option>
                    )}
                  </select>
                  {maxCostAmount.trim() !== "" && currencyOptions.length === 0 && (
                    <span style={{ display: "block", fontSize: 12, color: "var(--muted, #888)" }}>
                      Model has no pricing currency on record — set the model's pricing or enter a 3-letter code manually.
                    </span>
                  )}
                </label>
                <label>Overlap
                  <select value={overlapPolicy} onChange={(e) => setOverlapPolicy(e.target.value as "skip" | "allow")}>
                    <option value="skip">Skip if previous still running</option>
                    <option value="allow">Allow overlapping runs</option>
                  </select>
                </label>
              </div>
              <p style={{ fontSize: 12, color: "var(--text-muted)" }}>
                Spending is bounded by the per-schedule monetary cap below (enforced at model dispatch, holds
                included) and by the owner-wide daily/weekly/monthly caps (Usage tab).
              </p>
              <div>
                {editing ? (
                  <>
                    <button type="button" className="primary" onClick={() => void saveEdit()} disabled={busy || name.trim() === "" || prompt.trim() === "" || modelRefId === ""}>
                      {busy ? "Saving…" : "Save changes"}
                    </button>{" "}
                    <button type="button" onClick={cancelEdit} disabled={busy}>Cancel</button>
                  </>
                ) : (
                  <button type="button" className="primary" onClick={() => void create()} disabled={busy || name.trim() === "" || prompt.trim() === "" || modelRefId === "" || (preset === "" && customCron.trim() === "")}>
                    {busy ? "Creating…" : "Create automation"}
                  </button>
                )}
              </div>
            </div>
          )}
          {schedules.length === 0 && !creating && <p>No automations yet. Create one to run a prompt on a schedule.</p>}
          {schedules.map((s) => (
            <div key={s.id} style={{ border: "1px solid var(--border)", borderRadius: 6, padding: 10, marginBottom: 8 }}>
              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <strong>{s.name}</strong>
                <span style={{ fontSize: 12, color: "var(--text-muted)" }}>{s.cron} · {s.timezone}</span>
                <span style={{ fontSize: 12, color: s.enabled ? "var(--success, green)" : "var(--text-muted)" }}>{s.enabled ? "enabled" : "paused"}</span>
                <div style={{ flex: 1 }} />
                <button type="button" onClick={() => void runNow(s)} disabled={busy} aria-label={`Run now ${s.name}`}>Run now</button>
                <button type="button" onClick={() => { setCreating(false); void startEdit(s); }} disabled={busy} aria-label={`Edit ${s.name}`}>Edit</button>
                <button type="button" onClick={() => void toggle(s)} disabled={busy} aria-label={`${s.enabled ? "Pause" : "Resume"} ${s.name}`}>{s.enabled ? "Pause" : "Resume"}</button>
                <button type="button" onClick={() => void loadHistory(s.id)} aria-label={`${historyFor === s.id ? "Hide history" : "History"} ${s.name}`}>{historyFor === s.id ? "Hide history" : "History"}</button>
                <button type="button" onClick={() => void remove(s)} disabled={busy} aria-label={`Delete ${s.name}`}>Delete</button>
              </div>
              <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 4 }}>
                Next: {formatWhen(s.nextRunAt)} · Last: {formatWhen(s.lastRunAt)}
                {s.maxModelCalls != null && <> · ≤{s.maxModelCalls} calls</>}
                {s.maxCostAmount != null && <> · ≤{s.maxCostAmount} {s.maxCostCurrency} subunits</>}
                {s.expireAt && <> · expires {formatWhen(s.expireAt)}</>}
              </div>
              {historyFor === s.id && (
                <div style={{ marginTop: 6, fontSize: 12 }}>
                  {history === null && <p role="status">Loading history…</p>}
                  {history?.length === 0 && <p>No occurrences yet.</p>}
                  {history?.map((h) => (
                    <div key={h.id} style={{ display: "flex", gap: 8 }}>
                      <span>{formatWhen(h.scheduledFor)}</span>
                      <span style={{ color: h.state === "completed" ? "var(--success, green)" : h.state === "missed" || h.state === "failed" ? "var(--warning, orange)" : "inherit" }}>{h.state}</span>
                      {h.error && <span title={h.error}>{h.error.slice(0, 60)}</span>}
                      {h.chatId && (
                        <button type="button" style={{ fontSize: 12 }} onClick={() => onOpenChat?.(h.chatId!)} aria-label="Open chat">
                          Open chat
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </>
      )}
    </div>
  );
}
