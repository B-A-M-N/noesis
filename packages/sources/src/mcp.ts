import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { sha256, newId } from "./util.js";
import { McpTransportPool } from "./mcp/transport-pool.js";
import { ConcurrencyLimiter } from "./mcp/call-queue.js";
import { extractText, extractContentText } from "./mcp/diagnostics.js";
import {
  MAX_TOOL_OUTPUT_BYTES,
  MAX_TOOL_DURATION_MS,
  type McpServerConfig,
  type McpToolDescriptor,
  type McpToolResult,
  type McpDiscovery,
} from "./mcp/types.js";

// Public constant/type surface is unchanged (G-4): re-exported verbatim.
export { MAX_TOOL_OUTPUT_BYTES, MAX_TOOL_DURATION_MS } from "./mcp/types.js";
export { MAX_CONCURRENT_TOOLS } from "./mcp/types.js";
export type { McpServerConfig, McpToolDescriptor, McpToolResult, McpDiscovery } from "./mcp/types.js";
/**
 * Deny-by-default MCP client. Only explicitly approved tools may execute.
 * Server annotations are advisory and never grant authority.
 *
 * G-4 decomposition: this facade composes McpTransportPool (connection
 * lifecycle, generation fencing, stderr tails — mcp/transport-pool.ts) and
 * ConcurrencyLimiter (global tool-slot queue — mcp/call-queue.ts). Registry,
 * discovery and authorization stay here. The public API is unchanged:
 * constructor, authorizeCall, registerConfig, unregisterConfig, getConfig,
 * listConfigs, discover, approvedTools, callTool, readResource, getPrompt,
 * disconnect, disconnectAll, getStderrTail, getServerGeneration,
 * wouldAuthorizeCall, hydrateDiscovery.
 */
export class McpClientManager {
  private pool = new McpTransportPool();
  private limiter = new ConcurrencyLimiter();
  private configs = new Map<string, McpServerConfig>();
  private discoveryCache = new Map<string, McpDiscovery>();

  constructor() {
    // The pool fences against THIS registry view: its generation checks read
    // the same configs map this facade mutates.
    this.pool.configsView(this.configs);
  }

  /** Map-compatible view over pooled clients (G-4): the integration suites
   * install SDK doubles via `mcp.clients.set(...)` and assert cache eviction
   * via `mcp.clients.has(...)`. Same map, same semantics — now owned by the
   * pool. Production code must never touch this; use connect()/callTool(). */
  get clients(): Map<string, Client> {
    return this.pool.clientsView;
  }

  /** Map-compatible view over pooled transports (G-4): test-double contract
   * mirroring `clients`; production code uses connect()/disconnect(). */
  get transports(): Map<string, import("@modelcontextprotocol/sdk/shared/transport.js").Transport> {
    return this.pool.transportsView;
  }

  authorizeCall: ((ctx: {
    serverId: string;
    toolName: string;
    origin: "model" | "manual" | "child" | "structured";
    runId?: string | null;
    userId?: string | null;
  }) => boolean) | null = null;

  /**
   * Probe the FULL current authorization for one invocation without any
   * transport effect. Used by the read-only result cache so a cached hit is
   * served only when the SAME call would be authorized to execute now:
   * accepted grant identity, run state, tool approval and scope all
   * rechecked live. Never grants anything by itself.
   */
  wouldAuthorizeCall(ctx: {
    serverId: string;
    toolName: string;
    origin: "model" | "manual" | "child" | "structured";
    runId?: string | null;
    userId?: string | null;
  }): boolean {
    const config = this.configs.get(ctx.serverId);
    if (!config || config.disabled) return false;
    const descriptor = this.discoveryCache.get(ctx.serverId)?.tools.find((t) => t.name === ctx.toolName);
    if (!descriptor?.approved) return false;
    return this.authorizeCall ? this.authorizeCall(ctx) : false;
  }

