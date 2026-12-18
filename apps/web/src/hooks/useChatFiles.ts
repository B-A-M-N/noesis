import { useCallback, useState } from "react";
import { api } from "../api.js";
import type { PickerFile } from "../components/FilePicker.js";

/**
 * Cohesive file picker & attachment upload state for the active chat (§6.1).
 */
export function useChatFiles(activeChatId: string | null) {
  const [pickerFiles, setPickerFiles] = useState<PickerFile[]>([]);
  const [pickedSourceIds, setPickedSourceIds] = useState<string[]>([]);

  const loadPickerFiles = useCallback(async () => {
    if (!activeChatId) return;
    try {
      const res = await api.listSources(activeChatId);
      setPickerFiles(
        (res.sources as Array<Record<string, unknown>>).map((r) => ({
          id: String(r["id"]),
          title: String(r["title"] ?? r["locator"] ?? "Untitled"),
          kind: String(r["kind"] ?? "text"),
          locator: String(r["locator"] ?? ""),
          byteSize: Number(r["byte_size"] ?? 0),
          extractionStatus: String(r["extraction_status"] ?? "unknown"),
          versionId: String(r["version_id"] ?? ""),
          contentHash: String(r["content_hash"] ?? ""),
        })),
      );
    } catch {
      setPickerFiles([]);
    }
  }, [activeChatId]);

  const togglePickedSource = useCallback((id: string) => {
    setPickedSourceIds((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]));
  }, []);

  const clearPickedSources = useCallback(() => {
    setPickedSourceIds([]);
  }, []);

  const handleAttach = useCallback(
    async (file: File) => {
      const res = await api.uploadSource(file, activeChatId ?? undefined);
      return {
        attachmentId: res.attachmentId,
        assetId: res.assetId,
        revisionId: res.revisionId,
        width: res.width,
        height: res.height,
      };
    },
    [activeChatId],
  );

  return {
    pickerFiles,
    pickedSourceIds,
    loadPickerFiles,
    togglePickedSource,
    clearPickedSources,
    handleAttach,
  };
}
