import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

// N=2^14, r=8 -> 16 MiB per hash (r*128*N = 8*128*16384). The old comment
// claimed 128 MiB; the actual cost was always 16 MiB. The important part is
// that this no longer runs synchronously: scryptSync blocked the event loop
// for the full KDF on every login, stalling active SSE streams and worker
// lease renewals.
export const SCRYPT_PARAMS = { N: 2 ** 14, r: 8, p: 1, maxmem: 512 * 1024 * 1024 };
const KEYLEN = 64;

const scryptAsync = promisify(scrypt) as (
  password: string | Buffer,
  salt: string | Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

export interface PasswordHash {
  hash: string;
  salt: string;
}

export async function hashPassword(password: string): Promise<PasswordHash> {
  const salt = randomBytes(16).toString("hex");
  const derived = await scryptAsync(password.normalize("NFKC"), salt, KEYLEN, SCRYPT_PARAMS);
  return { hash: derived.toString("hex"), salt };
}

export async function verifyPassword(password: string, stored: PasswordHash): Promise<boolean> {
  const derived = await scryptAsync(password.normalize("NFKC"), stored.salt, KEYLEN, SCRYPT_PARAMS);
  const expected = Buffer.from(stored.hash, "hex");
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}

export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

export function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function newSetupSecret(): string {
  return randomBytes(24).toString("base64url");
}

export function hashSetupSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}
