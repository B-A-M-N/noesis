import { createHash } from "node:crypto";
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
  allowRemoteServicePrincipals: boolean;
}

/**
 * Operator-defined MCP stdio launch profile (§F): the operator — never the
 * browser — owns the executable, arguments, working directory and bounded
 * environment for local stdio servers. The browser may only reference a
 * profile ID; the server resolves the launch details from this registry.
 */
export interface McpLaunchProfile {
  id: string;
  command: string;
  args: string[];
  cwd: string | null;
  env: Record<string, string>;
}

/** THE canonical launch-profile fingerprint (P0-3): every hashing site —
 * import-installed, manual registration, and startup hydration — must call
 * this, or a field mismatch (e.g. one site omitting `cwd`) silently
 * auto-disables every imported stdio server on restart. Shape includes cwd
 * explicitly as null so `JSON.stringify` key order and presence agree. */
export function hashMcpLaunchProfile(profile: {
  command: string;
  args: string[];
  cwd?: string | null;
  env?: Record<string, string> | null;
}): string {
  return createHash("sha256")
    .update(JSON.stringify({ command: profile.command, args: profile.args, cwd: profile.cwd ?? null, env: profile.env ?? {} }))
    .digest("hex");
}

/** Load operator launch profiles from the data dir; empty when the file is absent. */
export function loadMcpLaunchProfiles(dataDir: string): McpLaunchProfile[] {
  const path = join(dataDir, "mcp-launch-profiles.json");
  if (!existsSync(path)) return [];
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!Array.isArray(raw)) return [];
    const out: McpLaunchProfile[] = [];
    for (const item of raw) {
      if (item == null || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const id = typeof rec["id"] === "string" ? rec["id"] : null;
      const command = typeof rec["command"] === "string" ? rec["command"] : null;
      if (!id || !command) continue;
      const args = Array.isArray(rec["args"]) ? rec["args"].filter((a): a is string => typeof a === "string") : [];
      const cwd = typeof rec["cwd"] === "string" ? rec["cwd"] : null;
      const env: Record<string, string> = {};
      if (rec["env"] != null && typeof rec["env"] === "object" && !Array.isArray(rec["env"])) {
        for (const [k, v] of Object.entries(rec["env"] as Record<string, unknown>)) {
          if (typeof v === "string") env[k] = v;
        }
      }
      out.push({ id, command, args, cwd, env });
    }
    return out;
  } catch {
    return [];
  }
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
  const allowRemoteServicePrincipals = overrides.allowRemoteServicePrincipals ?? env["NOESIS_ALLOW_REMOTE_SERVICE_PRINCIPALS"] === "1";

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`NOESIS_PORT must be an integer 0-65535 (0 = random), got ${env["NOESIS_PORT"]}`);
  }

  return { dataDir, host, port, masterKeyPath, webRoot, logLevel, trustProxy, allowRemoteServicePrincipals };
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
