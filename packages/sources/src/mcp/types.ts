/** Shared MCP types and tuning constants (G-4 decomposition).
 * Extracted verbatim from mcp.ts; the facade re-exports everything so
 * external import surface is unchanged. */

export const STDERR_TAIL_BYTES = 64 * 1024;

export const MAX_TOOL_OUTPUT_BYTES = 256 * 1024;
export const MAX_TOOL_DURATION_MS = 60_000;
export const MAX_CONCURRENT_TOOLS = 2;

export interface McpServerConfig {
  id: string;
  name: string;
  transport: "stdio" | "streamable_http";
  endpoint?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  /** Operator-profile bounded environment additions (never browser-supplied). */
  env?: Record<string, string>;
  bearerToken?: string;
  approvedToolNames: string[];
  disabled?: boolean;
  /** Per-server tool-call ceiling in ms (audit P1): long-poll wait/build
   * tools need minutes, not the 60 s global default. Unset → default. */
  toolTimeoutMs?: number;
}

export interface McpToolDescriptor {
  serverId: string;
  serverName: string;
  name: string;
  namespacedName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  schemaHash?: string;
  approved: boolean;
  annotations?: Record<string, unknown>;
}

export interface McpToolResult {
  ok: boolean;
  content: string;
  structuredContent?: unknown;
  truncated: boolean;
  peerTruncated?: boolean;
  hostTruncated?: boolean;
  isError: boolean;
  durationMs: number;
  error?: string;
}

export interface McpDiscovery {
  serverId: string;
  protocolVersion: string | null;
  capabilities: Record<string, unknown> | null;
  tools: McpToolDescriptor[];
  resources: Array<{ uri: string; name: string; description?: string; mimeType?: string }>;
  prompts: Array<{ name: string; description?: string; arguments?: Array<{ name: string; required?: boolean }> }>;
  toolSchemaHash: string;
}
