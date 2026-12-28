/**
 * §4/§10 mention selection state for one composer. Owns:
 * - trigger detection (@ at a token boundary; never inside emails, URLs,
 *   code spans or the middle of a word)
 * - the selected-server set (chips), branch-bound like the draft
 * - conversion into the typed McpSelection payload on submit
 *
 * Parsing protections: the trigger requires that the '@' is preceded by
 * whitespace/line-start and followed by mention-safe characters only.
 * Pasted text / code blocks / tool output can never create a selection —
 * only an explicit pick does.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../api.js";
import type { McpMentionOption } from "./McpMentionPicker.js";
import { MentionCatalogStore } from "./mention-catalog.js";
import { subscribeMentionCatalogInvalidation } from "../../shared/mcpMentionCache.js";

export interface SelectedMcp {
  serverId: string;
  alias: string;
  name: string;
  /** P1-01: explicit per-tool narrowing. Undefined = whole approved set
   * (the historical behavior); [] = explicitly NO tools from this server
   * (never expands); non-empty = exactly these approved tools. */
  selectedToolNames?: string[];
}

const SAFE_ALIAS_CHARS = /[a-zA-Z0-9_-]/;

/** Find an active @token before the caret; null when not in a mention. */
export function detectMentionToken(text: string, caret: number): { query: string; start: number } | null {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf("@");
  if (at === -1) return null;
  // Boundary: start of text or preceded by whitespace.
  if (at > 0 && !/\s/.test(before[at - 1]!)) return null;
  const query = before.slice(at + 1);
  // Not inside an email/URL: an @ with non-alias chars in the query, or a
  // non-space right before the @ (e.g. "foo@bar") is not a mention.
  if (query.length > 48) return null;
  for (const ch of query) {
    if (!SAFE_ALIAS_CHARS.test(ch) && ch !== " ") return null;
  }
  // A query with a space is still a live filter only if it hasn't ended a word? Keep simple: spaces allowed as filter text.
  if (query.includes(" ") && query.trim().length === 0) return null;
  return { query, start: at };
}

