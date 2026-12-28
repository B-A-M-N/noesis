// Installed MCP server discovery (P1 cost/MCP workstream): read known local
// MCP configuration sources on the Noesis host and propose launch profiles.
// Single responsibility: filesystem scan + normalization. No launches, no
// registrations — the operator confirms through the existing Settings flow,
// and stdio launch authority stays server-owned.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface DiscoveredMcpServer {
  /** Which config source it came from, e.g. "claude-desktop". */
  source: string;
  /** Configuration file path the entry was read from. */
  configPath: string;
  /** Name as configured in that source. */
  name: string;
  transport: "stdio" | "http";
  /** stdio: command + args from the config. http: URL. */
  command?: string;
  args?: string[];
  url?: string;
  /** Keys of env vars the entry references (values NEVER returned). */
  envKeys: string[];
}

interface RawServerEntry {
  command?: unknown;
  args?: unknown;
  url?: unknown;
  env?: unknown;
}

function normalizeEntry(
  source: string,
  configPath: string,
  name: string,
  raw: RawServerEntry,
): DiscoveredMcpServer | null {
  const envKeys =
    raw.env != null && typeof raw.env === "object" && !Array.isArray(raw.env)
      ? Object.keys(raw.env as Record<string, unknown>).slice(0, 24)
      : [];
  if (typeof raw.command === "string" && raw.command.length > 0) {
    const args = Array.isArray(raw.args) ? raw.args.filter((a): a is string => typeof a === "string").slice(0, 32) : [];
    return { source, configPath, name, transport: "stdio", command: raw.command, args, envKeys };
  }
  if (typeof raw.url === "string" && /^https?:\/\//.test(raw.url)) {
    return { source, configPath, name, transport: "http", url: raw.url, envKeys };
  }
  return null;
}

/** Flatten a `{"mcpServers": {name: entry}}` or `{name: entry}` map. */
function readServerMap(
  source: string,
  configPath: string,
  parsed: unknown,
  containerKey?: string,
): DiscoveredMcpServer[] {
  if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const obj = parsed as Record<string, unknown>;
  const map = (containerKey && obj[containerKey] != null ? obj[containerKey] : obj) as Record<string, unknown>;
  const out: DiscoveredMcpServer[] = [];
  for (const [name, value] of Object.entries(map).slice(0, 64)) {
    if (value == null || typeof value !== "object" || Array.isArray(value)) continue;
    const normalized = normalizeEntry(source, configPath, name, value as RawServerEntry);
    if (normalized) out.push(normalized);
  }
  return out;
}

function readJsonFile(path: string): unknown {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** Parse a Codex `config.toml` [mcp_servers] section into the same shape as
 * `JSON.parse` of a claude-style config, so the importer handles the file it
 * already lists (audit P1: `.toml` was fed to `JSON.parse` and silently
 * yielded nothing). Minimal, dependency-free: only recognizes the
 * `[mcp_servers.<alias>]` table with `command`/`args`/`env` scalars. */
function readTomlMcpServers(path: string): { mcpServers: Record<string, unknown> } | null {
  if (!existsSync(path)) return null;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const out: Record<string, Record<string, unknown>> = {};
  let current: string | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const table = /^\[mcp_servers\.([A-Za-z0-9_-]+)\]$/.exec(line);
    if (table) {
      current = table[1] ?? null;
      if (current) out[current] = {};
      continue;
    }
    if (!current || line.startsWith("#") || line.length === 0) continue;
    // Leave any OTHER section: stop attributing keys to the server.
    if (line.startsWith("[")) {
      current = null;
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    const key = kv[1] ?? "";
    const raw = kv[2]!.trim();
    // Snapshot the table name: TS cannot narrow the loop-mutated `current`.
    const tableKey: string = current;
    const entry = out[tableKey] as Record<string, unknown>;
    if (raw.startsWith('"') && raw.endsWith('"')) {
      entry[key] = raw.slice(1, -1);
    } else if (raw.startsWith("[") && raw.endsWith("]")) {
      // TOML array: bare words or quoted strings.
      entry[key] = raw
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
        .map((s) => (s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s));
    } else if (raw === "true" || raw === "false") {
      entry[key] = raw === "true";
    } else {
      entry[key] = raw;
    }
  }
  return Object.keys(out).length > 0 ? { mcpServers: out } : null;
}

interface SourceSpec {
  id: string;
  paths: (home: string) => string[];
  containerKey?: string;
}

const SOURCES: SourceSpec[] = [
  {
    id: "claude-desktop",
    paths: (home) => [
      join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json"),
      join(home, ".config", "Claude", "claude_desktop_config.json"),
    ],
    containerKey: "mcpServers",
  },
  {
    id: "claude-code",
    paths: (home) => [join(home, ".claude.json"), join(home, ".claude", "settings.json")],
    containerKey: "mcpServers",
  },
  {
    id: "codex",
    paths: (home) => [join(home, ".codex", "config.json"), join(home, ".codex", "config.toml")],
    containerKey: "mcpServers",
  },
  {
    id: "mcp-json",
    paths: (home) => [join(home, ".mcp.json")],
    containerKey: "mcpServers",
  },
  {
    id: "opencode",
    paths: (home) => [join(home, ".config", "opencode", "config.json")],
    containerKey: "mcp",
  },
];

/**
 * Scan all known sources; never throws. Entries from unreadable or missing
 * files are simply absent. Results are capped per source (64) and in total.
 */
export function discoverInstalledMcpServers(home: string = homedir()): DiscoveredMcpServer[] {
  const out: DiscoveredMcpServer[] = [];
  for (const spec of SOURCES) {
    for (const path of spec.paths(home)) {
      // Audit P1: Codex lists a TOML config the old code fed to JSON.parse —
      // silent zero discovery. Parse `.toml` with the TOML reader instead.
      const parsed = path.endsWith(".toml") ? readTomlMcpServers(path) : readJsonFile(path);
      const found = readServerMap(spec.id, path, parsed, spec.containerKey);
      out.push(...found);
      if (out.length >= 256) return out.slice(0, 256);
    }
  }
  return out;
}

/** Resolve a discovered entry's referenced env values from the SOURCE config
 * (server-side only — values must never reach the client). Absent source
 * values fall back to the host process env; unresolved keys are omitted. */
export function resolveDiscoveredEnv(entry: DiscoveredMcpServer): Record<string, string> {
  const env: Record<string, string> = {};
  const parsed = readJsonFile(entry.configPath);
  const container =
    parsed != null && typeof parsed === "object"
      ? ((parsed as Record<string, unknown>)[entry.source === "opencode" ? "mcp" : "mcpServers"] as
          | Record<string, unknown>
          | undefined)
      : undefined;
  const raw =
    container != null && typeof container[entry.name] === "object" && container[entry.name] !== null
      ? ((container[entry.name] as Record<string, unknown>)["env"] as Record<string, unknown> | undefined)
      : undefined;
  for (const key of entry.envKeys) {
    const fromSource = raw != null && typeof raw[key] === "string" ? (raw[key] as string) : undefined;
    const value = fromSource ?? process.env[key];
    if (value != null) env[key] = value;
  }
  return env;
}
