import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "../api.js";

interface DocumentPanelProps {
  chatId: string | null;
  branchId: string | null;
  projectId: string | null;
  initialDocId?: string | null;
  onClose: () => void;
}

interface DocSection {
  id?: string;
  title: string;
  text: string;
}

interface DocRevision {
  id: string;
  revision: number;
  author: string;
  change_summary: string | null;
  sections_json: string;
  created_at: string;
}

export function DocumentPanel({
  chatId,
  branchId,
  projectId,
  initialDocId,
  onClose,
}: DocumentPanelProps) {
  const [docs, setDocs] = useState<Array<Record<string, unknown>>>([]);
  const [activeDoc, setActiveDoc] = useState<Record<string, unknown> | null>(null);
  const [revisions, setRevisions] = useState<DocRevision[]>([]);
  const [viewingRev, setViewingRev] = useState<number>(1);
  const [sections, setSections] = useState<DocSection[]>([]);
  const [changeSummary, setChangeSummary] = useState("");
  const [dirty, setDirty] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflictActual, setConflictActual] = useState<number | null>(null);

  const loadList = useCallback(async () => {
    try {
      const res = await api.listDocuments(
        chatId ? { chatId } : projectId ? { projectId } : {},
      );
      setDocs(res.documents);
    } catch (err) {
      setError(String(err));
    }
  }, [chatId, projectId]);

  const openDoc = useCallback(async (docId: string) => {
    try {
      const res = await api.getDocuments(docId);
      setActiveDoc(res.document);
      const revs = res.revisions as unknown as DocRevision[];
      setRevisions(revs);
      const latest = revs[revs.length - 1];
      if (latest) {
        setViewingRev(latest.revision);
        setSections(JSON.parse(latest.sections_json || "[]") as DocSection[]);
      } else {
        setViewingRev(1);
        setSections([]);
      }
      setDirty(false);
      setConflictActual(null);
      setError(null);
    } catch (err) {
      setError(String(err));
    }
  }, []);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (initialDocId) void openDoc(initialDocId);
  }, [initialDocId, openDoc]);

  const confirmDiscard = (action: string): boolean => {
    if (!dirty) return true;
    return window.confirm(`You have unsaved document changes. Discard them and ${action}?`);
  };

  const selectRevision = (revNum: number) => {
    if (revNum === viewingRev) return;
    if (!confirmDiscard(`view revision r${revNum}`)) return;
    const found = revisions.find((r) => r.revision === revNum);
    if (!found) return;
    setViewingRev(revNum);
    setSections(JSON.parse(found.sections_json || "[]") as DocSection[]);
    setDirty(false);
  };

  const saveRevision = async () => {
    if (!activeDoc) return;
    const docId = String(activeDoc["id"]);
    const baseRevision = Number(activeDoc["current_revision"] ?? 1);
    try {
      const res = await api.reviseDocument(docId, {
        baseRevision,
        author: "user",
        sections,
        changeSummary: changeSummary.trim() || "Manual edit",
      });
      setChangeSummary("");
      setStatusMsg(`Saved revision ${res.document.currentRevision}.`);
      setConflictActual(null);
      await openDoc(docId);
      await loadList();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const details = err.details as { actual?: number } | undefined;
        const actualRev = typeof details?.actual === "number" ? details.actual : baseRevision + 1;
        setConflictActual(actualRev);
        setError(`Revision conflict: latest is r${actualRev} (you edited from r${baseRevision}). Reload latest or save your edits as a copy.`);
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const saveAsCopy = async () => {
    if (!activeDoc) return;
    const targetChatId = chatId ?? String(activeDoc["chat_id"] ?? "");
    const targetBranchId = branchId ?? String(activeDoc["branch_id"] ?? "");
    if (!targetChatId || !targetBranchId) return;
    try {
      const res = await api.createDocument({
        chatId: targetChatId,
        branchId: targetBranchId,
        title: `${String(activeDoc["title"] ?? "Document")} (copy)`,
        format: String(activeDoc["format"] ?? "custom"),
        author: "user",
        sections,
      });
      setConflictActual(null);
      setError(null);
      setStatusMsg("Saved edits as a new copy.");
      await loadList();
      await openDoc(String(res.document["id"]));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const restoreRevision = async (targetRev: number) => {
    if (!activeDoc) return;
    const docId = String(activeDoc["id"]);
    const baseRevision = Number(activeDoc["current_revision"] ?? 1);
    try {
      const res = await api.restoreDocument(docId, targetRev, baseRevision, `Restored revision ${targetRev}`);
      setStatusMsg(`Restored revision ${targetRev} as revision ${res.document.currentRevision}.`);
      await openDoc(docId);
      await loadList();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const downloadExport = async (format: "markdown" | "json") => {
    if (!activeDoc) return;
    const docId = String(activeDoc["id"]);
    try {
      const { blob, filename } = await api.exportDocumentBlob(docId, format, viewingRev);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setStatusMsg(`Exported ${filename}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const createBlankDoc = async () => {
    if (!chatId || !branchId) return;
    try {
      const res = await api.createDocument({
        chatId,
        branchId,
        title: "Untitled document",
        format: "custom",
        author: "user",
        sections: [{ title: "Draft", text: "" }],
      });
      await loadList();
      await openDoc(String(res.document["id"]));
    } catch (err) {
      setError(String(err));
    }
  };

  const currentRev = Number(activeDoc?.["current_revision"] ?? 1);

  return (
    <aside className="side-panel" aria-label="Document workspace">
      <div className="side-panel-header">
        <strong>Documents {dirty ? "· unsaved" : ""}</strong>
        <button className="icon-btn" onClick={onClose} aria-label="Close document panel">
          ✕
        </button>
      </div>

      <div className="side-panel-body">
        {error && <div className="error-banner" role="alert">{error}</div>}
        {statusMsg && <div className="info-banner">{statusMsg}</div>}

        <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
          {chatId && branchId && (
            <button className="btn ghost" onClick={() => void createBlankDoc()}>
              + New document
            </button>
          )}
          {activeDoc && (
            <button className="btn ghost" onClick={() => setActiveDoc(null)}>
              All documents ({docs.length})
            </button>
          )}
        </div>

        {!activeDoc ? (
          <div>
            {docs.length === 0 ? (
              <p style={{ fontSize: 13, color: "var(--text-muted)" }}>
                No documents yet. Use &ldquo;Save as document&rdquo; on any assistant answer or click &ldquo;+ New document&rdquo;.
              </p>
            ) : (
              docs.map((d) => (
                <button
                  key={String(d["id"])}
                  className="chat-row"
                  style={{ width: "100%", textAlign: "left" }}
                  onClick={() => void openDoc(String(d["id"]))}
                >
                  <span className="chat-title">{String(d["title"])}</span>
                  <span style={{ fontSize: 11, color: "var(--text-muted)" }}>r{String(d["current_revision"])}</span>
                </button>
              ))
            )}
          </div>
        ) : (
          <div>
            <h3 style={{ fontSize: 15, margin: "0 0 8px" }}>{String(activeDoc["title"])}</h3>

            <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", marginBottom: 10 }}>
              <label style={{ fontSize: 12 }}>
                Revision:{" "}
                <select
                  aria-label="Document revision"
                  value={viewingRev}
                  onChange={(e) => selectRevision(Number(e.target.value))}
                >
                  {revisions.map((r) => (
                    <option key={r.id} value={r.revision}>
                      r{r.revision} ({r.author})
                    </option>
                  ))}
                </select>
              </label>
              {viewingRev !== currentRev && (
                <button className="btn ghost" onClick={() => void restoreRevision(viewingRev)}>
                  Restore r{viewingRev}
                </button>
              )}
              <button className="btn ghost" onClick={() => void downloadExport("markdown")}>
                Export MD
              </button>
              <button className="btn ghost" onClick={() => void downloadExport("json")}>
                Export JSON
              </button>
            </div>

            {sections.map((sec, idx) => (
              <div key={idx} className="field">
                <input
                  aria-label={`Section ${idx + 1} title`}
                  value={sec.title}
                  onChange={(e) => {
                    const next = sections.map((s, i) => (i === idx ? { ...s, title: e.target.value } : s));
                    setSections(next);
                    setDirty(true);
                  }}
                />
                <textarea
                  aria-label={`Section ${idx + 1} text`}
                  rows={6}
                  style={{ width: "100%", marginTop: 4 }}
                  value={sec.text}
                  onChange={(e) => {
                    const next = sections.map((s, i) => (i === idx ? { ...s, text: e.target.value } : s));
                    setSections(next);
                    setDirty(true);
                  }}
                />
              </div>
            ))}

            <div className="field">
              <input
                value={changeSummary}
                onChange={(e) => setChangeSummary(e.target.value)}
                placeholder="Change summary (optional)"
                aria-label="Change summary"
              />
            </div>

            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button className="btn primary" onClick={() => void saveRevision()}>
                Save revision
              </button>
              {conflictActual != null && (
                <>
                  <button className="btn ghost" onClick={() => void saveAsCopy()}>
                    Save as copy
                  </button>
                  <button
                    className="btn ghost"
                    onClick={() => {
                      if (!confirmDiscard(`reload latest revision (r${conflictActual})`)) return;
                      void openDoc(String(activeDoc["id"]));
                    }}
                  >
                    Reload latest (r{conflictActual})
                  </button>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
