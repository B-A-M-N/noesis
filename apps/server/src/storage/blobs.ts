import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync, statSync, renameSync } from "node:fs";
import { join } from "node:path";

/**
 * Private content-addressed blob store. Blobs live outside the static web
 * root. Writes are atomic via a temporary file + rename.
 */
export class BlobStore {
  constructor(private readonly root: string) {
    mkdirSync(join(root, "blobs"), { recursive: true });
  }

  private pathFor(hash: string): string {
    return join(this.root, "blobs", hash.slice(0, 2), hash);
  }

  put(data: Uint8Array | string): string {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    const hash = createHash("sha256").update(bytes).digest("hex");
    const path = this.pathFor(hash);
    if (!existsSync(path)) {
      mkdirSync(join(this.root, "blobs", hash.slice(0, 2)), { recursive: true });
      const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
      writeFileSync(tmp, bytes);
      renameSync(tmp, path);
    }
    return hash;
  }
  get(hash: string): Uint8Array | null {
    const path = this.pathFor(hash);
    if (!existsSync(path)) return null;
    return new Uint8Array(readFileSync(path));
  }

  getText(hash: string): string | null {
    const data = this.get(hash);
    return data ? new TextDecoder("utf-8", { fatal: false }).decode(data) : null;
  }

  exists(hash: string): boolean {
    return existsSync(this.pathFor(hash));
  }

  size(hash: string): number {
    const path = this.pathFor(hash);
    if (!existsSync(path)) return 0;
    return statSync(path).size;
  }

  /** List all blob hashes (for backup/restore and orphan cleanup). */
  list(): string[] {
    const out: string[] = [];
    const root = join(this.root, "blobs");
    if (!existsSync(root)) return out;
    for (const prefix of readdirSync(root)) {
      const dir = join(root, prefix);
      if (!statSync(dir).isDirectory()) continue;
      for (const file of readdirSync(dir)) {
        out.push(file);
      }
    }
    return out;
  }

  remove(hash: string): void {
    rmSync(this.pathFor(hash), { force: true });
  }
}
