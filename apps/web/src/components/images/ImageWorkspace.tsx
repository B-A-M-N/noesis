import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api.js";
import { boxFromPoints, clampSourceBox, fitTransform, viewportToSource, zoomAtPoint, type Point2D, type SourceBox, type ViewTransform } from "./geometry.js";

export interface ImageSelectionItem {
  id: string;
  revisionId: string;
  label: string;
  note: string;
  kind: "point" | "rect" | "brush" | "lasso";
  bbox: SourceBox;
}

export interface ImageRevisionItem {
  id: string;
  assetId: string;
  parentRevisionId: string | null;
  operation: string;
  status: string;
  width: number;
  height: number;
  mimeType: string;
  prompt: string | null;
  createdAt: string;
}

export interface ImageWorkspaceProps {
  mode: "inspect" | "create";
  assetId: string | null;
  chatId: string | null;
  branchId: string | null;
  projectId?: string | null;
  models: Array<{ id: string; model_id: string; connection_id: string; image_capabilities_json?: string | null }>;
  onAskAboutSelections: (input: {
    selections: Array<{
      selectionId: string;
      revisionId: string;
      parentAttachmentId: string | null;
      label: string;
      delivery: "crop" | "crop_and_overview" | "full";
    }>;
    promptSeed: string;
    assetChatId: string | null;
    assetBranchId: string | null;
  }) => void;
  onImageCreated?: (info: {
    assetId: string;
    revisionId: string;
    attachmentId: string;
    chatId: string | null;
    branchId: string | null;
    projectId: string | null;
  }) => void;
  onOpenChat?: (chatId: string, branchId: string | null) => void;
  onClose: () => void;
}

type ToolMode = "pan" | "point" | "rect" | "brush" | "lasso";

