import type Database from "better-sqlite3";
import { newId } from "@noesis/sources/util";

/**
 * Data owner for the image subsystem tables (`image_assets`,
 * `image_revisions`, `image_selections`). All SQL for image assets,
 * revision lifecycle, and selections lives here; route handlers parse,
 * authorize, and serialize only.
 */
export class ImageStore {
  constructor(private readonly db: Database.Database) {}

  listAssets(params: { userId: string; chatId?: string; projectId?: string }): Array<Record<string, unknown>> {
    const nowIso = new Date().toISOString();
    const where = ["a.owner_user_id = ?"];
    const sqlParams: unknown[] = [params.userId];
    if (params.chatId) {
      // Explicit chat-scoped query: allowed for the originating unexpired temporary chat too.
      where.push("a.chat_id = ?");
      where.push("c.id IS NOT NULL");
      where.push("(c.temporary = 0 OR c.temporary_expires_at IS NULL OR c.temporary_expires_at > ?)");
      sqlParams.push(params.chatId, nowIso);
    } else {
      // Ordinary global or project history: exclude temporary chats AND any orphaned
      // asset whose non-null chat_id no longer exists, while keeping standalone (chat_id IS NULL).
      where.push("(a.chat_id IS NULL OR (c.id IS NOT NULL AND c.temporary = 0))");
    }
    if (params.projectId) {
      where.push("a.project_id = ?");
      sqlParams.push(params.projectId);
    }
    return this.db
      .prepare(
        `SELECT a.*, r.width, r.height, r.mime_type, r.operation AS head_operation, r.status AS head_status
         FROM image_assets a
         LEFT JOIN chats c ON c.id = a.chat_id
         LEFT JOIN image_revisions r ON r.id = a.head_revision_id
         WHERE ${where.join(" AND ")}
         ORDER BY a.updated_at DESC`,
      )
      .all(...sqlParams) as Array<Record<string, unknown>>;
  }

  getAssetForOwner(assetId: string, userId: string): Record<string, unknown> | undefined {
    return this.db
      .prepare("SELECT * FROM image_assets WHERE id = ? AND owner_user_id = ?")
      .get(assetId, userId) as Record<string, unknown> | undefined;
  }

  getAssetScoped(assetId: string, userId: string):
    | { id: string; chat_id: string | null; branch_id: string | null; project_id: string | null; head_revision_id: string | null; title: string }
    | undefined {
    return this.db
      .prepare("SELECT id, chat_id, branch_id, project_id, head_revision_id, title FROM image_assets WHERE id = ? AND owner_user_id = ?")
      .get(assetId, userId) as
      | { id: string; chat_id: string | null; branch_id: string | null; project_id: string | null; head_revision_id: string | null; title: string }
      | undefined;
  }

  listRevisions(assetId: string): Array<Record<string, unknown>> {
    return this.db
      .prepare("SELECT * FROM image_revisions WHERE asset_id = ? ORDER BY created_at ASC")
      .all(assetId) as Array<Record<string, unknown>>;
  }

  listSelectionsForRevisions(userId: string, revisionIds: string[]): Array<Record<string, unknown>> {
    if (revisionIds.length === 0) return [];
    return this.db
      .prepare(
        `SELECT * FROM image_selections WHERE owner_user_id = ? AND revision_id IN (${revisionIds.map(() => "?").join(",")}) ORDER BY created_at ASC`,
      )
      .all(userId, ...revisionIds) as Array<Record<string, unknown>>;
  }

  getRevisionContent(revisionId: string, userId: string):
    | { blob_ref: string; mime_type: string; chat_id: string | null }
    | undefined {
    return this.db
      .prepare(
        `SELECT r.blob_ref, r.mime_type, a.chat_id
         FROM image_revisions r
         JOIN image_assets a ON a.id = r.asset_id
         WHERE r.id = ? AND a.owner_user_id = ?`,
      )
      .get(revisionId, userId) as { blob_ref: string; mime_type: string; chat_id: string | null } | undefined;
  }

  getRevisionWithAsset(revisionId: string, userId: string):
    | {
        id: string;
        width: number;
        height: number;
        asset_id: string;
        chat_id: string | null;
        branch_id: string | null;
        attachment_id: string | null;
      }
    | undefined {
    return this.db
      .prepare(
        `SELECT r.id, r.width, r.height, a.id AS asset_id, a.chat_id, a.branch_id, a.attachment_id
         FROM image_revisions r
         JOIN image_assets a ON a.id = r.asset_id
         WHERE r.id = ? AND a.owner_user_id = ?`,
      )
      .get(revisionId, userId) as
      | {
          id: string;
          width: number;
          height: number;
          asset_id: string;
          chat_id: string | null;
          branch_id: string | null;
          attachment_id: string | null;
        }
      | undefined;
  }

