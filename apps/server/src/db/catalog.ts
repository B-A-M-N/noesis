import type Database from "better-sqlite3";
import { newId } from "@noesis/sources/util";

export class CatalogStore {
  constructor(private readonly db: Database.Database) {}

  createConnection(input: {
    name: string;
    kind: string;
    baseUrl: string;
    secretRef: string | null;
    modelIds: string[];
    defaultModelId: string | null;
    ownerUserId?: string | null;
  }): string {
    const id = newId("conn");
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO connections (id, name, kind, base_url, secret_ref, model_ids_json, default_model_id, enabled, owner_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    ).run(id, input.name, input.kind, input.baseUrl, input.secretRef, JSON.stringify(input.modelIds), input.defaultModelId, input.ownerUserId ?? null, now, now);
    for (const modelId of input.modelIds) {
      this.db
        .prepare("INSERT INTO models (id, connection_id, model_id) VALUES (?, ?, ?) ON CONFLICT(connection_id, model_id) DO NOTHING")
        .run(newId("mdl"), id, modelId);
    }
    return id;
  }

  getConnection(id: string): Record<string, unknown> | null {
    return this.db.prepare("SELECT * FROM connections WHERE id = ?").get(id) as Record<string, unknown> | null;
  }

  listConnections(userId?: string): Array<Record<string, unknown>> {
    if (userId != null) {
      return this.db
        .prepare("SELECT * FROM connections WHERE owner_user_id = ? OR owner_user_id IS NULL ORDER BY created_at")
        .all(userId) as Array<Record<string, unknown>>;
    }
    return this.db.prepare("SELECT * FROM connections ORDER BY created_at").all() as Array<Record<string, unknown>>;
  }

  updateConnection(
    id: string,
    patch: { name?: string; baseUrl?: string; secretRef?: string | null; modelIds?: string[]; defaultModelId?: string | null; enabled?: boolean },
  ): void {
    const fields: string[] = ["updated_at = ?"];
    const values: unknown[] = [new Date().toISOString()];
    if (patch.name != null) { fields.push("name = ?"); values.push(patch.name); }
    if (patch.baseUrl != null) { fields.push("base_url = ?"); values.push(patch.baseUrl); }
    if (patch.secretRef !== undefined) { fields.push("secret_ref = ?"); values.push(patch.secretRef); }
    if (patch.modelIds != null) { fields.push("model_ids_json = ?"); values.push(JSON.stringify(patch.modelIds)); }
    if (patch.defaultModelId !== undefined) { fields.push("default_model_id = ?"); values.push(patch.defaultModelId); }
    if (patch.enabled != null) { fields.push("enabled = ?"); values.push(patch.enabled ? 1 : 0); }
    values.push(id);
    this.db.prepare(`UPDATE connections SET ${fields.join(", ")} WHERE id = ?`).run(...values);
  }

  deleteConnection(id: string): void {
    this.db.prepare("DELETE FROM connections WHERE id = ?").run(id);
  }

  /** Current monotonically increasing configuration revision. */
  getConnectionRevision(id: string): number | null {
    const row = this.db.prepare("SELECT config_revision FROM connections WHERE id = ?").get(id) as
      | { config_revision: number }
      | undefined;
    return row?.config_revision ?? null;
  }

  /**
   * Bump the connection revision transactionally and return the new value.
   * Called inside the same transaction as every identity-affecting change
   * (endpoint, protocol, credential, enablement) so any concurrent reader
   * either sees the old config with the old revision or the new config with
   * the new revision — never a mixture.
   */
  bumpConnectionRevision(id: string): number {
    const bump = this.db.transaction(() => {
      this.db
        .prepare("UPDATE connections SET config_revision = config_revision + 1, updated_at = ? WHERE id = ?")
        .run(new Date().toISOString(), id);
      return this.getConnectionRevision(id)!;
    });
    return bump();
  }