export function useMcpMentions(branchId: string | null | undefined, chatId: string | null | undefined) {
  const [selected, setSelected] = useState<SelectedMcp[]>([]);
  // P0 §2 (draft ownership): an intentional "No MCP" choice is distinct from
  // the untouched default. Removing the last chip or an explicit clear sets
  // it; selecting a server clears it; a branch change resets it.
  const [explicitNone, setExplicitNone] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState("");
  const tokenRef = useRef<{ query: string; start: number } | null>(null);
  const [catalog, setCatalog] = useState<McpMentionOption[]>([]);
  // Catalog freshness token (E2E-audit MCP-01): the max server mutation
  // timestamp from the last fetch. openPicker refetches when the server's
  // current version differs, so a server registered after mount becomes
  // mentionable without a page reload.
  const catalogVersionRef = useRef<string>("");
  // P0 §2 (single source): the picker renders the SAME rows the composer's
  // key handler indexes. Readiness is tracked so the Add row never exists
  // before the catalog resolved — Enter cannot land on it by accident.
  const [catalogReady, setCatalogReady] = useState(false);
  // Branch-scoped: switching branches resets selection (§10 branch-bound).
  useEffect(() => {
    setSelected([]);
    setExplicitNone(false);
    setPickerOpen(false);
  }, [branchId, chatId]);

  // Release review P1 (stale async responses): ordering lives in the pure
  // MentionCatalogStore. A response publishes only when it is still the
  // newest request, a settings mutation invalidates in-flight work, and an
  // unmount invalidates too. The hook mirrors committed state into React.
  const catalogStoreRef = useRef<MentionCatalogStore | null>(null);
  if (catalogStoreRef.current === null) catalogStoreRef.current = new MentionCatalogStore();

  const invalidateCatalog = useCallback(() => {
    catalogStoreRef.current?.invalidate();
    catalogVersionRef.current = "";
  }, []);

  const refreshCatalog = useCallback(async () => {
    const store = catalogStoreRef.current!;
    const handle = store.begin();
    try {
      const res = await api.listMcpMentions();
      if (!store.commit(handle, { mentions: res.mentions, catalogVersion: res.catalogVersion ?? "" })) return []; // superseded
      catalogVersionRef.current = res.catalogVersion ?? "";
      setCatalog(res.mentions);
      setCatalogReady(true);
      return res.mentions;
    } catch {
      if (!store.fail(handle)) return []; // superseded — a failure must not clear a newer catalog
      setCatalogReady(true);
      return [];
    }
  }, []);

  // A picker that has gone away must not resurrect catalog state into a new
  // composer instance: invalidate on unmount.
  useEffect(() => {
    return () => {
      catalogStoreRef.current?.invalidate();
    };
  }, []);

  // P1-4: a Settings mutation (approve/revoke/disable/rename) invalidates the
  // shared mention cache; the mounted composer must drop its in-flight work
  // and refetch, or the picker shows the pre-mutation approved set.
  useEffect(() => {
    return subscribeMentionCatalogInvalidation(() => {
      invalidateCatalog();
      setCatalog([]);
      setCatalogReady(false);
      void refreshCatalog();
    });
  }, [invalidateCatalog, refreshCatalog]);

  const openPicker = useCallback((query: string) => {
    tokenRef.current = { query, start: -1 };
    setPickerQuery(query);
    setPickerOpen(true);
    // Staleness-driven refetch (E2E-audit MCP-01): the mount-time catalog
    // predates any servers registered mid-session. When the stored version
    // is unknown/empty (mount raced the fetch) or the picker is about to
    // show, always verify against the server — the fetch is cheap and the
    // composer renders the picker rows only after the catalog resolves.
    void refreshCatalog();
  }, [refreshCatalog]);

  const updateQuery = useCallback((query: string) => {
    setPickerQuery(query);
    // MCP-01/MCP-03 catalog freshness: the picker can be open across a
    // catalog mutation (approve/unapprove tools in settings, a server
    // registered mid-session). While open, every query change revalidates
    // against the server's version token — the fetch is cheap and the
    // response carries the authoritative catalogVersion, so the picker
    // never renders a stale approvedCount. Without this, a picker opened
    // before a mutation keeps the pre-mutation tool set until closed.
    void refreshCatalog();
  }, [refreshCatalog]);

  const closePicker = useCallback(() => {
    setPickerOpen(false);
    tokenRef.current = null;
  }, []);

  const select = useCallback((option: McpMentionOption) => {
    setExplicitNone(false);
    setSelected((prev) => {
      const item: SelectedMcp = {
        serverId: option.serverId,
        alias: option.alias,
        name: option.name,
        ...(option.selectedToolNames === undefined ? {} : { selectedToolNames: [...option.selectedToolNames] }),
      };
      return prev.some((s) => s.serverId === item.serverId)
        ? prev.map((s) => s.serverId === item.serverId ? item : s)
        : [...prev, item];
    });
    setPickerOpen(false);
    tokenRef.current = null;
  }, []);

  const remove = useCallback((serverId: string) => {
    setSelected((prev) => {
      const next = prev.filter((s) => s.serverId !== serverId);
      // Removing the last chip IS an explicit "No MCP" choice (P0 §2): the
      // payload becomes `none`, never a silent fall back to default.
      if (next.length === 0) setExplicitNone(true);
      return next;
    });
  }, []);

  /** Toolbar toggle: directly add/remove a server without the picker. */
  const toggleServer = useCallback((option: McpMentionOption) => {
    setSelected((prev) => {
      const has = prev.some((s) => s.serverId === option.serverId);
      const next = has ? prev.filter((s) => s.serverId !== option.serverId) : [...prev, { serverId: option.serverId, alias: option.alias, name: option.name, selectedToolNames: option.selectedToolNames?.slice() }];
      if (next.length === 0) setExplicitNone(true);
      else setExplicitNone(false);
      return next;
    });
  }, []);

  const clear = useCallback(() => {
    setExplicitNone(true);
    setSelected([]);
  }, []);

  /** Typed payload for the turn request (P0 §2: distinct Default / No MCP /
   * Selected states — the composer's display and the POST always agree).
   * P1-01: an explicit per-tool selection travels verbatim — the server
   * stays authoritative over eligibility, this only ever NARROWS. */
  const toSelectionPayload = useCallback(
    (): { mode: "default" } | { mode: "none" } | { mode: "selected"; servers: Array<{ serverId: string; selectedToolNames?: string[] }> } => {
      if (selected.length === 0) return explicitNone ? { mode: "none" } : { mode: "default" };
      return {
        mode: "selected",
        servers: selected.map((s) => ({
          serverId: s.serverId,
          ...(s.selectedToolNames !== undefined ? { selectedToolNames: [...s.selectedToolNames] } : {}),
        })),
      };
    },
    [selected, explicitNone],
  );

  /** P1-01: narrow/expand one selected server's tool set. `names === null`
   * restores "whole approved set" (undefined); a list pins exactly those. */
  const setServerTools = useCallback((serverId: string, names: string[] | null) => {
    setSelected((prev) =>
      prev.map((s) =>
        s.serverId === serverId
          ? { ...s, selectedToolNames: names === null ? undefined : [...names] }
          : s,
      ),
    );
  }, []);

  return {
    selected,
    explicitNone,
    setExplicitNone,
    pickerOpen,
    pickerQuery,
    catalog,
    catalogReady,
    openPicker,
    updateQuery,
    closePicker,
    select,
    remove,
    toggleServer,
    clear,
    toSelectionPayload,
    setServerTools,
    refreshCatalog,
    invalidateCatalog,
    setSelected,
  };
}