  /** Current configuration generation for one server (cache identity,
   * round-3 P0 §3): bumped on EVERY registration change — endpoint,
   * credential, profile, approval set, disablement, unregister/re-add.
   * Unknown server = 0. The result cache includes this in stored and
   * in-flight identities so old-identity results can never be served. */
  getServerGeneration(id: string): number {
    return this.pool.getGeneration(id);
  }
  registerConfig(config: McpServerConfig): void {
    const previous = this.configs.get(config.id);
    // Credential/endpoint changes must also retire the warm client (§F):
    // the old transport carries the OLD credential, so a changed bearer
    // token or endpoint would silently keep authenticating as before.
    const credentialChanged =
      previous != null &&
      ((previous.bearerToken ?? "") !== (config.bearerToken ?? "") ||
        (previous.endpoint ?? "") !== (config.endpoint ?? ""));
    this.configs.set(config.id, config);
    // Any registration change bumps the generation so in-flight connects
    // and discovery results from the previous identity retire on completion.
    this.pool.bumpGeneration(config.id);
    const cached = this.discoveryCache.get(config.id);
    if (cached) {
      const approved = new Set(config.approvedToolNames);
      cached.tools = cached.tools.map((t) => ({ ...t, approved: approved.has(t.name) }));
    }
    // A disablement, approval removal, credential or endpoint change must
    // not leave a warm client that callTool-after-wait would happily reuse
    // (audit queue + §F reconciliation): revoke the cached transport so the
    // next connection re-reads current state and re-authenticates.
    if (
      previous &&
      (previous.disabled !== config.disabled ||
        previous.approvedToolNames.join("\u0000") !== config.approvedToolNames.join("\u0000") ||
        credentialChanged)
    ) {
      // Warm-client teardown lives in the pool (§F reconciliation): revoke
      // the cached transport so the next connection re-reads current state
      // and re-authenticates. Fire-and-forget; connect() re-checks state.
      void this.pool.retireCachedClient(config.id);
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
    // Bump the generation BEFORE deleting: a connect() mid-handshake when
    // the server was deleted saw an unchanged generation, passed stale(),
    // and re-inserted the deleted server's live client/transport — leaking
    // stdio child processes and resurrecting a config that no longer exists.
    this.pool.bumpGeneration(id);
    this.configs.delete(id);
    this.discoveryCache.delete(id);
  }

  getConfig(id: string): McpServerConfig | undefined {
    return this.configs.get(id);
  }

  listConfigs(): McpServerConfig[] {
    return Array.from(this.configs.values());
  }
  /** Connection lifecycle delegates to the pool (G-4): same generation
   * fencing, same bounded handshake, same stderr tails. */
  private async connect(id: string): Promise<Client> {
    return this.pool.connect(id);
  }

  async disconnect(id: string): Promise<void> {
    this.discoveryCache.delete(id);
    await this.pool.disconnect(id);
  }

  async disconnectAll(): Promise<void> {
    await this.pool.disconnectAll();
  }

  /** The bounded, redacted stderr diagnostic tail for a server (empty when
   * the server never wrote to stderr or is unknown). */
  getStderrTail(id: string): string {
    return this.pool.getStderrTail(id);
  }

  async discover(id: string, force = false): Promise<McpDiscovery> {
    if (!force) {
      const cached = this.discoveryCache.get(id);
      if (cached) return cached;
    }
    const prevDiscovery = this.discoveryCache.get(id);
    const prevSchemaByTool = new Map<string, string>();
    if (prevDiscovery) {
      for (const t of prevDiscovery.tools) {
        prevSchemaByTool.set(
          t.name,
          t.schemaHash ?? sha256(JSON.stringify({ name: t.name, inputSchema: t.inputSchema })),
        );
      }
    }

    const client = await this.connect(id);
    const config = this.configs.get(id)!;
    // Discovery fence: up to 150 paginated awaits happen below. A disable,
    // bearer rotation or deletion that lands mid-discovery must not be
    // overwritten/resurrected by this call's final writes.
    const gen = this.getServerGeneration(id);

    // Follow pagination cursors with cycle & page-count bounds.
    const MAX_PAGES = 50;
    const rawTools: Array<Record<string, unknown>> = [];
    const seenToolCursors = new Set<string>();
    let toolCursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await client.listTools(toolCursor ? { cursor: toolCursor } : {});
      if (Array.isArray(res.tools)) rawTools.push(...(res.tools as Array<Record<string, unknown>>));
      const next = (res as { nextCursor?: string }).nextCursor;
      if (!next || seenToolCursors.has(next)) break;
      seenToolCursors.add(next);
      toolCursor = next;
    }

    const rawResources: Array<Record<string, unknown>> = [];
    const seenResCursors = new Set<string>();
    let resCursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await client.listResources(resCursor ? { cursor: resCursor } : {}).catch(() => null);
      if (!res) break;
      if (Array.isArray(res.resources)) rawResources.push(...(res.resources as Array<Record<string, unknown>>));
      const next = (res as { nextCursor?: string }).nextCursor;
      if (!next || seenResCursors.has(next)) break;
      seenResCursors.add(next);
      resCursor = next;
    }

