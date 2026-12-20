import type Database from "better-sqlite3";
import { randomBytes } from "node:crypto";
import { newId } from "@noesis/sources/util";
import { hashSetupSecret } from "../auth/password.js";

export class OwnerStore {
  constructor(private readonly db: Database.Database) {}

  isBootstrapped(): boolean {
    const row = this.db.prepare("SELECT bootstrapped FROM setup_state WHERE id = 1").get() as { bootstrapped: number } | undefined;
    return row != null && row.bootstrapped === 1;
  }

  /**
   * Legacy-snapshot reconciliation (check 7): older backups carry a valid
   * owner but no completed setup_state row. With EXACTLY one owner, setup
   * is complete: mark it transactionally so the restored instance reports
   * bootstrapped=true, no new setup file is written and the original login
   * keeps working. Ambiguous or absent ownership refuses reconciliation.
   */
  reconcileLegacyOwner(): boolean {
    const users = this.db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number };
    if (users.n === 0) return false;
    if (users.n > 1) {
      throw new Error(
        `Refusing startup: ${users.n} owner accounts exist without completed setup state. ` +
          "Inspect the data directory and keep exactly one owner before restarting.",
      );
    }
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO setup_state (id, setup_secret_hash, bootstrapped, created_at) VALUES (1, NULL, 1, ?)
           ON CONFLICT(id) DO UPDATE SET bootstrapped = 1, setup_secret_hash = NULL`,
        )
        .run(new Date().toISOString());
    });
    tx();
    return true;
  }

  getSetupSecretHash(): string | null {
    const row = this.db.prepare("SELECT setup_secret_hash FROM setup_state WHERE id = 1").get() as { setup_secret_hash: string | null } | undefined;
    return row?.setup_secret_hash ?? null;
  }

  markBootstrapped(setupSecretHash: string | null): void {
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO setup_state (id, setup_secret_hash, bootstrapped, created_at) VALUES (1, ?, 1, ?)
       ON CONFLICT(id) DO UPDATE SET setup_secret_hash = excluded.setup_secret_hash, bootstrapped = 1`,
    ).run(setupSecretHash, now);
  }

  /**
   * Issue a fresh one-time setup secret for an unbootstrapped install. Two
   * paths reach here: a genuinely fresh install (no hash yet), or a pending
   * install whose setup file was lost before bootstrap — in the second case
   * the caller invalidates the previous hash first (`clearUnissuedSetupSecret`)
   * so the old value can never complete setup. New secrets come from the
   * Node crypto random source, not Math.random.
   */
  ensureSetupSecretIssued(): string {
    if (this.isBootstrapped()) throw new Error("Setup secret requested for an already-bootstrapped instance");
    const secret = `noesis-setup-${randomBytes(24).toString("base64url")}`;
    const hash = hashSetupSecret(secret);
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO setup_state (id, setup_secret_hash, bootstrapped, created_at) VALUES (1, ?, 0, ?)
       ON CONFLICT(id) DO UPDATE SET setup_secret_hash = excluded.setup_secret_hash`,
    ).run(hash, now);
    return secret;
  }

  /** Discard a hash that was issued but never delivered (failed setup-file write). */
  clearUnissuedSetupSecret(): void {
    if (this.isBootstrapped()) return;
    this.db.prepare("DELETE FROM setup_state WHERE id = 1 AND bootstrapped = 0").run();
  }

  createUser(passwordHash: string, passwordSalt: string): string {
    const id = newId("user");
    const now = new Date().toISOString();
    this.db.prepare(
      "INSERT INTO users (id, password_hash, password_salt, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run(id, passwordHash, passwordSalt, now, now);
    this.db.prepare("INSERT INTO settings (user_id, updated_at) VALUES (?, ?)").run(id, now);
    return id;
  }

  getPrimaryUser(): { id: string; password_hash: string; password_salt: string } | null {
    const row = this.db.prepare("SELECT id, password_hash, password_salt FROM users ORDER BY created_at ASC LIMIT 1").get() as
      | { id: string; password_hash: string; password_salt: string }
      | undefined;
    return row ?? null;
  }

  findByIdempotency(userId: string, key: string): { request_digest: string; response_json: string } | null {
    return this.db
      .prepare("SELECT request_digest, response_json FROM idempotency WHERE user_id = ? AND key = ?")
      .get(userId, key) as { request_digest: string; response_json: string } | null;
  }

  saveIdempotency(userId: string, key: string, digest: string, response: unknown): void {
    this.db
      .prepare(
        "INSERT INTO idempotency (id, user_id, key, request_digest, response_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(newId("idem"), userId, key, digest, JSON.stringify(response), new Date().toISOString());
  }
}