export default function ImageWorkspace({
  mode: initialMode,
  assetId: initialAssetId,
  chatId,
  branchId,
  projectId = null,
  models,
  onAskAboutSelections,
  onImageCreated,
  onOpenChat,
  onClose,
}: ImageWorkspaceProps) {
  const [mode, setMode] = useState<"inspect" | "create">(initialMode);
  const [assetId, setAssetId] = useState<string | null>(initialAssetId);
  const [assetAttachmentId, setAssetAttachmentId] = useState<string | null>(null);
  const [assetChatId, setAssetChatId] = useState<string | null>(chatId);
  const [assetBranchId, setAssetBranchId] = useState<string | null>(branchId);
  const [title, setTitle] = useState("");
  const [headRevisionId, setHeadRevisionId] = useState<string | null>(null);
  const [revisions, setRevisions] = useState<ImageRevisionItem[]>([]);
  const [activeRevId, setActiveRevId] = useState<string | null>(null);
  const [compareRevId, setCompareRevId] = useState<string | null>(null);
  const [selections, setSelections] = useState<ImageSelectionItem[]>([]);
  const [undoStack, setUndoStack] = useState<ImageSelectionItem[][]>([]);
  const [redoStack, setRedoStack] = useState<ImageSelectionItem[][]>([]);
  const [tool, setTool] = useState<ToolMode>("rect");
  const [delivery, setDelivery] = useState<"crop" | "crop_and_overview">("crop");
  const [transform, setTransform] = useState<ViewTransform>({ scale: 1, offsetX: 0, offsetY: 0 });
  const [dragStart, setDragStart] = useState<Point2D | null>(null);
  const [dragCurrent, setDragCurrent] = useState<Point2D | null>(null);
  const [lassoPoints, setLassoPoints] = useState<Point2D[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Stage 3 Generate / Edit controls
  const [genPrompt, setGenPrompt] = useState("");
  const [genSize, setGenSize] = useState("1024x1024");
  const [editPrompt, setEditPrompt] = useState("");
  const [selectedModelRefId, setSelectedModelRefId] = useState<string>("");

  // Scope-bound immutable pending actions for lost-reply safe retry (§2).
  const inFlightRef = useRef(false);
  const pendingGenRef = useRef<{ key: string; snapshot: string } | null>(null);
  const pendingEditRef = useRef<{ key: string; snapshot: string } | null>(null);
  const [hasRetryableGen, setHasRetryableGen] = useState(false);
  const [hasRetryableEdit, setHasRetryableEdit] = useState(false);

  const stageRef = useRef<HTMLDivElement>(null);

  const imageModels = useMemo(() => {
    return models.filter((m) => {
      if (!m.image_capabilities_json) return false;
      try {
        const caps = JSON.parse(m.image_capabilities_json) as { generate?: boolean; edit?: boolean; maskedEdit?: boolean };
        return Boolean(caps.generate || caps.edit || caps.maskedEdit);
      } catch {
        return false;
      }
    });
  }, [models]);

  useEffect(() => {
    if (!selectedModelRefId && imageModels.length > 0) {
      setSelectedModelRefId(imageModels[0]!.id);
    }
  }, [imageModels, selectedModelRefId]);

  const loadAsset = useCallback(async (id: string) => {
    setError(null);
    try {
      const res = await api.getImage(id);
      const a = res.asset as Record<string, unknown>;
      setTitle(String(a["title"] ?? "Image"));
      setAssetAttachmentId((a["attachment_id"] as string | null) ?? null);
      setAssetChatId((a["chat_id"] as string | null) ?? null);
      setAssetBranchId((a["branch_id"] as string | null) ?? null);
      const head = (a["head_revision_id"] as string | null) ?? null;
      setHeadRevisionId(head);
      const revs: ImageRevisionItem[] = (res.revisions ?? []).map((r) => ({
        id: String(r["id"]),
        assetId: String(r["asset_id"]),
        parentRevisionId: (r["parent_revision_id"] as string | null) ?? null,
        operation: String(r["operation"] ?? "upload"),
        status: String(r["status"] ?? "accepted"),
        width: Number(r["width"] ?? 0),
        height: Number(r["height"] ?? 0),
        mimeType: String(r["mime_type"] ?? "image/png"),
        prompt: (r["prompt"] as string | null) ?? null,
        createdAt: String(r["created_at"] ?? ""),
      }));
      setRevisions(revs);
      const nextActive = head ?? revs[revs.length - 1]?.id ?? null;
      setActiveRevId((prev) => (prev && revs.some((r) => r.id === prev) ? prev : nextActive));
      const sels: ImageSelectionItem[] = (res.selections ?? []).map((s) => {
        const box = JSON.parse(String(s["bbox_json"] ?? "{}")) as SourceBox;
        return {
          id: String(s["id"]),
          revisionId: String(s["revision_id"]),
          label: String(s["label"] ?? "Region"),
          note: String(s["note"] ?? ""),
          kind: (String(s["kind"] ?? "rect") as ImageSelectionItem["kind"]),
          bbox: { x: box.x ?? 0, y: box.y ?? 0, width: box.width ?? 1, height: box.height ?? 1 },
        };
      });
      setSelections(sels);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    if (assetId && mode === "inspect") {
      void loadAsset(assetId);
    }
  }, [assetId, mode, loadAsset]);

  const activeRev = useMemo(() => revisions.find((r) => r.id === activeRevId) ?? null, [revisions, activeRevId]);
  const revSelections = useMemo(
    () => selections.filter((s) => s.revisionId === activeRevId),
    [selections, activeRevId],
  );

  const resetFit = useCallback(() => {
    if (!stageRef.current || !activeRev) return;
    const rect = stageRef.current.getBoundingClientRect();
    setTransform(fitTransform(rect.width, rect.height, activeRev.width, activeRev.height));
  }, [activeRev]);

  useEffect(() => {
    resetFit();
  }, [resetFit]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!activeRev || !stageRef.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const rect = stageRef.current.getBoundingClientRect();
    if (tool === "pan") {
      setDragStart({ x: e.clientX - transform.offsetX, y: e.clientY - transform.offsetY });
      return;
    }
    const pt = viewportToSource(e.clientX, e.clientY, rect, transform);
    setDragStart(pt);
    setDragCurrent(pt);
    if (tool === "lasso" || tool === "brush") {
      setLassoPoints([pt]);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStart || !activeRev || !stageRef.current) return;
    if (tool === "pan") {
      setTransform((t) => ({ ...t, offsetX: e.clientX - dragStart.x, offsetY: e.clientY - dragStart.y }));
      return;
    }
    const rect = stageRef.current.getBoundingClientRect();
    const pt = viewportToSource(e.clientX, e.clientY, rect, transform);
    setDragCurrent(pt);
    if (tool === "lasso" || tool === "brush") {
      setLassoPoints((prev) => [...prev, pt]);
    }
  };

  const handlePointerUp = async (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStart || !activeRev || !activeRevId) return;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore if not captured
    }
    const endPt = dragCurrent ?? dragStart;
    setDragStart(null);
    setDragCurrent(null);

    if (tool === "pan") return;

    let box: SourceBox;
    let maskBase64: string | undefined;
    let geometry: Record<string, unknown> = { tool };
    if (tool === "point") {
      box = clampSourceBox({ x: Math.floor(endPt.x) - 12, y: Math.floor(endPt.y) - 12, width: 24, height: 24 }, activeRev.width, activeRev.height);
    } else if (tool === "lasso" || tool === "brush") {
      const pts = [...(lassoPoints.length > 0 ? lassoPoints : [dragStart]), endPt];
      const xs = pts.map((p) => p.x);
      const ys = pts.map((p) => p.y);
      box = boxFromPoints({ x: Math.min(...xs), y: Math.min(...ys) }, { x: Math.max(...xs), y: Math.max(...ys) }, activeRev.width, activeRev.height);
      geometry = { tool, points: pts.map((p) => [Math.round(p.x), Math.round(p.y)]) };
      // Rasterize the actual freehand lasso polygon or brush stroke at source resolution
      // so unselected pixels inside the bounding box are strictly 0 (protected).
      const canvas = document.createElement("canvas");
      canvas.width = activeRev.width;
      canvas.height = activeRev.height;
      const ctx2d = canvas.getContext("2d");
      if (ctx2d) {
        ctx2d.fillStyle = "#000000";
        ctx2d.fillRect(0, 0, canvas.width, canvas.height);
        ctx2d.beginPath();
        ctx2d.moveTo(pts[0]!.x, pts[0]!.y);
        for (let i = 1; i < pts.length; i++) {
          ctx2d.lineTo(pts[i]!.x, pts[i]!.y);
        }
        if (tool === "lasso") {
          ctx2d.closePath();
          ctx2d.fillStyle = "#ffffff";
          ctx2d.fill();
        } else {
          ctx2d.strokeStyle = "#ffffff";
          ctx2d.lineWidth = Math.max(8, Math.round(Math.min(activeRev.width, activeRev.height) * 0.03));
          ctx2d.lineCap = "round";
          ctx2d.lineJoin = "round";
          ctx2d.stroke();
        }
        const dataUrl = canvas.toDataURL("image/png");
        maskBase64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
      }
      setLassoPoints([]);
    } else {
      box = boxFromPoints(dragStart, endPt, activeRev.width, activeRev.height);
    }

    const label = `Region ${revSelections.length + 1}`;
    try {
      const res = await api.createImageSelection(activeRevId, {
        label,
        note: "",
        kind: tool,
        bbox: box,
        geometry,
        ...(maskBase64 ? { maskBase64 } : {}),
        chatId,
        branchId,
      });
      const created = res.selection as Record<string, unknown>;
      const parsedBox = JSON.parse(String(created["bbox_json"] ?? "{}")) as SourceBox;
      const item: ImageSelectionItem = {
        id: String(created["id"]),
        revisionId: activeRevId,
        label: String(created["label"] ?? label),
        note: String(created["note"] ?? ""),
        kind: tool,
        bbox: { x: parsedBox.x, y: parsedBox.y, width: parsedBox.width, height: parsedBox.height },
      };
      setUndoStack((u) => [...u.slice(-19), selections]);
      setRedoStack([]);
      setSelections((prev) => [...prev, item]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleGenerate = async () => {
    if (inFlightRef.current || !genPrompt.trim() || !selectedModelRefId) return;
    inFlightRef.current = true;
    setBusy(true);
    setError(null);
    const trimmed = genPrompt.trim();
    const snapshot = JSON.stringify({
      op: "generate",
      modelRefId: selectedModelRefId,
      prompt: trimmed,
      size: genSize,
      chatId,
      branchId,
      projectId: chatId ? null : projectId,
    });
    let key: string;
    if (pendingGenRef.current && pendingGenRef.current.snapshot === snapshot) {
      key = pendingGenRef.current.key;
    } else {
      key = `imggen_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      pendingGenRef.current = { key, snapshot };
    }
    try {
      const res = await api.generateImage({
        modelRefId: selectedModelRefId,
        prompt: trimmed,
        size: genSize,
        chatId,
        branchId,
        ...(chatId ? {} : projectId ? { projectId } : {}),
        idempotencyKey: key,
      });
      pendingGenRef.current = null;
      setHasRetryableGen(false);
      setAssetId(res.assetId);
      setAssetChatId(res.chatId ?? chatId);
      setAssetBranchId(res.branchId ?? branchId);
      setMode("inspect");
      onImageCreated?.({
        assetId: res.assetId,
        revisionId: res.revisionId,
        attachmentId: res.attachmentId,
        chatId: res.chatId ?? chatId,
        branchId: res.branchId ?? branchId,
        projectId: res.projectId ?? null,
      });
      await loadAsset(res.assetId);
    } catch (err) {
      setHasRetryableGen(true);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      inFlightRef.current = false;
      setBusy(false);
    }
  };

  const handleEdit = async () => {
    if (inFlightRef.current || !assetId || !activeRevId || !editPrompt.trim() || !selectedModelRefId) return;
    inFlightRef.current = true;
    setBusy(true);
    setError(null);
    const trimmed = editPrompt.trim();
    const areaSelIds = revSelections.filter((s) => s.kind !== "point").map((s) => s.id);
    const snapshot = JSON.stringify({
      op: "edit",
      assetId,
      modelRefId: selectedModelRefId,
      prompt: trimmed,
      sourceRevisionId: activeRevId,
      expectedHeadRevisionId: headRevisionId ?? null,
      selectionIds: areaSelIds,
    });
    let key: string;
    if (pendingEditRef.current && pendingEditRef.current.snapshot === snapshot) {
      key = pendingEditRef.current.key;
    } else {
      key = `imgedit_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      pendingEditRef.current = { key, snapshot };
    }
    try {
      const res = await api.editImage(assetId, {
        modelRefId: selectedModelRefId,
        prompt: trimmed,
        sourceRevisionId: activeRevId,
        expectedHeadRevisionId: headRevisionId ?? undefined,
        selectionIds: areaSelIds,
        idempotencyKey: key,
      });
      pendingEditRef.current = null;
      setHasRetryableEdit(false);
      setEditPrompt("");
      await loadAsset(assetId);
      setActiveRevId(res.revisionId);
      setCompareRevId(activeRevId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/head revision changed|409/i.test(msg)) {
        pendingEditRef.current = null;
        setHasRetryableEdit(false);
        await loadAsset(assetId);
      } else {
        setHasRetryableEdit(true);
      }
      setError(msg);
    } finally {
      inFlightRef.current = false;
      setBusy(false);
    }
  };

  const handleAccept = async (revId: string) => {
    if (!assetId || !headRevisionId) return;
    setBusy(true);
    setError(null);
    try {
      await api.acceptImageRevision(assetId, revId, headRevisionId);
      await loadAsset(assetId);
      setCompareRevId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      await loadAsset(assetId);
    } finally {
      setBusy(false);
    }
  };

  const handleReject = async (revId: string) => {
    if (!assetId) return;
    setBusy(true);
    setError(null);
    try {
      await api.rejectImageRevision(assetId, revId);
      await loadAsset(assetId);
      setActiveRevId(headRevisionId);
      setCompareRevId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRestore = async (revId: string) => {
    if (!assetId || !headRevisionId) return;
    setBusy(true);
    setError(null);
    try {
      await api.restoreImageRevision(assetId, revId, headRevisionId);
      await loadAsset(assetId);
      setActiveRevId(revId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      await loadAsset(assetId);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Image workspace"
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,0.6)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 130,
        padding: 12,
      }}
    >
      <div
        className="panel-card"
        style={{
          width: "min(1100px, 98vw)",
          height: "min(780px, 94vh)",
          background: "var(--surface)",
          borderRadius: 10,
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
      >
        <div className="side-panel-header" style={{ padding: "10px 14px", borderBottom: "1px solid var(--border)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <strong>{mode === "create" ? "Create image" : title || "Image workspace"}</strong>
            {activeRev && (
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                {activeRev.width}×{activeRev.height} · {activeRev.status}
              </span>
            )}
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            {assetId && (
              <button className="btn ghost" onClick={() => setMode(mode === "create" ? "inspect" : "create")}>
                {mode === "create" ? "Back to image" : "Create new"}
              </button>
            )}
            <button className="icon-btn" onClick={onClose} aria-label="Close image workspace">
              ✕
            </button>
          </div>
        </div>

        {error && (
          <div className="error-banner" role="alert" style={{ margin: 8 }}>
            {error}
          </div>
        )}

        {mode === "create" ? (
          <div style={{ padding: 20, display: "flex", flexDirection: "column", gap: 12, maxWidth: 560 }}>
            <label style={{ fontSize: 13 }}>
              Image model
              <select
                value={selectedModelRefId}
                onChange={(e) => setSelectedModelRefId(e.target.value)}
                aria-label="Image model"
                style={{ width: "100%", marginTop: 4, padding: 6 }}
              >
                {imageModels.length === 0 && <option value="">No image-capable model configured</option>}
                {imageModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.model_id}
                  </option>
                ))}
              </select>
            </label>
            <label style={{ fontSize: 13 }}>
              Size
              <select value={genSize} onChange={(e) => setGenSize(e.target.value)} aria-label="Image size" style={{ width: "100%", marginTop: 4, padding: 6 }}>
                <option value="1024x1024">1024×1024</option>
                <option value="1024x1536">1024×1536</option>
                <option value="1536x1024">1536×1024</option>
              </select>
            </label>
            <label style={{ fontSize: 13 }}>
              Prompt
              <textarea
                rows={4}
                value={genPrompt}
                onChange={(e) => setGenPrompt(e.target.value)}
                placeholder="Describe the image to generate…"
                aria-label="Image generation prompt"
                style={{ width: "100%", marginTop: 4, padding: 8 }}
              />
            </label>
            <div style={{ display: "flex", gap: 8 }}>
              <button
                className="btn primary"
                disabled={busy || !genPrompt.trim() || !selectedModelRefId}
                onClick={() => void handleGenerate()}
              >
                {busy ? "Generating…" : "Generate image"}
              </button>
              {hasRetryableGen && !busy && (
                <button className="btn ghost" onClick={() => void handleGenerate()}>
                  Retry
                </button>
              )}
            </div>
          </div>
        ) : (
          <div style={{ display: "flex", flexWrap: "wrap", flex: 1, minHeight: 0, overflowY: "auto" }}>
            {/* Main canvas / compare stage */}
            <div style={{ flex: "1 1 320px", minHeight: 280, display: "flex", flexDirection: "column", minWidth: 0 }}>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, padding: "8px 12px", borderBottom: "1px solid var(--border)" }}>
                {(["pan", "point", "rect", "brush", "lasso"] as ToolMode[]).map((t) => (
                  <button
                    key={t}
                    className={`btn ghost ${tool === t ? "active" : ""}`}
                    style={{ fontSize: 12, padding: "3px 8px" }}
                    onClick={() => setTool(t)}
                    aria-pressed={tool === t}
                  >
                    {t[0]!.toUpperCase() + t.slice(1)}
                  </button>
                ))}
                <button
                  className="btn ghost"
                  style={{ fontSize: 12, padding: "3px 8px" }}
                  onClick={() => {
                    if (!stageRef.current) return;
                    const r = stageRef.current.getBoundingClientRect();
                    setTransform((tr) => zoomAtPoint(tr, 1.25, r.width / 2, r.height / 2));
                  }}
                >
                  Zoom +
                </button>
                <button
                  className="btn ghost"
                  style={{ fontSize: 12, padding: "3px 8px" }}
                  onClick={() => {
                    if (!stageRef.current) return;
                    const r = stageRef.current.getBoundingClientRect();
                    setTransform((tr) => zoomAtPoint(tr, 0.8, r.width / 2, r.height / 2));
                  }}
                >
                  Zoom −
                </button>
                <button className="btn ghost" style={{ fontSize: 12, padding: "3px 8px" }} onClick={resetFit}>
                  Fit
                </button>
                <button
                  className="btn ghost"
                  style={{ fontSize: 12, padding: "3px 8px" }}
                  disabled={undoStack.length === 0}
                  onClick={() => {
                    const prev = undoStack[undoStack.length - 1];
                    if (!prev) return;
                    setRedoStack((r) => [...r, selections]);
                    setUndoStack((u) => u.slice(0, -1));
                    setSelections(prev);
                  }}
                >
                  Undo
                </button>
                <button
                  className="btn ghost"
                  style={{ fontSize: 12, padding: "3px 8px" }}
                  disabled={redoStack.length === 0}
                  onClick={() => {
                    const next = redoStack[redoStack.length - 1];
                    if (!next) return;
                    setUndoStack((u) => [...u, selections]);
                    setRedoStack((r) => r.slice(0, -1));
                    setSelections(next);
                  }}
                >
                  Redo
                </button>
                {activeRev && (
                  <a
                    className="btn ghost"
                    style={{ fontSize: 12, padding: "3px 8px", textDecoration: "none" }}
                    href={`/api/v1/images/revisions/${encodeURIComponent(activeRev.id)}/content`}
                    download={`${title || "image"}-${activeRev.id}.png`}
                  >
                    Download
                  </a>
                )}
              </div>

              <div
                ref={stageRef}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={(e) => void handlePointerUp(e)}
                onWheel={(e) => {
                  if (!stageRef.current) return;
                  e.preventDefault();
                  const r = stageRef.current.getBoundingClientRect();
                  const factor = e.deltaY < 0 ? 1.12 : 0.89;
                  setTransform((tr) => zoomAtPoint(tr, factor, e.clientX - r.left, e.clientY - r.top));
                }}
                style={{
                  flex: 1,
                  position: "relative",
                  overflow: "hidden",
                  background: "var(--bg)",
                  cursor: tool === "pan" ? "grab" : "crosshair",
                  touchAction: "none",
                }}
              >
                {compareRevId && activeRev ? (
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, height: "100%", padding: 8 }}>
                    <div style={{ position: "relative", overflow: "hidden", border: "1px solid var(--border)" }}>
                      <span style={{ position: "absolute", top: 6, left: 6, fontSize: 11, background: "var(--surface)", padding: "2px 6px", borderRadius: 4, zIndex: 2 }}>
                        Before ({compareRevId.slice(-6)})
                      </span>
                      <img
                        src={`/api/v1/images/revisions/${encodeURIComponent(compareRevId)}/content`}
                        alt="Comparison baseline"
                        style={{
                          transform: `translate(${transform.offsetX}px, ${transform.offsetY}px) scale(${transform.scale})`,
                          transformOrigin: "0 0",
                          userSelect: "none",
                          pointerEvents: "none",
                        }}
                      />
                    </div>
                    <div style={{ position: "relative", overflow: "hidden", border: "1px solid var(--border)" }}>
                      <span style={{ position: "absolute", top: 6, left: 6, fontSize: 11, background: "var(--surface)", padding: "2px 6px", borderRadius: 4, zIndex: 2 }}>
                        Current ({activeRev.status})
                      </span>
                      <img
                        src={`/api/v1/images/revisions/${encodeURIComponent(activeRev.id)}/content`}
                        alt="Current revision"
                        style={{
                          transform: `translate(${transform.offsetX}px, ${transform.offsetY}px) scale(${transform.scale})`,
                          transformOrigin: "0 0",
                          userSelect: "none",
                          pointerEvents: "none",
                        }}
                      />
                    </div>
                  </div>
                ) : activeRev ? (
                  <div
                    style={{
                      position: "absolute",
                      left: transform.offsetX,
                      top: transform.offsetY,
                      width: activeRev.width * transform.scale,
                      height: activeRev.height * transform.scale,
                    }}
                  >
                    <img
                      src={`/api/v1/images/revisions/${encodeURIComponent(activeRev.id)}/content`}
                      alt={title}
                      draggable={false}
                      style={{ width: "100%", height: "100%", display: "block", userSelect: "none", pointerEvents: "none" }}
                    />
                    {revSelections.map((sel) => (
                      <div
                        key={sel.id}
                        style={{
                          position: "absolute",
                          left: sel.bbox.x * transform.scale,
                          top: sel.bbox.y * transform.scale,
                          width: sel.bbox.width * transform.scale,
                          height: sel.bbox.height * transform.scale,
                          border: "2px solid #2563eb",
                          background: "rgba(37, 99, 235, 0.14)",
                          pointerEvents: "none",
                        }}
                      >
                        <span style={{ fontSize: 10, background: "#2563eb", color: "#fff", padding: "1px 4px" }}>
                          {sel.label}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p style={{ padding: 20, color: "var(--text-muted)" }}>No image loaded.</p>
                )}
              </div>
            </div>

            {/* Right inspector: selections, Ask about selection, Edit, Revisions */}
            <div style={{ flex: "0 1 290px", minWidth: 260, borderLeft: "1px solid var(--border)", padding: 12, overflowY: "auto", display: "flex", flexDirection: "column", gap: 12 }}>
              {activeRev && activeRev.status === "candidate" && (
                <div className="panel-card" style={{ padding: 8, border: "1px solid var(--accent, #2563eb)" }}>
                  <strong style={{ fontSize: 12 }}>Candidate review</strong>
                  <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                    <button className="btn primary" style={{ flex: 1, fontSize: 12 }} disabled={busy} onClick={() => void handleAccept(activeRev.id)}>
                      Accept
                    </button>
                    <button className="btn ghost" style={{ flex: 1, fontSize: 12 }} disabled={busy} onClick={() => void handleReject(activeRev.id)}>
                      Reject
                    </button>
                  </div>
                </div>
              )}

              <div>
                <strong style={{ fontSize: 12 }}>Selections ({revSelections.length})</strong>
                {revSelections.map((sel) => (
                  <div key={sel.id} style={{ border: "1px solid var(--border)", borderRadius: 6, padding: 6, marginTop: 6 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12 }}>
                      <strong>{sel.label}</strong>
                      <button
                        className="icon-btn"
                        aria-label={`Remove ${sel.label}`}
                        onClick={async () => {
                          await api.deleteImageSelection(sel.id);
                          setSelections((prev) => prev.filter((x) => x.id !== sel.id));
                        }}
                      >
                        ✕
                      </button>
                    </div>
                    <input
                      value={sel.note}
                      placeholder="Optional note for this region…"
                      style={{ width: "100%", marginTop: 4, fontSize: 12, padding: "3px 6px" }}
                      onChange={(e) => {
                        const val = e.target.value;
                        setSelections((prev) => prev.map((x) => (x.id === sel.id ? { ...x, note: val } : x)));
                      }}
                      onBlur={() => void api.updateImageSelection(sel.id, { note: sel.note })}
                    />
                  </div>
                ))}
                {revSelections.length > 0 && activeRevId && (
                  <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
                    <select value={delivery} onChange={(e) => setDelivery(e.target.value as "crop" | "crop_and_overview")} style={{ fontSize: 12, padding: 4 }}>
                      <option value="crop">Send cropped selection(s) only</option>
                      <option value="crop_and_overview">Send crop(s) + full overview</option>
                    </select>
                    <button
                      className="btn primary"
                      style={{ fontSize: 12 }}
                      onClick={() => {
                        onAskAboutSelections({
                          selections: revSelections.map((s) => ({
                            selectionId: s.id,
                            revisionId: activeRevId,
                            parentAttachmentId: assetAttachmentId,
                            label: s.label,
                            delivery,
                          })),
                          promptSeed: `Review ${revSelections.map((s) => s.label).join(", ")}: `,
                          assetChatId,
                          assetBranchId,
                        });
                        onClose();
                      }}
                    >
                      Ask about selection
                    </button>
                    {assetChatId && chatId && assetChatId !== chatId && onOpenChat && (
                      <button
                        className="btn ghost"
                        style={{ fontSize: 11 }}
                        onClick={() => {
                          onOpenChat(assetChatId, assetBranchId);
                          onClose();
                        }}
                      >
                        Open in original chat
                      </button>
                    )}
                  </div>
                )}
              </div>

              {imageModels.length > 0 && activeRev && (
                <div style={{ borderTop: "1px solid var(--border)", paddingTop: 10 }}>
                  <strong style={{ fontSize: 12 }}>Edit image</strong>
                  <textarea
                    rows={2}
                    value={editPrompt}
                    onChange={(e) => setEditPrompt(e.target.value)}
                    placeholder={revSelections.some((s) => s.kind !== "point") ? "Describe regional change…" : "Describe whole-image edit…"}
                    aria-label="Image edit prompt"
                    style={{ width: "100%", marginTop: 4, fontSize: 12, padding: 6 }}
                  />
                  <div style={{ display: "flex", gap: 6, marginTop: 4 }}>
                    <button
                      className="btn ghost"
                      style={{ flex: 1, fontSize: 12 }}
                      disabled={busy || !editPrompt.trim() || !selectedModelRefId}
                      onClick={() => void handleEdit()}
                    >
                      {busy ? "Editing…" : "Generate edit candidate"}
                    </button>
                    {hasRetryableEdit && !busy && (
                      <button className="btn ghost" style={{ fontSize: 12 }} onClick={() => void handleEdit()}>
                        Retry
                      </button>
                    )}
                  </div>
                </div>
              )}

              <div style={{ borderTop: "1px solid var(--border)", paddingTop: 10 }}>
                <strong style={{ fontSize: 12 }}>Revisions ({revisions.length})</strong>
                {revisions.map((r, idx) => (
                  <div key={r.id} style={{ display: "flex", alignItems: "center", gap: 4, marginTop: 4, fontSize: 12 }}>
                    <button
                      className={`btn ghost ${r.id === activeRevId ? "active" : ""}`}
                      style={{ flex: 1, justifyContent: "flex-start", fontSize: 11, padding: "2px 6px" }}
                      onClick={() => setActiveRevId(r.id)}
                    >
                      v{idx + 1} · {r.operation} ({r.status}){r.id === headRevisionId ? " ★" : ""}
                    </button>
                    {r.id !== activeRevId && (
                      <button
                        className="btn ghost"
                        style={{ fontSize: 10, padding: "2px 4px" }}
                        onClick={() => setCompareRevId(compareRevId === r.id ? null : r.id)}
                      >
                        {compareRevId === r.id ? "Uncompare" : "Compare"}
                      </button>
                    )}
                    {r.id !== headRevisionId && r.status === "accepted" && (
                      <button
                        className="btn ghost"
                        style={{ fontSize: 10, padding: "2px 4px" }}
                        onClick={() => void handleRestore(r.id)}
                      >
                        Restore
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
