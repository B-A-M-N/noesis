import { useEffect, useState } from "react";
import { api } from "../../api.js";

interface SourceRow {
  id: string;
  title?: string;
  kind?: string;
  createdAt?: string;
  versions?: Array<{ id: string; extraction_status?: string; truncated?: number; observed_at?: string }>;
}

/** Settings → Sources: list every uploaded source with refresh and delete.
 * Backend routes existed (GET /sources, POST /sources/:id/refresh,
 * DELETE /sources/:id) but no UI surfaced them. */
export function Sources({ onError }: { onError: (msg: string | null) => void }) {
  const [sources, setSources] = useState<SourceRow[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try {
      const res = await api.listSources();
      // Enrich each source with its version list lazily — the list endpoint
      // returns rows without versions; per-source detail fills them.
      const rows = res.sources as unknown as SourceRow[];
      setSources(rows);
      setError(null);
    } catch {
      setError("Could not load sources.");
      onError("Could not load sources.");
    }
  };

  useEffect(() => { void load(); }, []);

  const refresh = async (s: SourceRow) => {
    setBusyId(s.id);
    setStatus(null);
    try {
      const res = await api.refreshSource(s.id);
      // changedFiles is a string[] of changed paths.
      const changedCount = res.changedFiles.length;
      setStatus(
        res.changed
          ? `Refreshed "${s.title ?? s.id}": ${changedCount} file(s) changed${changedCount > 0 ? ` — ${res.changedFiles.slice(0, 5).join(", ")}${changedCount > 5 ? ", …" : ""}` : ""}.`
          : `Refreshed "${s.title ?? s.id}": unchanged.`,
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Refresh failed.");
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (s: SourceRow) => {
    if (!window.confirm(`Delete source "${s.title ?? s.id}"? Chats keep their history but lose this material.`)) return;
    setBusyId(s.id);
    try {
      await api.deleteSource(s.id);
      await load();
    } catch {
      setError("Delete failed.");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div>
      <h3>Sources</h3>
      <p style={{ fontSize: 13, color: "var(--text-muted)" }}>
        Uploaded documents, text snippets and archives available to chats. Refresh re-reads the origin (per-file change report shown); delete removes the material permanently.
      </p>
      {status && <p role="status" style={{ fontSize: 13 }}>{status}</p>}
      {error && <div className="error-banner" role="alert">{error}</div>}
      {sources === null && <p role="status">Loading…</p>}
      {sources?.length === 0 && <p>No sources uploaded yet.</p>}
      {sources?.map((s) => (
        <div key={s.id} style={{ border: "1px solid var(--border)", borderRadius: 6, padding: 10, marginBottom: 8, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <div style={{ flex: 1, minWidth: 200 }}>
            <strong style={{ fontSize: 13 }}>{s.title ?? s.id}</strong>
            <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
              {/* listScopedSources returns snake_case created_at. */}
              {s.kind ?? "text"} · uploaded {(() => {
                const raw = (s as unknown as Record<string, unknown>)["created_at"] ?? s.createdAt;
                return raw ? new Date(String(raw)).toLocaleDateString() : "unknown";
              })()}
            </div>
          </div>
          <button type="button" onClick={() => void refresh(s)} disabled={busyId === s.id} aria-label={`Refresh ${s.title ?? s.id}`}>
            {busyId === s.id ? "…" : "Refresh"}
          </button>
          <button type="button" onClick={() => void remove(s)} disabled={busyId === s.id} aria-label={`Delete ${s.title ?? s.id}`}>
            Delete
          </button>
        </div>
      ))}
    </div>
  );
}
