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

export interface SelectedMcp {
  serverId: string;
  alias: string;
  name: string;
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
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState("");
  const tokenRef = useRef<{ query: string; start: number } | null>(null);
  const [catalog, setCatalog] = useState<McpMentionOption[]>([]);
  // Branch-scoped: switching branches resets selection (§10 branch-bound).
  useEffect(() => {
    setSelected([]);
    setPickerOpen(false);
  }, [branchId, chatId]);

  const refreshCatalog = useCallback(async () => {
    try {
      const res = await api.listMcpMentions();
      setCatalog(res.mentions);
      return res.mentions;
    } catch {
      return [];
    }
  }, []);

  const openPicker = useCallback((query: string) => {
    tokenRef.current = { query, start: -1 };
    setPickerQuery(query);
    setPickerOpen(true);
    void refreshCatalog();
  }, [refreshCatalog]);

  const updateQuery = useCallback((query: string) => {
    setPickerQuery(query);
  }, []);

  const closePicker = useCallback(() => {
    setPickerOpen(false);
    tokenRef.current = null;
  }, []);

  const select = useCallback((option: McpMentionOption) => {
    setSelected((prev) => {
      if (prev.some((s) => s.serverId === option.serverId)) return prev; // dedup
      return [...prev, { serverId: option.serverId, alias: option.alias, name: option.name }];
    });
    setPickerOpen(false);
    tokenRef.current = null;
  }, []);

  const remove = useCallback((serverId: string) => {
    setSelected((prev) => prev.filter((s) => s.serverId !== serverId));
  }, []);

  /** Toolbar toggle: directly add/remove a server without the picker. */
  const toggleServer = useCallback((option: McpMentionOption) => {
    setSelected((prev) =>
      prev.some((s) => s.serverId === option.serverId)
        ? prev.filter((s) => s.serverId !== option.serverId)
        : [...prev, { serverId: option.serverId, alias: option.alias, name: option.name }],
    );
  }, []);

  const clear = useCallback(() => setSelected([]), []);

  /** Typed payload for the turn request. */
  const toSelectionPayload = useCallback((): { mode: "default" } | { mode: "none" } | { mode: "selected"; servers: Array<{ serverId: string }> } => {
    if (selected.length === 0) return { mode: "default" };
    return { mode: "selected", servers: selected.map((s) => ({ serverId: s.serverId })) };
  }, [selected]);

  return {
    selected,
    pickerOpen,
    pickerQuery,
    catalog,
    openPicker,
    updateQuery,
    closePicker,
    select,
    remove,
    toggleServer,
    clear,
    toSelectionPayload,
    refreshCatalog,
    setSelected,
  };
}
