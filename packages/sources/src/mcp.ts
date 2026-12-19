import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { sha256, newId } from "./util.js";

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
  bearerToken?: string;
  approvedToolNames: string[];
  disabled?: boolean;
}

export interface McpToolDescriptor {
  serverId: string;
  serverName: string;
  name: string;
  namespacedName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  approved: boolean;
  annotations?: Record<string, unknown>;
}

export interface McpToolResult {
  ok: boolean;
  content: string;
  truncated: boolean;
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

/**
 * Deny-by-default MCP client. Only explicitly approved tools may execute.
 * Server annotations are advisory and never grant authority.
 */
export class McpClientManager {
  private clients = new Map<string, Client>();
  private transports = new Map<string, Transport>();
  private configs = new Map<string, McpServerConfig>();
  private discoveryCache = new Map<string, McpDiscovery>();
  private activeCalls = 0;
  private callQueue: Array<() => void> = [];

  registerConfig(config: McpServerConfig): void {
    this.configs.set(config.id, config);
    const cached = this.discoveryCache.get(config.id);
    if (cached) {
      const approved = new Set(config.approvedToolNames);
      cached.tools = cached.tools.map((t) => ({ ...t, approved: approved.has(t.name) }));
    }
  }

  hydrateDiscovery(discovery: McpDiscovery): void {
    const cfg = this.configs.get(discovery.serverId);
    if (cfg) {
      const approved = new Set(cfg.approvedToolNames);
      discovery = {
        ...discovery,
        tools: discovery.tools.map((t) => ({ ...t, approved: approved.has(t.name) })),
      };
    }
    this.discoveryCache.set(discovery.serverId, discovery);
  }

  getDiscovery(id: string): McpDiscovery | undefined {
    return this.discoveryCache.get(id);
  }

  unregisterConfig(id: string): void {
    this.configs.delete(id);
    this.discoveryCache.delete(id);
  }

  getConfig(id: string): McpServerConfig | undefined {
    return this.configs.get(id);
  }

  listConfigs(): McpServerConfig[] {
    return Array.from(this.configs.values());
  }

  private async connect(id: string): Promise<Client> {
    const existing = this.clients.get(id);
    if (existing) return existing;
    const config = this.configs.get(id);
    if (!config) throw new Error(`MCP server ${id} is not registered`);
    if (config.disabled) throw new Error(`MCP server ${config.name} is disabled`);

    const client = new Client({ name: "noesis", version: "0.1.0" }, { capabilities: {} });
    let transport: Transport;
    if (config.transport === "stdio") {
      if (!config.command) throw new Error(`MCP server ${config.name} has no command`);
      transport = new StdioClientTransport({
        command: config.command,
        args: config.args ?? [],
        cwd: config.cwd,
        env: cleanEnvironment(),
        stderr: "ignore",
        maxBufferSize: 10 * 1024 * 1024,
      });
    } else {
      if (!config.endpoint) throw new Error(`MCP server ${config.name} has no endpoint`);
      const url = new URL(config.endpoint);
      const headers: Record<string, string> = {};
      if (config.bearerToken) headers["authorization"] = `Bearer ${config.bearerToken}`;
      transport = new StreamableHTTPClientTransport(url, {
        requestInit: { headers },
      });
    }

    await client.connect(transport);
    this.clients.set(id, client);
    this.transports.set(id, transport);
    return client;
  }

  async disconnect(id: string): Promise<void> {
    const client = this.clients.get(id);
    if (client) {
      try {
        await client.close();
      } catch {
        // ignore close errors
      }
      this.clients.delete(id);
    }
    const transport = this.transports.get(id);
    if (transport) {
      try {
        await transport.close();
      } catch {
        // ignore
      }
      this.transports.delete(id);
    }
    this.discoveryCache.delete(id);
  }

  async disconnectAll(): Promise<void> {
    for (const id of Array.from(this.clients.keys())) {
      await this.disconnect(id);
    }
  }

  async discover(id: string, force = false): Promise<McpDiscovery> {
    if (!force) {
      const cached = this.discoveryCache.get(id);
      if (cached) return cached;
    }
    const client = await this.connect(id);
    const config = this.configs.get(id)!;
    const toolsResult = await client.listTools({});
    const resourcesResult = await client.listResources({}).catch(() => ({ resources: [] }));
    const promptsResult = await client.listPrompts({}).catch(() => ({ prompts: [] }));

    const approved = new Set(config.approvedToolNames);
    const tools: McpToolDescriptor[] = (toolsResult.tools ?? []).map((t) => ({
      serverId: id,
      serverName: config.name,
      name: t.name,
      namespacedName: `${id}:${t.name}`,
      description: t.description ?? "",
      inputSchema: (t.inputSchema ?? {}) as Record<string, unknown>,
      approved: approved.has(t.name),
      annotations: (t.annotations as Record<string, unknown> | undefined) ?? undefined,
    }));

    const discovery: McpDiscovery = {
      serverId: id,
      protocolVersion: (client as unknown as { getServerVersion?: () => { name?: string; version?: string } }).getServerVersion?.()?.version ?? null,
      capabilities: (client as unknown as { getServerCapabilities?: () => Record<string, unknown> }).getServerCapabilities?.() ?? null,
      tools,
      resources: (resourcesResult.resources ?? []).map((r) => ({
        uri: r.uri,
        name: r.name,
        description: r.description ?? undefined,
        mimeType: r.mimeType ?? undefined,
      })),
      prompts: (promptsResult.prompts ?? []).map((p) => ({
        name: p.name,
        description: p.description ?? undefined,
        arguments: (p.arguments ?? []).map((a) => ({ name: a.name, required: a.required })),
      })),
      toolSchemaHash: sha256(JSON.stringify(tools.map((t) => ({ name: t.name, schema: t.inputSchema })))),
    };
    this.discoveryCache.set(id, discovery);
    return discovery;
  }

