import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const ALGO = "aes-256-gcm";
const IV_LEN = 12;
const TAG_LEN = 16;

/**
 * Encrypt stored provider secrets with the master key. Ciphertext format:
 * base64(iv || tag || ciphertext). The master key never leaves the server.
 */
export class SecretVault {
  private readonly key: Buffer;

  constructor(masterKey: Buffer) {
    if (masterKey.length < 32) {
      throw new Error("Master key must be at least 32 bytes");
    }
    // Derive a fixed 32-byte key so any master key length works with AES-256-GCM.
    this.key = createHash("sha256").update(masterKey).digest();
  }

  encrypt(plaintext: string): string {
    const iv = randomBytes(IV_LEN);
    const cipher = createCipheriv(ALGO, this.key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, encrypted]).toString("base64");
  }

  decrypt(ciphertext: string): string {
    const buf = Buffer.from(ciphertext, "base64");
    if (buf.length < IV_LEN + TAG_LEN) {
      throw new Error("Ciphertext too short");
    }
    const iv = buf.subarray(0, IV_LEN);
    const tag = buf.subarray(IV_LEN, IV_LEN + TAG_LEN);
    const encrypted = buf.subarray(IV_LEN + TAG_LEN);
    const decipher = createDecipheriv(ALGO, this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
  }
}

/** Redact secrets from any structure before logging or responding. */
export function redactSecrets(obj: unknown): unknown {
  if (obj == null || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) return obj.map(redactSecrets);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    const lower = key.toLowerCase();
    if (
      lower.includes("secret") ||
      lower.includes("password") ||
      lower.includes("api_key") ||
      lower.includes("apikey") ||
      lower.includes("token") ||
      lower.includes("credential") ||
      lower.includes("authorization") ||
      // Audit F-5: additional credential-bearing key names not covered by
      // the original blocklist (e.g. PEM material, bearer headers, OAuth
      // client credentials).
      lower.includes("private_key") ||
      lower.includes("privatekey") ||
      lower.includes("bearer") ||
      lower.includes("client_secret") ||
      lower.includes("clientsecret")
    ) {
      out[key] = "[redacted]";
    } else {
      out[key] = redactSecrets(value);
    }
  }
  return out;
}