  getRevisionScoped(assetId: string, revisionId: string):
    | { id: string; blob_ref: string; width: number; height: number; mime_type: string; pixel_hash: string }
    | undefined {
    return this.db
      .prepare("SELECT * FROM image_revisions WHERE id = ? AND asset_id = ?")
      .get(revisionId, assetId) as
      | { id: string; blob_ref: string; width: number; height: number; mime_type: string; pixel_hash: string }
      | undefined;
  }

  getSelectionForOwner(selectionId: string, userId: string, revisionId?: string):
    | { id: string; kind: string; bbox_json: string; mask_blob_ref: string | null }
    | undefined {
    if (revisionId !== undefined) {
      return this.db
        .prepare("SELECT * FROM image_selections WHERE id = ? AND owner_user_id = ? AND revision_id = ?")
        .get(selectionId, userId, revisionId) as
        | { id: string; kind: string; bbox_json: string; mask_blob_ref: string | null }
        | undefined;
    }
    return this.db
      .prepare("SELECT * FROM image_selections WHERE id = ? AND owner_user_id = ?")
      .get(selectionId, userId) as
      | { id: string; kind: string; bbox_json: string; mask_blob_ref: string | null }
      | undefined;
  }

  createSelection(input: {
    userId: string;
    chatId: string | null;
    branchId: string | null;
    attachmentId: string | null;
    revisionId: string;
    label: string;
    note: string;
    kind: string;
    bbox: { x: number; y: number; width: number; height: number; nx: number; ny: number; nw: number; nh: number };
    geometry: Record<string, unknown>;
    maskBlobRef: string | null;
  }): Record<string, unknown> {
    const id = newId("isel");
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO image_selections (
           id, owner_user_id, chat_id, branch_id, attachment_id, revision_id,
           label, note, kind, bbox_json, geometry_json, mask_blob_ref, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.userId,
        input.chatId,
        input.branchId,
        input.attachmentId,
        input.revisionId,
        input.label,
        input.note,
        input.kind,
        JSON.stringify(input.bbox),
        JSON.stringify(input.geometry),
        input.maskBlobRef,
        now,
        now,
      );
    return this.db.prepare("SELECT * FROM image_selections WHERE id = ?").get(id) as Record<string, unknown>;
  }

