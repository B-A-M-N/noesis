import { useCallback, useState } from "react";
import { api } from "../api.js";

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

  const loadOwnerSettings = useCallback(async () => {
    try {
      const res = await api.getSettings();
      const rawSub = res.settings?.["subagents_json"];
      if (typeof rawSub === "string" && rawSub.length > 0) {
        const parsed = JSON.parse(rawSub) as { enabledByDefault?: boolean };
        setOwnerSubagentsDefault(Boolean(parsed.enabledByDefault));
      } else {
        setOwnerSubagentsDefault(false);
      }
      const rawEffort = res.settings?.["defaultEffort"];
      setOwnerDefaultEffort(typeof rawEffort === "string" ? rawEffort : "");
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

  return {
    connected,
    setConnected,
    bootstrap,
    connectDismissed,
    dismissConnectScreen,
    reopenConnectScreen,
    ownerSubagentsDefault,
    ownerDefaultEffort,
    loadOwnerSettings,
  };
}
