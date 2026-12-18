import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export interface ServerConfig {
  dataDir: string;
  host: string;
  port: number;
  masterKeyPath: string | null;
  webRoot: string | null;
  logLevel: string;
  trustProxy: boolean;
}

export function loadConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  const env = process.env;
  const dataDir = overrides.dataDir ?? env["NOESIS_DATA_DIR"] ?? join(process.cwd(), ".noesis");
  const host = overrides.host ?? env["NOESIS_HOST"] ?? "127.0.0.1";
  const port = overrides.port ?? Number(env["NOESIS_PORT"] ?? "8787");
  const masterKeyPath = overrides.masterKeyPath ?? env["NOESIS_MASTER_KEY"] ?? null;
  const webRoot = overrides.webRoot ?? env["NOESIS_WEB_ROOT"] ?? null;
  const logLevel = overrides.logLevel ?? env["NOESIS_LOG_LEVEL"] ?? "info";
  const trustProxy = overrides.trustProxy ?? env["NOESIS_TRUST_PROXY"] === "1";

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`NOESIS_PORT must be an integer 0-65535 (0 = random), got ${env["NOESIS_PORT"]}`);
  }

  return { dataDir, host, port, masterKeyPath, webRoot, logLevel, trustProxy };
}

/**
 * Resolve the master key used to encrypt stored secrets. The key lives
 * outside the data volume. Startup fails clearly if it is unusable.
 */
export function resolveMasterKey(config: ServerConfig): Buffer {
  if (config.masterKeyPath) {
    if (!existsSync(config.masterKeyPath)) {
      throw new Error(`Master key file not found: ${config.masterKeyPath}. Provide NOESIS_MASTER_KEY or generate one outside the data volume.`);
    }
    const content = readFileSync(config.masterKeyPath, "utf8").trim();
    if (content.length < 32) {
      throw new Error(`Master key at ${config.masterKeyPath} is too short (need >= 32 chars).`);
    }
    return Buffer.from(content, "utf8");
  }
  const inline = process.env["NOESIS_MASTER_KEY_INLINE"];
  if (inline && inline.length >= 32) {
    return Buffer.from(inline, "utf8");
  }
  throw new Error(
    "No master key configured. Set NOESIS_MASTER_KEY to a file path (recommended, outside the data volume) or NOESIS_MASTER_KEY_INLINE (>= 32 chars). Secrets cannot be encrypted without it.",
  );
}

export function resolveWebRoot(config: ServerConfig): string | null {
  if (config.webRoot) {
    const webRoot = resolve(config.webRoot);
    if (!existsSync(webRoot)) {
      throw new Error(`Web root not found: ${config.webRoot}. Build the client or set NOESIS_WEB_ROOT.`);
    }
    return webRoot;
  }
  // Default: look for the built client relative to this module.
  const candidates = [
    join(process.cwd(), "apps/web/dist"),
    join(process.cwd(), "web"),
    join(import.meta.dirname, "../../web"),
    join(import.meta.dirname, "../../../apps/web/dist"),
  ];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "index.html"))) return candidate;
  }
  return null;
}
