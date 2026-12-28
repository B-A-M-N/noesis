import { useEffect, useState } from "react";
import { api } from "../../api.js";

/** Names of MCP tools that are approved on at least one ENABLED server.
 * Used for role/tool pickers; empty until discovery has populated
 * `approvedToolNames` server-side. */
export function useApprovedToolNames(): string[] {
  const [names, setNames] = useState<string[]>([]);
  useEffect(() => {
    void api
      .listMcpServers()
      .then((res) => {
        const out = new Set<string>();
        for (const server of res.servers ?? []) {
          if (server["disabled"] === 1 || server["disabled"] === true) continue;
          const approved = server["approvedToolNames"];
          if (Array.isArray(approved)) {
            for (const n of approved) {
              if (typeof n === "string" && n.length > 0) out.add(n);
            }
          }
        }
        setNames(Array.from(out).sort());
      })
      .catch(() => undefined);
  }, []);
  return names;
}