  setConnectionModels(
    id: string,
    modelIds: string[],
    defaultModelId: string | null | undefined,
    options: {
      mode?: "replace" | "merge";
      capabilities?: Array<{
        modelId: string;
        displayName?: string | null;
        contextTokens?: number | null;
        maxOutputTokens?: number | null;
        reasoning?: Record<string, unknown> | null;
        vision?: boolean | null;
        tools?: boolean | null;
        structuredOutput?: boolean | null;
        pricing?: Record<string, unknown> | null;
        imageCapabilities?: Record<string, unknown> | null;
      }>;
    } = {},
  ): { defaultModelId: string | null; models: Array<Record<string, unknown>> } {
    const now = new Date().toISOString();
    const mode = options.mode ?? "replace";
    const caps = options.capabilities ?? [];

    const uniqueSet = new Set(modelIds);
    if (uniqueSet.size !== modelIds.length) {
      throw new Error("Duplicate model IDs in catalog submission");
    }

    const tx = this.db.transaction(() => {
      const conn = this.db
        .prepare("SELECT default_model_id, model_ids_json FROM connections WHERE id = ?")
        .get(id) as { default_model_id: string | null; model_ids_json: string } | undefined;
      if (!conn) throw new Error("Connection not found");

      const existingRows = this.db
        .prepare("SELECT id, model_id FROM models WHERE connection_id = ?")
        .all(id) as Array<{ id: string; model_id: string }>;
      const existingByModelId = new Map(existingRows.map((r) => [r.model_id, r.id]));

      const finalModelIds =
        mode === "merge"
          ? [...new Set([...existingRows.map((r) => r.model_id), ...modelIds])]
          : [...modelIds];
      const finalSet = new Set(finalModelIds);

      for (const cap of caps) {
        if (!finalSet.has(cap.modelId)) {
          throw new Error(`Capability entry references model "${cap.modelId}" outside the submitted catalog`);
        }
      }

      let resolvedDefault: string | null;
      if (defaultModelId === undefined) {
        resolvedDefault = conn.default_model_id && finalSet.has(conn.default_model_id) ? conn.default_model_id : null;
      } else if (defaultModelId === null) {
        resolvedDefault = null;
      } else {
        if (!finalSet.has(defaultModelId)) {
          throw new Error("Default model must be in the catalog");
        }
        resolvedDefault = defaultModelId;
      }

      if (mode === "replace") {
        for (const row of existingRows) {
          if (!finalSet.has(row.model_id)) {
            this.db.prepare("DELETE FROM models WHERE id = ?").run(row.id);
          }
        }
      }

      for (const modelId of finalModelIds) {
        if (!existingByModelId.has(modelId)) {
          this.db.prepare("INSERT INTO models (id, connection_id, model_id) VALUES (?, ?, ?)").run(newId("mdl"), id, modelId);
        }
      }

      for (const cap of caps) {
        const sets: string[] = ["verified_at = ?"];
        const vals: unknown[] = [now];
        if (cap.displayName !== undefined) { sets.push("display_name = ?"); vals.push(cap.displayName); }
        if (cap.contextTokens !== undefined) { sets.push("context_tokens = ?"); vals.push(cap.contextTokens); }
        if (cap.maxOutputTokens !== undefined) { sets.push("max_output_tokens = ?"); vals.push(cap.maxOutputTokens); }
        if (cap.reasoning !== undefined) { sets.push("reasoning_json = ?"); vals.push(cap.reasoning ? JSON.stringify(cap.reasoning) : null); }
        if (cap.vision !== undefined) { sets.push("vision = ?"); vals.push(cap.vision == null ? null : cap.vision ? 1 : 0); }
        if (cap.tools !== undefined) { sets.push("tools = ?"); vals.push(cap.tools == null ? null : cap.tools ? 1 : 0); }
        if (cap.structuredOutput !== undefined) { sets.push("structured_output = ?"); vals.push(cap.structuredOutput == null ? null : cap.structuredOutput ? 1 : 0); }
        if (cap.pricing !== undefined) { sets.push("pricing_json = ?"); vals.push(cap.pricing ? JSON.stringify(cap.pricing) : null); }
        if (cap.imageCapabilities !== undefined) { sets.push("image_capabilities_json = ?"); vals.push(cap.imageCapabilities ? JSON.stringify(cap.imageCapabilities) : null); }
        vals.push(id, cap.modelId);
        this.db.prepare(`UPDATE models SET ${sets.join(", ")} WHERE connection_id = ? AND model_id = ?`).run(...vals);
      }

      this.db
        .prepare("UPDATE connections SET model_ids_json = ?, default_model_id = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(finalModelIds), resolvedDefault, now, id);

      const persisted = this.db
        .prepare("SELECT * FROM models WHERE connection_id = ? ORDER BY model_id")
        .all(id) as Array<Record<string, unknown>>;
      return { defaultModelId: resolvedDefault, models: persisted };
    });

    return tx();
  }
}