  updateSelection(id: string, patch: { label?: string; note?: string }): Record<string, unknown> | undefined {
    const sets: string[] = ["updated_at = ?"];
    const vals: unknown[] = [new Date().toISOString()];
    if (patch.label !== undefined) {
      sets.push("label = ?");
      vals.push(patch.label);
    }
    if (patch.note !== undefined) {
      sets.push("note = ?");
      vals.push(patch.note);
    }
    vals.push(id);
    this.db.prepare(`UPDATE image_selections SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
    return this.db.prepare("SELECT * FROM image_selections WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  }

  deleteSelection(id: string, userId: string): boolean {
    return this.db
      .prepare("DELETE FROM image_selections WHERE id = ? AND owner_user_id = ?")
      .run(id, userId).changes > 0;
  }

  /**
   * Atomic candidate acceptance: candidate → accepted CAS + head pointer CAS.
   * Returns a discriminated result the route maps to HTTP codes.
   */
  acceptRevision(assetId: string, revisionId: string, userId: string, expectedHeadRevisionId: string):
    | { kind: "ok"; headRevisionId: string }
    | { kind: "not_found"; message: string }
    | { kind: "conflict"; message: string; actualHead: string | null } {
    const tx = this.db.transaction(() => {
      const asset = this.db
        .prepare("SELECT id, chat_id, head_revision_id FROM image_assets WHERE id = ? AND owner_user_id = ?")
        .get(assetId, userId) as { id: string; chat_id: string | null; head_revision_id: string | null } | undefined;
      if (!asset) return { kind: "not_found" as const, message: "Image asset not found" };
      const rev = this.db
        .prepare("SELECT id, status FROM image_revisions WHERE id = ? AND asset_id = ?")
        .get(revisionId, assetId) as { id: string; status: string } | undefined;
      if (!rev) return { kind: "not_found" as const, message: "Image revision not found" };
      if (rev.status !== "candidate") {
        return {
          kind: "conflict" as const,
          message: rev.status === "rejected"
            ? "Rejected candidate cannot be accepted"
            : "Only candidate revisions can be accepted",
          actualHead: asset.head_revision_id,
        };
      }
      if (asset.head_revision_id !== expectedHeadRevisionId) {
        return {
          kind: "conflict" as const,
          message: "Image head revision changed; reload before accepting",
          actualHead: asset.head_revision_id,
        };
      }
      const revUpd = this.db
        .prepare("UPDATE image_revisions SET status = 'accepted' WHERE id = ? AND asset_id = ? AND status = 'candidate'")
        .run(revisionId, assetId);
      if (revUpd.changes !== 1) {
        return { kind: "conflict" as const, message: "Revision is no longer a candidate", actualHead: asset.head_revision_id };
      }
      const now = new Date().toISOString();
      const headUpd = this.db
        .prepare("UPDATE image_assets SET head_revision_id = ?, updated_at = ? WHERE id = ? AND head_revision_id = ?")
        .run(revisionId, now, assetId, expectedHeadRevisionId);
      if (headUpd.changes !== 1) {
        return { kind: "conflict" as const, message: "Image head revision changed; reload before accepting", actualHead: asset.head_revision_id };
      }
      return { kind: "ok" as const, headRevisionId: revisionId };
    });
    return tx();
  }

  /** Reject ONLY a candidate revision — accepted history remains immutable & restorable. */
  rejectRevision(assetId: string, revisionId: string, userId: string):
    | { kind: "ok" }
    | { kind: "not_found"; message: string }
    | { kind: "conflict"; message: string; actualHead: string | null } {
    const tx = this.db.transaction(() => {
      const asset = this.db
        .prepare("SELECT id, chat_id, head_revision_id FROM image_assets WHERE id = ? AND owner_user_id = ?")
        .get(assetId, userId) as { id: string; chat_id: string | null; head_revision_id: string | null } | undefined;
      if (!asset) return { kind: "not_found" as const, message: "Image asset not found" };
      const rev = this.db
        .prepare("SELECT id, status FROM image_revisions WHERE id = ? AND asset_id = ?")
        .get(revisionId, assetId) as { id: string; status: string } | undefined;
      if (!rev) return { kind: "not_found" as const, message: "Image revision not found" };
      if (rev.status !== "candidate") {
        return {
          kind: "conflict" as const,
          message: "Only candidate revisions can be rejected; accepted history remains restorable",
          actualHead: asset.head_revision_id,
        };
      }
      const upd = this.db
        .prepare("UPDATE image_revisions SET status = 'rejected' WHERE id = ? AND asset_id = ? AND status = 'candidate'")
        .run(revisionId, assetId);
      if (upd.changes !== 1) {
        return { kind: "conflict" as const, message: "Revision is no longer a candidate", actualHead: asset.head_revision_id };
      }
      return { kind: "ok" as const };
    });
    return tx();
  }

  /** Restore ONLY previously accepted history with a required head CAS guard. */
  restoreRevision(assetId: string, revisionId: string, userId: string, expectedHeadRevisionId: string):
    | { kind: "ok"; headRevisionId: string }
    | { kind: "not_found"; message: string }
    | { kind: "conflict"; message: string; actualHead: string | null } {
    const tx = this.db.transaction(() => {
      const asset = this.db
        .prepare("SELECT id, chat_id, head_revision_id FROM image_assets WHERE id = ? AND owner_user_id = ?")
        .get(assetId, userId) as { id: string; chat_id: string | null; head_revision_id: string | null } | undefined;
      if (!asset) return { kind: "not_found" as const, message: "Image asset not found" };
      const rev = this.db
        .prepare("SELECT id, status FROM image_revisions WHERE id = ? AND asset_id = ?")
        .get(revisionId, assetId) as { id: string; status: string } | undefined;
      if (!rev) return { kind: "not_found" as const, message: "Image revision not found" };
      if (rev.status !== "accepted") {
        return {
          kind: "conflict" as const,
          message: `Cannot restore ${rev.status} revision; only previously accepted revisions can be restored`,
          actualHead: asset.head_revision_id,
        };
      }
      if (asset.head_revision_id !== expectedHeadRevisionId) {
        return {
          kind: "conflict" as const,
          message: "Image head revision changed; reload before restoring",
          actualHead: asset.head_revision_id,
        };
      }
      const now = new Date().toISOString();
      const headUpd = this.db
        .prepare("UPDATE image_assets SET head_revision_id = ?, updated_at = ? WHERE id = ? AND head_revision_id = ?")
        .run(revisionId, now, assetId, expectedHeadRevisionId);
      if (headUpd.changes !== 1) {
        return { kind: "conflict" as const, message: "Image head revision changed; reload before restoring", actualHead: asset.head_revision_id };
      }
      return { kind: "ok" as const, headRevisionId: revisionId };
    });
    return tx();
  }
}