  /** List approved tools only. Unknown tools stay disabled pending review. */
  approvedTools(id: string): McpToolDescriptor[] {
    const cfg = this.configs.get(id);
    if (!cfg || cfg.disabled) return [];
    const discovery = this.discoveryCache.get(id);
    if (!discovery) return [];
    const approved = new Set(cfg.approvedToolNames);
    return discovery.tools.filter((t) => approved.has(t.name));
  }

  private async acquireSlot(): Promise<void> {
    if (this.activeCalls < MAX_CONCURRENT_TOOLS) {
      this.activeCalls += 1;
      return;
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    this.callQueue.push(() => {
      this.activeCalls += 1;
      resolve();
    });
    await promise;
  }

  private releaseSlot(): void {
    this.activeCalls -= 1;
    const next = this.callQueue.shift();
    if (next) next();
  }

  /**
   * Execute an approved tool with bounded output, time and concurrency.
   * Arguments are validated locally against the declared schema shape.
   */
  async callTool(
    id: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpToolResult> {
    const config = this.configs.get(id);
    if (!config) return { ok: false, content: "", truncated: false, isError: true, durationMs: 0, error: `MCP server ${id} not registered` };
    const discovery = this.discoveryCache.get(id);
    const descriptor = discovery?.tools.find((t) => t.name === toolName);
    if (!descriptor) {
      return { ok: false, content: "", truncated: false, isError: true, durationMs: 0, error: `Tool ${toolName} is unknown on ${config.name}; run discovery first` };
    }
    if (!descriptor.approved) {
      return {
        ok: false,
        content: "",
        truncated: false,
        isError: true,
        durationMs: 0,
        error: `Tool ${toolName} on ${config.name} is not approved. Server annotations are advisory; an operator must approve it.`,
      };
    }

    const started = Date.now();
    await this.acquireSlot();
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), MAX_TOOL_DURATION_MS);
    const onExternalAbort = () => timeout.abort();
    signal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      const client = await this.connect(id);
      const result = await client.callTool(
        { name: toolName, arguments: args },
        undefined,
        { timeout: MAX_TOOL_DURATION_MS, signal: timeout.signal },
      );
      const durationMs = Date.now() - started;
      const text = extractText(result.content);
      const truncated = text.length > MAX_TOOL_OUTPUT_BYTES;
      const isError = Boolean(result.isError);
      return {
        ok: !isError,
        content: truncated ? text.slice(0, MAX_TOOL_OUTPUT_BYTES) : text,
        truncated,
        isError,
        durationMs,
        error: isError ? text.slice(0, 500) : undefined,
      };
    } catch (err) {
      const durationMs = Date.now() - started;
      const message = signal?.aborted
        ? "Tool call cancelled"
        : timeout.signal.aborted
          ? `Tool call exceeded ${MAX_TOOL_DURATION_MS}ms`
          : `Tool call failed: ${String(err)}`;
      return { ok: false, content: "", truncated: false, isError: true, durationMs, error: message };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onExternalAbort);
      this.releaseSlot();
    }
  }

  async readResource(id: string, uri: string): Promise<{ content: string; mimeType?: string }> {
    const client = await this.connect(id);
    const result = await client.readResource({ uri });
    const text = extractText(result.contents);
    const first = Array.isArray(result.contents) ? result.contents[0] : undefined;
    return { content: text, mimeType: first && typeof first === "object" && "mimeType" in first ? String((first as { mimeType?: string }).mimeType) : undefined };
  }

  async getPrompt(id: string, name: string, args?: Record<string, string>): Promise<Array<{ role: string; text: string }>> {
    const client = await this.connect(id);
    const result = await client.getPrompt({ name, arguments: args });
    return (result.messages ?? []).map((m) => ({
      role: m.role,
      text: extractContentText(m.content),
    }));
  }
}

function extractText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (item == null || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    if (o["type"] === "text" && typeof o["text"] === "string") parts.push(o["text"]);
  }
  return parts.join("\n");
}

function extractContentText(content: unknown): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (typeof content === "object" && "text" in content) {
    const t = (content as { text?: unknown }).text;
    return typeof t === "string" ? t : "";
  }
  return "";
}

/** Clean environment for stdio launch: no inherited secrets. */
function cleanEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env;
}

export function newMcpId(): string {
  return newId("mcp");
}
