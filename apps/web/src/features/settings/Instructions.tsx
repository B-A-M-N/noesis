import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../api.js";

interface InstructionsProps {
  onError: (msg: string | null) => void;
}

type PinRow = { id: string; scope: string; scope_id: string; text: string };
type PinScope = "project" | "chat" | "branch";
type ProjectRow = { id: string; name: string };
type ChatRow = { id: string; title: string };
type BranchRow = { id: string };

/**
 * Instructions & memory — persistent instructions (audit phase 2).
 *
 * Reads/writes the EXISTING stores: settings.personal_instructions,
 * projects.instructions, and the pins table (project/chat/branch). The
 * context assembler stays authoritative; this surface only edits what it
 * already consumes.
 */
export function Instructions({ onError }: InstructionsProps) {
  const [personal, setPersonal] = useState("");
  const [savedPersonal, setSavedPersonal] = useState("");
  const [personalLoading, setPersonalLoading] = useState(true);
  const [projects, setProjects] = useState<ProjectRow[]>([]);
  const [projectId, setProjectId] = useState<string>("");
  const [projectInstructions, setProjectInstructions] = useState("");
  const [savedProject, setSavedProject] = useState("");
  const [projectLoading, setProjectLoading] = useState(false);
  // Stale-response guard: only the response of the LATEST project request
  // may populate the editor. Without this, an out-of-order response for a
  // previously selected project can overwrite project B's editor with A's
  // instructions, and a subsequent save would write A's text into B.
  const projectRequestSeq = useRef(0);
  const [pins, setPins] = useState<PinRow[]>([]);
  const [pinScopeFilter, setPinScopeFilter] = useState<"all" | PinScope>("all");
  const [newPinText, setNewPinText] = useState("");
  const [newPinScope, setNewPinScope] = useState<PinScope>("project");
  const [newPinScopeId, setNewPinScopeId] = useState("");
  const [branchChatId, setBranchChatId] = useState("");
  const [chats, setChats] = useState<ChatRow[]>([]);
  const [branches, setBranches] = useState<BranchRow[]>([]);
  const [busy, setBusy] = useState(false);

  // Load the account-wide instructions on mount. Without this, the editor
  // starts blank and a save would silently overwrite existing instructions
  // the user never saw (P0 data-loss fix).
  useEffect(() => {
    let cancelled = false;
    setPersonalLoading(true);
    void (async () => {
      try {
        const res = await api.getSettings();
        if (cancelled) return;
        const raw = res.settings?.["personalInstructions"];
        const instr = typeof raw === "string" ? raw : "";
        setPersonal(instr);
        setSavedPersonal(instr);
        setPersonalLoading(false);
      } catch (err) {
        if (cancelled) return;
        // Preserve any existing value on load failure; the editor keeps the
        // (possibly stale) local state rather than presenting a blank field.
        setPersonalLoading(false);
        onError(String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [onError]);

  useEffect(() => {
    void (async () => {
      try {
        // Chats load on mount too so pin target names resolve in "All scopes"
        // immediately instead of only when the create form opens.
        const [projRes, chatRes] = await Promise.all([
          api.listProjects(),
          api.listChats(),
        ]);
        setProjects(projRes.projects as ProjectRow[]);
        setChats(chatRes.chats as ChatRow[]);
      } catch (err) {
        onError(String(err));
      }
    })();
  }, [onError]);

  useEffect(() => {
    if (!projectId) {
      setProjectInstructions("");
      setSavedProject("");
      setProjectLoading(false);
      return;
    }
    const seq = ++projectRequestSeq.current;
    setProjectInstructions("");
    setSavedProject("");
    setProjectLoading(true);
    void (async () => {
      try {
        const p = await api.getProject(projectId);
        if (seq !== projectRequestSeq.current) return; // stale response
        const instr = String((p.project as Record<string, unknown>)?.["instructions"] ?? "");
        setProjectInstructions(instr);
        setSavedProject(instr);
        setProjectLoading(false);
      } catch (err) {
        if (seq !== projectRequestSeq.current) return;
        setProjectLoading(false);
        onError(String(err));
      }
    })();
  }, [projectId, onError]);

  // One server-side scoped listing per filter — no per-resource N+1 loop.
  // Server contract: ?scope=<project|chat|branch> lists that scope (bounded
  // to the most recent 100); no param lists the most recent 100 across all
  // scopes. This is deliberately a bounded recent view, not full pagination.
  const loadPins = useCallback(async () => {
    try {
      const res = await api.listAllPins(
        pinScopeFilter === "all" ? undefined : pinScopeFilter,
      );
      setPins(res.pins as PinRow[]);
    } catch (err) {
      onError(String(err));
    }
  }, [pinScopeFilter, onError]);

  useEffect(() => {
    void loadPins();
  }, [loadPins]);

  // Resource selectors: chats for chat/branch pin targets.
  useEffect(() => {
    if (newPinScope === "project" || chats.length > 0) return;
    void (async () => {
      try {
        const res = await api.listChats();
        setChats(res.chats as ChatRow[]);
      } catch (err) {
        onError(String(err));
      }
    })();
  }, [newPinScope, chats.length, onError]);

  const loadBranches = async (chatId: string) => {
    try {
      const res = await api.getChat(chatId);
      setBranches(res.branches as BranchRow[]);
    } catch (err) {
      onError(String(err));
    }
  };

  const savePersonal = async () => {
    setBusy(true);
    try {
      await api.updateSettings({ personalInstructions: personal });
      setSavedPersonal(personal);
      onError(null);
    } catch (err) {
      onError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const saveProject = async () => {
    // Capture the target explicitly: the editor state must never be saved
    // into a project other than the one selected when Save was pressed.
    const target = projectId;
    if (!target || projectLoading) return;
    setBusy(true);
    try {
      await api.updateProject(target, { instructions: projectInstructions });
      if (projectId === target) setSavedProject(projectInstructions);
      onError(null);
    } catch (err) {
      onError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const addPin = async () => {
    if (!newPinText.trim() || !newPinScopeId.trim()) return;
    try {
      await api.createPin(newPinScope, newPinScopeId.trim(), newPinText.trim());
      setNewPinText("");
      await loadPins();
      onError(null);
    } catch (err) {
      onError(String(err));
    }
  };

  const deletePin = async (id: string) => {
    try {
      await api.deletePin(id);
      await loadPins();
      onError(null);
    } catch (err) {
      // Surfaced: a failed delete previously rejected unhandled.
      onError(String(err));
    }
  };

  const dirtyPersonal = personal !== savedPersonal;
  const dirtyProject = projectInstructions !== savedProject;
  const scopeTargets: Array<{ id: string; label: string }> =
    newPinScope === "project"
      ? projects.map((p) => ({ id: p.id, label: p.name }))
      : newPinScope === "chat"
        ? chats.map((c) => ({ id: c.id, label: c.title || c.id }))
        : branches.map((b) => ({ id: b.id, label: b.id }));

  const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? id;
  const chatName = (id: string) => chats.find((c) => c.id === id)?.title || id;

  return (
    <div>
      <h2 style={{ margin: "0 0 4px" }}>Instructions</h2>
      <p style={{ marginTop: 0, color: "var(--text-muted)", fontSize: 13 }}>
        Rules and preferences automatically carried into conversations according to their scope. The context assembler
        applies owner instructions, project instructions, then pins (project → chat → branch).
      </p>

      <section style={{ marginBottom: 24 }}>
        <h3 style={{ fontSize: 14, marginBottom: 4 }}>
          Your instructions <span className="scope-badge">always applied · account-wide, including temporary chats</span>
        </h3>
        <textarea
          value={personal}
          onChange={(e) => setPersonal(e.target.value)}
          rows={5}
          maxLength={50_000}
          aria-label="Personal instructions"
          disabled={personalLoading}
          style={{ width: "100%", boxSizing: "border-box" }}
          placeholder={personalLoading ? "Loading instructions…" : "e.g. Be direct and evidence-based. Explain uncertainty. Avoid unnecessary dependencies."}
        />
        {personalLoading ? (
          <p style={{ color: "var(--text-muted)", fontSize: 13, margin: "6px 0 0" }}>Loading your instructions…</p>
        ) : dirtyPersonal && (
          <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
            <button className="btn primary" disabled={busy} onClick={() => void savePersonal()}>
              {busy ? "Saving…" : "Save instructions"}
            </button>
            <button className="btn" onClick={() => setPersonal(savedPersonal)}>Cancel</button>
          </div>
        )}
      </section>

      <section style={{ marginBottom: 24 }}>
        <h3 style={{ fontSize: 14, marginBottom: 4 }}>
          Project instructions <span className="scope-badge">applied to every conversation in the selected project</span>
        </h3>
        <select
          value={projectId}
          onChange={(e) => { if (!busy) setProjectId(e.target.value); }}
          aria-label="Project"
          disabled={busy}
          style={{ marginBottom: 6 }}
        >
          <option value="">Select a project…</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </select>
        {projectId && (
          <>
            <textarea
              value={projectInstructions}
              onChange={(e) => setProjectInstructions(e.target.value)}
              rows={4}
              disabled={projectLoading || busy}
              aria-label="Project instructions"
              style={{ width: "100%", boxSizing: "border-box" }}
              placeholder={projectLoading ? "Loading…" : "Applies to all chats in this project. Does not change your account-wide instructions."}
            />
            {dirtyProject && !projectLoading && (
              <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                <button className="btn primary" disabled={busy} onClick={() => void saveProject()}>
                  {busy ? "Saving…" : "Save project instructions"}
                </button>
                <button className="btn" onClick={() => setProjectInstructions(savedProject)}>Cancel</button>
              </div>
            )}
          </>
        )}
      </section>

      <section>
        <h3 style={{ fontSize: 14, marginBottom: 4 }}>
          Conversation pins <span className="scope-badge">scoped constraints — project, chat or branch</span>
        </h3>
        <div style={{ display: "flex", gap: 6, marginBottom: 8, flexWrap: "wrap", alignItems: "center" }}>
          <select
            value={newPinScope}
            onChange={(e) => {
              const scope = e.target.value as PinScope;
              setNewPinScope(scope);
              setNewPinScopeId("");
              setBranchChatId("");
              setBranches([]);
            }}
            aria-label="Pin scope"
          >
            <option value="project">Project</option>
            <option value="chat">Chat</option>
            <option value="branch">Branch</option>
          </select>
          {newPinScope !== "branch" && (
            <select
              value={newPinScopeId}
              onChange={(e) => {
                setNewPinScopeId(e.target.value);
                if (newPinScope === "chat") setBranches([]);
              }}
              aria-label="Pin target"
              style={{ minWidth: 220 }}
            >
              <option value="">Select {newPinScope}…</option>
              {scopeTargets.map((t) => (
                <option key={t.id} value={t.id}>{t.label}</option>
              ))}
            </select>
          )}
          {newPinScope === "branch" && (
            <>
              {/* Branch targets need their chat chosen first: two-step selector
                  so branch pin creation is reachable without hidden workarounds. */}
              <select
                value={branchChatId}
                onChange={(e) => {
                  setBranchChatId(e.target.value);
                  setNewPinScopeId("");
                  setBranches([]);
                  if (e.target.value) void loadBranches(e.target.value);
                }}
                aria-label="Branch pin chat"
                style={{ minWidth: 200 }}
              >
                <option value="">Select chat…</option>
                {chats.map((c) => (
                  <option key={c.id} value={c.id}>{c.title || c.id}</option>
                ))}
              </select>
              <select
                value={newPinScopeId}
                onChange={(e) => setNewPinScopeId(e.target.value)}
                aria-label="Pin branch target"
                style={{ minWidth: 220 }}
                disabled={!branchChatId}
              >
                <option value="">{branchChatId ? "Select branch…" : "Select a chat first…"}</option>
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>{b.id}</option>
                ))}
              </select>
            </>
          )}
          <input
            value={newPinText}
            onChange={(e) => setNewPinText(e.target.value)}
            placeholder="Pin text…"
            aria-label="Pin text"
            style={{ flex: 1, minWidth: 160 }}
          />
          <button className="btn primary" disabled={!newPinText.trim() || !newPinScopeId.trim()} onClick={() => void addPin()}>
            Add pin
          </button>
        </div>
        <div style={{ marginBottom: 8 }}>
          <select value={pinScopeFilter} onChange={(e) => setPinScopeFilter(e.target.value as typeof pinScopeFilter)} aria-label="Filter pins by scope">
            <option value="all">All scopes</option>
            <option value="project">Project pins</option>
            <option value="chat">Chat pins</option>
            <option value="branch">Branch pins</option>
          </select>
        </div>
        {pins.map((pin) => (
          <PinRowView
            key={pin.id}
            pin={pin}
            targetName={
              pin.scope === "project" ? projectName(pin.scope_id)
              : pin.scope === "chat" ? chatName(pin.scope_id)
              : pin.scope_id
            }
            onReload={loadPins}
            onError={onError}
            onDelete={deletePin}
          />
        ))}
        {pins.length === 0 && (
          <p style={{ color: "var(--text-muted)", fontSize: 13 }}>No pins in this view.</p>
        )}
      </section>
    </div>
  );
}

function PinRowView({ pin, targetName, onReload, onError, onDelete }: {
  pin: PinRow;
  targetName: string;
  onReload: () => Promise<void>;
  onError: (m: string | null) => void;
  onDelete: (id: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(pin.text);
  const [busy, setBusy] = useState(false);

  const startEdit = () => {
    // Sync from props so entering edit mode reflects the row's current text,
    // not a stale value from a previous edit attempt.
    setText(pin.text);
    setEditing(true);
  };

  const save = async () => {
    setBusy(true);
    try {
      await api.updatePin(pin.id, text.trim());
      setEditing(false);
      await onReload();
      onError(null);
    } catch (err) {
      onError(String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel-list-row" style={{ marginBottom: 6 }}>
      <span className="scope-badge" style={{ marginRight: 8 }}>{pin.scope}</span>
      {editing ? (
        <>
          <input value={text} onChange={(e) => setText(e.target.value)} aria-label={`Edit pin ${pin.id}`} style={{ flex: 1 }} />
          <button className="btn primary" onClick={() => void save()} disabled={busy || !text.trim()}>
            {busy ? "Saving…" : "Save"}
          </button>
          <button className="btn" onClick={() => { setEditing(false); setText(pin.text); }}>Cancel</button>
        </>
      ) : (
        <>
          <span style={{ fontSize: 13, flex: 1 }}>{pin.text}</span>
          <span style={{ fontSize: 12, color: "var(--text-muted)", marginRight: 8 }}>{targetName}</span>
          <button className="icon-btn" aria-label={`Edit pin: ${pin.text.slice(0, 40)}`} onClick={startEdit}>✎</button>
          <button
            className="icon-btn"
            aria-label={`Delete pin: ${pin.text.slice(0, 40)}`}
            onClick={() => void onDelete(pin.id)}
          >
            ✕
          </button>
        </>
      )}
    </div>
  );
}
