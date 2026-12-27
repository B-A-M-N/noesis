import { useCallback, useState } from "react";
import { api, ApiError } from "../api.js";

const CONNECT_DISMISSED_KEY = "noesis-connect-dismissed";

/**
 * Owns top-level session state: server reachability, bootstrap status,
 * connection-setup dismissal, and the owner subagent preference.
 * App.tsx consumes this and remains pure composition.
 */
export function useSession() {
  const [connected, setConnected] = useState<boolean | null>(null);
  const [connectDismissed, setConnectDismissed] = useState<boolean>(
    () => localStorage.getItem(CONNECT_DISMISSED_KEY) === "1",
  );
  const [ownerSubagentsDefault, setOwnerSubagentsDefault] = useState(false);
  /** Canonical owner-wide Default reasoning ("" = Auto/inherit). */
  const [ownerDefaultEffort, setOwnerDefaultEffort] = useState<string>("");
  const [ownerDefaultDetail, setOwnerDefaultDetail] = useState<string>("");
  /** §behavioral: owner default behavioral profile, for the composer's
   * inheritance hint ("" = none saved; the server resolves its effective
   * default). */
  const [ownerDefaultProfile, setOwnerDefaultProfile] = useState<string>("");
  const [ownerSendOnEnter, setOwnerSendOnEnter] = useState<boolean>(false);

  /** Server theme value from the last settings load, hydrated into the DOM
   * by useTheme's consumer. Exposed so the theme follows the account. */
  const [ownerTheme, setOwnerTheme] = useState<string | null>(null);
  const loadOwnerSettings = useCallback(async () => {
    try {
      const res = await api.getSettings();
      // Typed settings expose the owner subagent default as an object.
      const rawSub = res.settings?.["subagents"] as { enabledByDefault?: boolean } | string | null | undefined;
      if (typeof rawSub === "string" && rawSub.length > 0) {
        const parsed = JSON.parse(rawSub) as { enabledByDefault?: boolean };
        setOwnerSubagentsDefault(Boolean(parsed.enabledByDefault));
      } else if (rawSub && typeof rawSub === "object") {
        setOwnerSubagentsDefault(Boolean(rawSub.enabledByDefault));
      } else {
        setOwnerSubagentsDefault(false);
      }
      const rawEffort = res.settings?.["defaultEffort"];
      setOwnerDefaultEffort(typeof rawEffort === "string" ? rawEffort : "");
      const rawDetail = res.settings?.["defaultDetail"];
      setOwnerDefaultDetail(typeof rawDetail === "string" ? rawDetail : "");
      const rawProfile = res.settings?.["behavioralProfile"];
      setOwnerDefaultProfile(typeof rawProfile === "string" ? rawProfile : "");
      // Boolean in the public contract (§6): the DB stores an integer, the
      // settings route normalizes before responding.
      setOwnerSendOnEnter(res.settings?.["sendOnEnter"] === true);
      const rawTheme = res.settings?.["theme"];
      setOwnerTheme(typeof rawTheme === "string" && ["system", "light", "dark"].includes(rawTheme) ? rawTheme : null);
    } catch {
      // ignore if unauthenticated or malformed
    }
  }, []);

  const dismissConnectScreen = useCallback(() => {
    setConnectDismissed(true);
    localStorage.setItem(CONNECT_DISMISSED_KEY, "1");
  }, []);

  const reopenConnectScreen = useCallback(() => {
    setConnectDismissed(false);
  }, []);

  /** Check server health once; resolve `connected` and `bootstrapped`. */
  const bootstrap = useCallback(async () => {
    try {
      const h = await api.health();
      setConnected(h.bootstrapped);
      return h.bootstrapped;
    } catch {
      setConnected(false);
      return false;
    }
  }, []);

  /**
   * P1 §5.1: resolve the AUTHENTICATED session before the workspace mounts.
   * Returns "authenticated" only after the probe succeeds — chat loaders
   * start exclusively on that result, so a pending protected response can
   * never show an unauthenticated composer. `connected === null` keeps the
   * "Connecting…" screen up in the interim.
   */
  const resolveSessionState = useCallback(async (): Promise<"authenticated" | "signed_out" | "setup" | "unreachable"> => {
    try {
      const probe = await api.sessionProbe();
      if (probe.state === "setup") {
        setConnected(false);
        return "setup";
      }
      return "authenticated";
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setConnected(false);
        return "signed_out";
      }
      setConnected(false);
      return "unreachable";
    }
  }, []);

  return {
    connected,
    setConnected,
    bootstrap,
    resolveSessionState,
    connectDismissed,
    dismissConnectScreen,
    reopenConnectScreen,
    ownerSubagentsDefault,
    ownerDefaultEffort,
    ownerDefaultDetail,
    ownerDefaultProfile,
    ownerSendOnEnter,
    ownerTheme,
    loadOwnerSettings,
  };
}