    const rawPrompts: Array<Record<string, unknown>> = [];
    const seenPromptCursors = new Set<string>();
    let promptCursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await client.listPrompts(promptCursor ? { cursor: promptCursor } : {}).catch(() => null);
      if (!res) break;
      if (Array.isArray(res.prompts)) rawPrompts.push(...(res.prompts as Array<Record<string, unknown>>));
      const next = (res as { nextCursor?: string }).nextCursor;
      if (!next || seenPromptCursors.has(next)) break;
      seenPromptCursors.add(next);
      promptCursor = next;
    }

    const approved = new Set(config.approvedToolNames);
    const revokedOnSchemaChange = new Set<string>();
    const tools: McpToolDescriptor[] = rawTools.map((t) => {
      const name = String(t["name"] ?? "");
      const inputSchema = (t["inputSchema"] ?? {}) as Record<string, unknown>;
      const outputSchema = t["outputSchema"] ?? undefined;
      const schemaHash = sha256(JSON.stringify(outputSchema !== undefined ? { name, inputSchema, outputSchema } : { name, inputSchema }));
      const prevHash = prevSchemaByTool.get(name);
      if (approved.has(name) && prevHash !== undefined && prevHash !== schemaHash) {
        approved.delete(name);
        revokedOnSchemaChange.add(name);
      }
      return {
        serverId: id,
        serverName: config.name,
        name,
        namespacedName: `${id}:${name}`,
        description: String(t["description"] ?? ""),
        inputSchema,
        schemaHash,
        approved: approved.has(name),
        annotations: (t["annotations"] as Record<string, unknown> | undefined) ?? undefined,
      };
    });

    // Config changed (or the server was deleted) while discovery ran: drop
    // the results instead of writing stale approvals back over the newer
    // configuration.
    if (!this.configs.has(id) || this.getServerGeneration(id) !== gen) {
      throw new Error(`MCP server ${config.name} configuration changed during discovery; retry`);
    }

    if (revokedOnSchemaChange.size > 0) {
      this.configs.set(id, { ...config, approvedToolNames: Array.from(approved) });
    }

    const discovery: McpDiscovery = {
      serverId: id,
      protocolVersion: (client as unknown as { getServerVersion?: () => { name?: string; version?: string } }).getServerVersion?.()?.version ?? null,
      capabilities: (client as unknown as { getServerCapabilities?: () => Record<string, unknown> }).getServerCapabilities?.() ?? null,
      tools,
      resources: rawResources.map((r) => ({
        uri: String(r["uri"] ?? ""),
        name: String(r["name"] ?? ""),
        description: r["description"] != null ? String(r["description"]) : undefined,
        mimeType: r["mimeType"] != null ? String(r["mimeType"]) : undefined,
      })),
      prompts: rawPrompts.map((p) => ({
        name: String(p["name"] ?? ""),
        description: p["description"] != null ? String(p["description"]) : undefined,
        arguments: Array.isArray(p["arguments"])
          ? (p["arguments"] as Array<{ name: string; required?: boolean }>).map((a) => ({ name: a.name, required: a.required }))
          : [],
      })),
      toolSchemaHash: sha256(JSON.stringify(tools.map((t) => ({ name: t.name, schemaHash: t.schemaHash })))),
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

  /**
   * Cancellable slot acquisition (audit queue): a waiter whose abort fires
   * while queued must leave the queue and must not consume a slot when it
   * is later granted. Waiters are resolved with an aborted flag; a granted
   * waiter that was cancelled releases the slot immediately for the next
   * caller instead of parking a phantom active call.
   */  async callTool(
    id: string,
    toolName: string,
    args: Record<string, unknown>,
    /** REQUIRED (§review round 3 item 2): the production path cannot omit
     * the authorization context — TypeScript enforces that every caller
     * declares its origin/scope. Manager-only test primitives live in the
     * test suites, not on the production API. */
    invocation: {
      origin: "model" | "manual" | "child" | "structured";
      runId?: string | null;
      userId?: string | null;
    },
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
    await this.limiter.acquireSlot(signal);
    // The protected region begins IMMEDIATELY after acquisition (audit
    // capacity): every later condition, listener, connect and call must run
    // inside try so the finally releases the slot exactly once — even on
    // denial. A waiter that never acquired capacity must not release.
    const timeout = new AbortController();
    const effectiveTimeoutMs = Math.max(1_000, Math.min(config.toolTimeoutMs ?? MAX_TOOL_DURATION_MS, 15 * 60_000));
    const timer = setTimeout(() => timeout.abort(), effectiveTimeoutMs);
    const onExternalAbort = () => timeout.abort();
    try {
      // Re-read authorization AFTER the (possibly long) queue wait and before
      // any transport work (audit queue): revocation, disablement or approval
      // removal that happened while waiting must stop the call here.
      const liveConfig = this.configs.get(id);
      if (!liveConfig || liveConfig.disabled) {
        throw new Error(`MCP server ${liveConfig?.name ?? config.name} is disabled`);
      }
      const liveDiscovery = this.discoveryCache.get(id);
      const liveDescriptor = liveDiscovery?.tools.find((t) => t.name === toolName);
      if (!liveDescriptor || !liveDescriptor.approved) {
        throw new Error(`Tool ${toolName} on ${liveConfig.name} is no longer approved; re-run discovery and reapprove`);
      }
      signal?.addEventListener("abort", onExternalAbort, { once: true });
      // An abort landing between acquireSlot() resolving and this listener
      // attaching never fired the { once: true } listener — the call then
      // ran uncancelled for up to 60s. Re-check after attaching.
      if (signal?.aborted) throw new Error("Tool call cancelled");

      const client = await this.connect(id);
      // Final per-call authorization: a positive CURRENT grant for THIS exact
      // invocation, checked after connection setup and immediately before the
      // SDK effect (§D). A grant revoked while queued, while waiting, or while
      // the connection was being established stops here — and a grant revoked
      // on an EARLIER call never blacklists this fresh, separately authorized
      // invocation. The invocation context is REQUIRED (§review round 3):
      // every caller declares its origin/scope, so the check cannot be
      // bypassed by omission.
      if (!this.authorizeCall || !this.authorizeCall({
        serverId: id,
        toolName,
        origin: invocation.origin,
        runId: invocation.runId ?? null,
        userId: invocation.userId ?? null,
      })) {
        throw new Error(`MCP tool ${toolName} on ${liveConfig.name} is not authorized for this invocation`);
      }
      const result = await client.callTool(
        { name: toolName, arguments: args },
        undefined,
        { timeout: effectiveTimeoutMs, signal: timeout.signal },
      );
      const durationMs = Date.now() - started;
      const text = extractText(result.content);
      const rawStructured = (result as { structuredContent?: unknown }).structuredContent;
      let structuredContent: unknown = undefined;
      let structuredOversized = false;
      if (rawStructured !== undefined) {
        try {
          const serialized = JSON.stringify(rawStructured);
          if (serialized.length <= MAX_TOOL_OUTPUT_BYTES) {
            structuredContent = rawStructured;
          } else {
            structuredOversized = true;
          }
        } catch {
          // ignore non-serializable structuredContent
        }
      }
      const peerTruncated = Boolean(
        rawStructured &&
          typeof rawStructured === "object" &&
          !Array.isArray(rawStructured) &&
          (rawStructured as Record<string, unknown>)["truncated"] === true,
      );
      const hostTruncated = text.length > MAX_TOOL_OUTPUT_BYTES || structuredOversized;
      const truncated = peerTruncated || hostTruncated;
      const isError = Boolean(result.isError);
      return {
        ok: !isError,
        content: text.length > MAX_TOOL_OUTPUT_BYTES ? text.slice(0, MAX_TOOL_OUTPUT_BYTES) : text,
        ...(structuredContent !== undefined ? { structuredContent } : {}),
        truncated,
        ...(peerTruncated ? { peerTruncated: true } : {}),
        ...(hostTruncated ? { hostTruncated: true } : {}),
        isError,
        durationMs,
        error: isError ? text.slice(0, 500) : undefined,
      };
    } catch (err) {
      const durationMs = Date.now() - started;
      const message = signal?.aborted
        ? "Tool call cancelled"
          : timeout.signal.aborted
            ? `Tool call exceeded ${effectiveTimeoutMs}ms`
          : `Tool call denied: ${String(err)}`;
      return { ok: false, content: "", truncated: false, isError: true, durationMs, error: message };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onExternalAbort);
      this.limiter.releaseSlot();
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
  }}

/** Clean environment for stdio launch: no inherited secrets (operator profile may add bounded entries). */
export function cleanEnvironment(): Record<string, string> {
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
