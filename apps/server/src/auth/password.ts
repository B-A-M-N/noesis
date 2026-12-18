import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export const SCRYPT_PARAMS = { N: 2 ** 14, r: 8, p: 1, maxmem: 512 * 1024 * 1024 }; // memory-hard: 128 MiB per hash
const KEYLEN = 64;

export interface PasswordHash {
  hash: string;
  salt: string;
}

export function hashPassword(password: string): PasswordHash {
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(password.normalize("NFKC"), salt, KEYLEN, SCRYPT_PARAMS);
  return { hash: derived.toString("hex"), salt };
}

export function verifyPassword(password: string, stored: PasswordHash): boolean {
  const derived = scryptSync(password.normalize("NFKC"), stored.salt, KEYLEN, SCRYPT_PARAMS);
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
