import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export interface PickerFile {
  id: string;
  title: string;
  kind: string;
  locator: string;
  byteSize: number;
  extractionStatus: string;
  versionId: string;
  contentHash: string;
}

interface FilePickerProps {
  files: PickerFile[];
  /** Current selection (source IDs); controlled so project scope and turn scope stay distinct. */
  selectedIds: Set<string>;
  onToggle: (id: string) => void;
  onClose: () => void;
  scopeLabel: string;
  /** Optional content preview resolver; bounded text only. */
  preview?: (file: PickerFile) => Promise<string>;
}

function formatSize(bytes: number): string {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

const PREVIEW_LIMIT = 500;

/**
 * Shared file picker used by the composer's attachment menu and project file
 * selection. One component, one selection contract: sorting and filtering
 * never reorder or drop checked IDs; the scope label names what select-all
 * covers.
 */
export function FilePicker({ files, selectedIds, onToggle, onClose, scopeLabel, preview }: FilePickerProps) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<"name" | "size" | "date">("date");
  const [previewText, setPreviewText] = useState<{ id: string; text: string; truncated: boolean } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  // Escape closes without discarding anything.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    closeBtnRef.current?.focus();
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Sorting preserves checked IDs: we sort a copy; selection lives outside.
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = q
      ? files.filter((f) => f.title.toLowerCase().includes(q) || f.locator.toLowerCase().includes(q))
      : [...files];
    if (sort === "name") filtered.sort((a, b) => a.title.localeCompare(b.title));
    else if (sort === "size") filtered.sort((a, b) => b.byteSize - a.byteSize);
    // "date" keeps the server's updated_at DESC order.
    return filtered;
  }, [files, query, sort]);

  const openPreview = useCallback(
    async (file: PickerFile) => {
      if (!preview) return;
      setPreviewError(null);
      setPreviewText(null);
      try {
        const text = await preview(file);
        setPreviewText({ id: file.id, text: text.slice(0, PREVIEW_LIMIT), truncated: text.length > PREVIEW_LIMIT });
      } catch (err) {
        setPreviewError(err instanceof Error ? err.message : String(err));
      }
    },
    [preview],
  );

  return (
    <div className="picker-overlay" role="presentation" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="picker-dialog" ref={dialogRef} role="dialog" aria-modal="true" aria-label={`Select files — ${scopeLabel}`}>
        <div className="picker-head">
          <strong>{scopeLabel}</strong>
          <span className="picker-count">{selectedIds.size} selected</span>
          <button type="button" className="icon-btn" ref={closeBtnRef} aria-label="Close file picker" onClick={onClose}>✕</button>
        </div>
        <div className="picker-toolbar">
          <input
            type="text"
            className="picker-search"
            placeholder="Search files…"
            aria-label="Search files"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <label className="picker-sort">
            Sort{" "}
            <select value={sort} onChange={(e) => setSort(e.target.value as typeof sort)} aria-label="Sort files">
              <option value="date">Recent</option>
              <option value="name">Name</option>
              <option value="size">Size</option>
            </select>
          </label>
        </div>
        {files.length === 0 ? (
          <div className="picker-empty">No files in {scopeLabel} yet. Upload one beside the composer.</div>
        ) : (
          <ul className="picker-list" role="listbox" aria-label="Files">
            {visible.map((f) => (
              <li key={f.id}>
                <label className="picker-row">
                  <input
                    type="checkbox"
                    checked={selectedIds.has(f.id)}
                    onChange={() => onToggle(f.id)}
                    aria-label={`Include ${f.title}`}
                  />
                  <span className="picker-name">{f.title}</span>
                  <span className="picker-meta">
                    {f.kind} · {formatSize(f.byteSize)}
                    {f.extractionStatus !== "indexed" ? ` · ${f.extractionStatus}` : ""}
                  </span>
                  {preview && (
                    <button type="button" className="icon-btn" aria-label={`Preview ${f.title}`} onClick={() => void openPreview(f)}>👁</button>
                  )}
                </label>
              </li>
            ))}
          </ul>
        )}
        {previewError && <div className="error-banner" role="alert">{previewError}</div>}
        {previewText && (
          <div className="picker-preview">
            <pre>{previewText.text}</pre>
            {previewText.truncated && <span className="picker-truncated">Preview limited to {PREVIEW_LIMIT} characters.</span>}
          </div>
        )}
      </div>
    </div>
  );
}
