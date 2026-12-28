import { useCallback, useRef, useState } from "react";
import { api, ApiError } from "../api.js";

const STORAGE_KEY = "noesis-model";

export interface ModelCatalogRow {
  id: string;
  connection_id: string;
  model_id: string;
  display_name?: string | null;
  context_tokens?: number | null;
  max_output_tokens?: number | null;
  vision?: number | null;
  image_capabilities_json?: string | null;
}

/**
 * Cohesive model picker state (§6.1): uses opaque `models.id` as the select
 * value and persisted reference (never splitting on `:`), migrating legacy
 * `connection_id:model_id` localStorage entries once when unambiguous.
 */
export function useModelPicker(
  projectDefaultModelRefId?: string | null,
  branchModelRefId?: string | null,
  onUnauthorized?: () => void,
) {
  // Release review P0 (first-run readiness): the initial discovery must be a
  // discriminated state, not a boolean that is set on BOTH success and
  // failure. `connectionsLoaded` previously became true in the catch branch,
  // so a failed discovery rendered the workspace (or the onboarding screen)
  // as if the catalog had resolved — the "Connect a model" flash the browser
  // run captured.
  const [discovery, setDiscovery] = useState<"pending" | "ready" | "failed">("pending");
  const connectionsLoaded = discovery !== "pending";
  /** True only when the discovery actually resolved — never on failure. */
  const discoveryReady = discovery === "ready";
  const discoveryFailed = discovery === "failed";
  const [hasConnection, setHasConnection] = useState(false);
  const [models, setModels] = useState<ModelCatalogRow[]>([]);
  const [autoSelectedModelId, setAutoSelectedModelId] = useState<string>("");
  const [deliberateModelId, setDeliberateModelId] = useState<string>("");
  const [connectionNameById, setConnectionNameById] = useState<Map<string, string>>(new Map());
  /** Monotonic request sequence: a slow response from an older load must
   * never overwrite the state a newer load (or a retry) already produced. */
  const requestSeqRef = useRef(0);
  /** True once a load has actually resolved. A later refresh failing must
   * not tear down a workspace the user is already working in. */
  const hasResolvedOnceRef = useRef(false);
  /** Non-destructive notice for a failed post-ready refresh. */
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const selectModel = useCallback((opaqueId: string) => {
    setDeliberateModelId(opaqueId);
    if (opaqueId) localStorage.setItem(STORAGE_KEY, opaqueId);
    else localStorage.removeItem(STORAGE_KEY);
  }, []);

  const clearDeliberateModel = useCallback(() => {
    setDeliberateModelId("");
  }, []);

  const loadModelPicker = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    // Retry (or any pre-first-resolution load) should show progress rather
    // than the stale failed state.
    if (!hasResolvedOnceRef.current) setDiscovery("pending");
    try {
      const [connRes, modelRes] = await Promise.all([api.listConnections(), api.listModels()]);
      // A newer load has already started: discard this response entirely.
      if (seq !== requestSeqRef.current) return;
      const conns = connRes.connections as Array<Record<string, unknown>>;
      const rows = (modelRes.models as Array<Record<string, unknown>>).map((m) => ({
        id: String(m["id"]),
        connection_id: String(m["connection_id"]),
        model_id: String(m["model_id"]),
        display_name: m["display_name"] != null ? String(m["display_name"]) : null,
        context_tokens: typeof m["context_tokens"] === "number" ? m["context_tokens"] : null,
        max_output_tokens: typeof m["max_output_tokens"] === "number" ? m["max_output_tokens"] : null,
        vision: typeof m["vision"] === "number" ? m["vision"] : null,
        image_capabilities_json: typeof m["image_capabilities_json"] === "string" ? m["image_capabilities_json"] : null,
      }));
      setHasConnection(conns.length > 0);
      setConnectionNameById(new Map(conns.map((c) => [String(c["id"]), String(c["name"])])));
      setModels(rows);

      const saved = localStorage.getItem(STORAGE_KEY);
      let resolved = "";
      if (saved) {
        const byOpaque = rows.find((r) => r.id === saved);
        if (byOpaque) {
          resolved = byOpaque.id;
        } else {
          const byLegacy = rows.find((r) => `${r.connection_id}:${r.model_id}` === saved);
          if (byLegacy) {
            resolved = byLegacy.id;
            localStorage.setItem(STORAGE_KEY, byLegacy.id);
          }
        }
      }
      if (!resolved) {
        const defaultConn = conns.find((c) => c["default_model_id"] != null && c["enabled"] !== 0);
        if (defaultConn) {
          const match = rows.find(
            (r) => r.connection_id === String(defaultConn["id"]) && r.model_id === String(defaultConn["default_model_id"]),
          );
          if (match) resolved = match.id;
        }
      }
      setAutoSelectedModelId(resolved);
      hasResolvedOnceRef.current = true;
      setRefreshError(null);
      setDiscovery("ready");
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      // Auth loss is not a catalog failure: hand it to the shell so it can
      // return to Sign in instead of showing a misleading model error.
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized?.();
        return;
      }
      // A failed INITIAL discovery is not a resolved empty catalog: report
      // it distinctly so the shell can retry instead of claiming readiness.
      if (!hasResolvedOnceRef.current) {
        setDiscovery("failed");
        return;
      }
      // Post-ready refresh failure: keep the working workspace and surface a
      // non-destructive notice. Unmounting an open chat over a transient
      // network blip is strictly worse than a stale-but-usable catalog.
      setRefreshError(err instanceof Error ? err.message : "Could not refresh the model catalog.");
    }
  }, [onUnauthorized]);

  // Precedence: deliberate explicit pick -> active branch model -> valid project default -> saved/auto default.
  const validDeliberate = deliberateModelId && models.some((m) => m.id === deliberateModelId) ? deliberateModelId : "";
  const validBranchModel =
    branchModelRefId && models.some((m) => m.id === branchModelRefId)
      ? branchModelRefId
      : "";
  const validProjectDefault =
    projectDefaultModelRefId && models.some((m) => m.id === projectDefaultModelRefId)
      ? projectDefaultModelRefId
      : "";
  const selectedModelId = validDeliberate || validBranchModel || validProjectDefault || autoSelectedModelId;
  const selectedModelRow = models.find((m) => m.id === selectedModelId) ?? null;

  const deliberateRef = useRef<string>("");
  deliberateRef.current = deliberateModelId;

  return {
    connectionsLoaded,
    discoveryReady,
    discoveryFailed,
    /** Non-destructive notice for a failed post-ready catalog refresh. */
    refreshError,
    hasConnection,
    models,
    selectedModelId,
    selectedModelRow,
    connectionNameById,
    selectModel,
    clearDeliberateModel,
    loadModelPicker,
    /** Current explicit pick, for callers that must distinguish "pick made
     * before a load began" from "pick made while a load was in flight". */
    getDeliberateModelId: useCallback(() => deliberateRef.current, []),
  };
}
