import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api.js";

export interface AttachUploadResult {
  attachmentId?: string;
  assetId?: string;
  revisionId?: string;
  width?: number;
  height?: number;
}

export interface AttachedFile {
  /** Stable client-side id; survives re-render and identifies one item. */
  clientId: string;
  /** Monotonic upload generation; invalidated on remove/replace/branch change. */
  generation: number;
  file: File;
  phase: "uploading" | "ready" | "error";
  attachmentId: string | null;
  assetId?: string | null;
  width?: number;
  height?: number;
  previewUrl?: string;
  error?: string;
}

/**
 * Branch-scoped attachment upload lifecycle extracted from Composer (§6.1).
 * Bounded concurrency (2), per-item retry, late completions discarded by
 * branch generation + clientId + attempt counter.
 */
export function useBranchAttachments(
  branchId: string | null | undefined,
  onAttach?: (file: File) => Promise<AttachUploadResult | void>,
) {
  const [attachments, setAttachments] = useState<AttachedFile[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const attachGeneration = useRef(0);
  const prevBranchRef = useRef<string | null | undefined>(branchId);

  // Switching from one real branch to a different branch invalidates any
  // in-flight upload. Transitioning from `null` (empty state) to the first
  // lazily created branch preserves files the user just attached.
  useEffect(() => {
    const prev = prevBranchRef.current;
    prevBranchRef.current = branchId;
    if (prev != null && prev !== branchId) {
      attachGeneration.current += 1;
      setAttachments([]);
      setAttachError(null);
    }
  }, [branchId]);

  /**
   * H: restore persisted chips after a reload without re-uploading. Each
   * hydrated item is already "ready" — its attachment record exists
   * server-side; only the client-side chip state was missing.
   */
  const hydrateAttachments = useCallback(
    (ids: string[]) => {
      if (ids.length === 0) return;
      setAttachments((list) => {
        const existing = new Set(list.filter((a) => a.attachmentId).map((a) => a.attachmentId!));
        const additions = ids
          .filter((id) => !existing.has(id))
          .map<AttachedFile>((id) => ({
            clientId: `att-hydrated-${id}`,
            generation: attachGeneration.current,
            // Placeholder name until the metadata request lands; never a
            // fabricated empty File pretending to be the original.
            file: new File([], id),
            phase: "ready",
            attachmentId: id,
          }));
        return additions.length > 0 ? [...list, ...additions] : list;
      });
      // Check 11: real name, type and size must stay distinguishable. Fetch
      // scoped metadata and swap it into the chip; unavailable files are
      // surfaced as errors instead of silently becoming a different file.
      for (const id of ids) {
        api
          .getAttachmentMeta(id)
          .then((meta) => {
            setAttachments((list) =>
              list.map((a) =>
                a.attachmentId === id
                  ? { ...a, file: new File([], meta.filename || id, { type: meta.mimeType ?? "application/octet-stream" }) }
                  : a,
              ),
            );
          })
          .catch(() => {
            setAttachments((list) =>
              list.map((a) =>
                a.attachmentId === id
                  ? { ...a, phase: "error" as const, attachmentId: null, error: "Stored attachment is unavailable" }
                  : a,
              ),
            );
          });
      }
    },
    [],
  );

  const intakeFiles = useCallback(
    async (files: File[]) => {
      if (!onAttach || files.length === 0) return;
      const baseGeneration = attachGeneration.current;
      const items: AttachedFile[] = files.map((file) => ({
        clientId: `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        generation: baseGeneration,
        file,
        phase: "uploading",
        attachmentId: null,
        previewUrl: file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined,
      }));
      setAttachments((list) => [...list, ...items]);
      const attempts = new Map<string, number>();

      const uploadOne = async (item: AttachedFile): Promise<void> => {
        const attempt = (attempts.get(item.clientId) ?? 0) + 1;
        attempts.set(item.clientId, attempt);
        try {
          const result = await onAttach(item.file);
          setAttachments((list) => {
            if (attachGeneration.current !== baseGeneration) return list;
            if (!list.some((a) => a.clientId === item.clientId)) return list;
            return list.map((a) =>
              a.clientId === item.clientId && (attempts.get(item.clientId) ?? 0) === attempt
                ? {
                    ...a,
                    phase: result?.attachmentId ? "ready" : "error",
                    attachmentId: result?.attachmentId ?? null,
                    assetId: result?.assetId ?? null,
                    width: result?.width,
                    height: result?.height,
                    error: result?.attachmentId ? undefined : "Upload produced no attachment ID",
                  }
                : a,
            );
          });
          if (!result?.attachmentId) setAttachError(`Upload failed: ${item.file.name}`);
        } catch (err) {
          setAttachments((list) => {
            if (attachGeneration.current !== baseGeneration) return list;
            if (!list.some((a) => a.clientId === item.clientId)) return list;
            return list.map((a) =>
              a.clientId === item.clientId && (attempts.get(item.clientId) ?? 0) === attempt
                ? { ...a, phase: "error", attachmentId: null, error: String(err) }
                : a,
            );
          });
          setAttachError(`${item.file.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      };

      const queue = [...items];
      const workers = Array.from({ length: Math.min(2, queue.length) }, async () => {
        while (queue.length > 0) {
          const item = queue.shift();
          if (!item) break;
          await uploadOne(item);
        }
      });
      await Promise.all(workers);
    },
    [onAttach],
  );

  const removeAttachment = useCallback((clientId: string) => {
    setAttachments((list) => list.filter((a) => a.clientId !== clientId));
    setAttachError(null);
  }, []);

  const retryAttachment = useCallback(
    (item: AttachedFile) => {
      setAttachments((list) => list.filter((a) => a.clientId !== item.clientId));
      void intakeFiles([item.file]);
    },
    [intakeFiles],
  );

  const snapshotGeneration = useCallback(() => attachGeneration.current, []);

  const clearIfUnchanged = useCallback((submittedGeneration: number) => {
    if (attachGeneration.current === submittedGeneration) {
      attachGeneration.current += 1;
      setAttachments([]);
    }
  }, []);

  return {
    attachments,
    attachError,
    intakeFiles: onAttach ? intakeFiles : undefined,
    hydrateAttachments,
    removeAttachment,
    retryAttachment,
    snapshotGeneration,
    clearIfUnchanged,
  };
}
