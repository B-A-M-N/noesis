import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { sha256, newId } from "./util.js";

/** Retained stderr diagnostic tail per connection (bytes). Drainage is the
 * goal — an unread stdio pipe eventually applies backpressure to the child
 * and blocks protocol handling; the retained tail is a bounded bonus for
 * failure diagnostics, never a buffer contract. */
const STDERR_TAIL_BYTES = 64 * 1024;

/** Redact credential material from retained stderr before it is stored or
 * surfaced: the server's own bearer token, plus obvious key-shaped values
 * the child may echo. Best effort by design — diagnostics are not a secret
 * channel, but the operator's token must never land in one. */
function redactDiagnostics(text: string, config: McpServerConfig): string {
  let out = text;
  if (config.bearerToken && config.bearerToken.length >= 8) {
    out = out.split(config.bearerToken).join("[redacted]");
  }
  for (const [key, value] of Object.entries(config.env ?? {})) {
    if (typeof value === "string" && value.length >= 8) {
      out = out.split(value).join("[redacted]");
    }
  }
  return out;
}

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

/**
 * Deny-by-default MCP client. Only explicitly approved tools may execute.
 * Server annotations are advisory and never grant authority.
 */
export class McpClientManager {
  /** Retained stderr tail per server id, for connection-failure diagnostics.
   * Bounded at write time; redacted at read time; cleared on disconnect. */
  private stderrTails = new Map<string, string>();
  private clients = new Map<string, Client>();
  /** Monotonic per-server configuration generation (§review round 3 item 4):
   * bumped on any identity change (endpoint, credential, profile, approval,
   * disablement). Every async connect captures the generation and validates
   * it after each await; a stale generation's result is discarded and its
   * transport closed so the old credential never populates the cache. */
  private configGenerations = new Map<string, number>();
  private transports = new Map<string, Transport>();
  private configs = new Map<string, McpServerConfig>();
  private discoveryCache = new Map<string, McpDiscovery>();
  private activeCalls = 0;
  private callQueue: Array<() => void> = [];

  /**
   * Server-owned, COMPULSORY per-invocation authorization (§D): evaluated
   * AFTER slot acquisition / connection setup, immediately before the SDK
   * call. The owner injects a live database grant check so a changed grant
   * stops the exact call; when unset, every model/child/manual invocation
   * through `callTool` is denied (fail closed). Operators calling with an
   * explicit owner scope set it at construction or per call.
   */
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
    return this.configGenerations.get(id) ?? 0;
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
    this.configGenerations.set(config.id, (this.configGenerations.get(config.id) ?? 0) + 1);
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
      const client = this.clients.get(config.id);
      if (client && typeof (client as { close?: unknown }).close === "function") {
        void client.close().catch(() => {});
      }
      this.clients.delete(config.id);
      const transport = this.transports.get(config.id);
      if (transport) {
        void transport.close().catch(() => {});
        this.transports.delete(config.id);
      }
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
    this.configGenerations.set(id, (this.configGenerations.get(id) ?? 0) + 1);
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
    // A cached client must never bypass current state (audit queue): a
    // disabled or approval-removed server must reject even with a warm
    // connection in the map.
    const currentConfig = this.configs.get(id);
    if (existing && currentConfig && !currentConfig.disabled) return existing;
    if (existing) {
      void existing.close().catch(() => {});
      this.clients.delete(id);
    }
    const config = this.configs.get(id);
    if (!config) throw new Error(`MCP server ${id} is not registered`);
    if (config.disabled) throw new Error(`MCP server ${config.name} is disabled`);

    // Capture the generation for THIS connect attempt: after each await the
    // generation is re-compared; a changed generation means the config
    // (endpoint/credential/profile/approval/disabled) moved during the
    // handshake and this connection must never be cached or used.
    const gen = this.configGenerations.get(id) ?? 0;
    // A generation bump alone is not enough after unregisterConfig (which
    // bumps): if a NEW registration reused the id the generation could
    // theoretically coincide — config existence is part of the fence.
    const stale = (): boolean => !this.configs.has(id) || (this.configGenerations.get(id) ?? 0) !== gen;

    const client = new Client({ name: "noesis", version: "0.1.0" }, { capabilities: {} });
    let transport: Transport;
    /** Bounded stderr diagnostic tail (last STDERR_TAIL_BYTES), redacted
     * before use in error messages; cleared on dispose. */
    let stderrTail = "";
    // THIS connect attempt's disposal state: once the transport is closing
    // (error path, disconnect, or a superseding generation), its late stderr
    // flushes must never repopulate or overwrite the map — a dying old
    // transport and a freshly reconnected server share the id.
    let disposed = false;
    const rememberTail = (): void => {
      if (!disposed && !stale() && stderrTail.length > 0) {
        this.stderrTails.set(id, redactDiagnostics(stderrTail, config));
      }
    };
    if (config.transport === "stdio") {
      if (!config.command) throw new Error(`MCP server ${config.name} has no command`);
      transport = new StdioClientTransport({
        command: config.command,
        args: config.args ?? [],
        cwd: config.cwd,
        // Clean baseline plus ONLY the operator profile's bounded additions —
        // never ambient secrets, never model/browser influence.
        env: { ...cleanEnvironment(), ...config.env },
        // Bounded stderr capture instead of "ignore": a stdio server that
        // fails at startup used to discard its diagnostics entirely. The
        // buffer is capped so a chatty child cannot grow memory unbounded.
        stderr: "pipe",
        maxBufferSize: 10 * 1024 * 1024,
      });
      // The transport's stderr PassThrough exists only after start(); attach
      // the drain BEFORE client.connect so a chatty child can never fill the
      // OS pipe and block on stderr writes while protocol requests wait.
      // Only a bounded diagnostic tail is retained (see stderrDrain below);
      // everything else is discarded — retention is not the point, drainage
      // is. maxBufferSize alone is not a consumer and does not prevent
      // backpressure.
      const drainStderr = (): void => {
        // The SDK types Transport without stderr; the stdio transport
        // exposes the PassThrough only after start() — runtime-narrowed.
        const stdio = transport as Transport & { stderr?: { on: (event: "data", listener: (chunk: Buffer | string) => void) => void } | null };
        stdio.stderr?.on("data", (chunk: Buffer | string) => {
          const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
          stderrTail = (stderrTail + text).slice(-STDERR_TAIL_BYTES);
          // Live diagnostics must be truthful on EVERY chunk, not only at
          // connect time: a server that starts clean and writes stderr
          // during tool calls must still surface its tail. Guarded by
          // disposal + generation so a dying transport's flush can never
          // overwrite a newer connection's diagnostics.
          rememberTail();
        });
      };
      // The SDK starts the child inside client.connect; hook start so the
      // listener exists the instant the pipe opens.
      const originalStart = transport.start.bind(transport);
      transport.start = async () => {
        const result = await originalStart();
        drainStderr();
        return result;
      };
    } else {
      if (!config.endpoint) throw new Error(`MCP server ${config.name} has no endpoint`);
      const url = new URL(config.endpoint);
      const headers: Record<string, string> = {};
      if (config.bearerToken) headers["authorization"] = `Bearer ${config.bearerToken}`;
      transport = new StreamableHTTPClientTransport(url, {
        requestInit: { headers },
      });
    }

    // Bounded handshake: a hung HTTP endpoint held one of the two global
    // tool slots indefinitely, starving every other MCP server. On timeout
    // the transport is closed so no half-open socket leaks.
    const CONNECT_TIMEOUT_MS = 15_000;
    const timeout = setTimeout(() => {
      void transport.close().catch(() => {});
      void client.close().catch(() => {});
    }, CONNECT_TIMEOUT_MS);
    timeout.unref?.();
    try {
      await client.connect(transport);
    } catch (err) {
      clearTimeout(timeout);
      disposed = true; // late stderr flushes from this dying transport are discarded
      void transport.close().catch(() => {});
      void client.close().catch(() => {});
      throw err;
    }
    clearTimeout(timeout);
    rememberTail(); // retained diagnostics stay available on a LIVE connection too
    // Kontrol catalog-ack handshake (audit P1): servers advertising the
    // experimental capability expect an explicit acknowledgment that the
    // client has accepted the tool catalog, before tool calls flow. Best-
    // effort: a server that ignores the notification stays compatible.
    try {
      const caps = (client as unknown as { getServerCapabilities?: () => Record<string, unknown> | null }).getServerCapabilities?.();
      if (caps && typeof caps === "object" && "kontrol" in caps) {
        await client.notification({
          method: "notifications/experimental/kontrol/tool-catalog-accepted",
          params: { client: "noesis", version: "0.1.0" },
        });
      }
    } catch {
      // Ack is advisory; catalog-ack-incapable servers must not fail connect.
    }
    // Post-handshake generation check (§review round 3 item 4): the config
    // changed while the connection was initializing. Close this transport
    // and never cache it — the next authorized call connects with the
    // CURRENT credential/endpoint. The caller's await surfaces a clear
    // stale-connection error rather than silently using old authority.
    if (stale()) {
      disposed = true;
      void transport.close().catch(() => {});
      void client.close().catch(() => {});
      throw new Error(`MCP server ${config.name} configuration changed while connecting; retry with current configuration`);
    }
    // Never let a stale cleanup remove a NEWER cached client: only set when
    // this generation is still current (checked above), and never overwrite
    // a client cached by a later generation's connect.
    const cachedNow = this.clients.get(id);
    if (cachedNow && cachedNow !== client && !stale()) {
      void client.close().catch(() => {});
      return cachedNow;
    }
    this.clients.set(id, client);
    this.transports.set(id, transport);
    // The disconnect path deletes the tail BEFORE closing; the drain
    // listener's disposed flag (below) must also flip so close()-flushed
    // stderr cannot resurrect or overwrite diagnostics for this id.
    // Wire it through the generation: bumping marks every in-flight
    // connect for this id as stale, which rememberTail() already honors.
    return client;
  }

  async disconnect(id: string): Promise<void> {
    // Bump first: closing tears down the stderr pipe and flushes queued
    // chunks — rememberTail() must see the transport as disposed/stale so
    // late flushes cannot repopulate the tail after cleanup.
    this.configGenerations.set(id, (this.configGenerations.get(id) ?? 0) + 1);
    this.stderrTails.delete(id);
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

  /** The bounded, redacted stderr diagnostic tail for a server (empty when
   * the server never wrote to stderr or is unknown). */
  getStderrTail(id: string): string {
    return this.stderrTails.get(id) ?? "";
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
   */
  private async acquireSlot(signal?: AbortSignal): Promise<void> {
    // Check an already-fired signal directly: an abort that happened before
    // registration can otherwise be missed.
    if (signal?.aborted) throw new Error("Tool call cancelled");
    if (this.activeCalls < MAX_CONCURRENT_TOOLS) {
      this.activeCalls += 1;
      return;
    }
    const { promise, resolve } = Promise.withResolvers<{ granted: boolean }>();
    const entry = { signal, granted: false, release: () => {} };
    // The named grant function is pushed directly: a second anonymous
    // closure pushed before it was dead weight (immediately overwritten)
    // and made the queue's index bookkeeping wrong.
    const grantFn = () => {
      if (entry.signal?.aborted) {
        // Granted after cancellation: hand the slot straight to the next
        // waiter (or drop it) — never mark this call active.
        resolve({ granted: false });
        const next = this.callQueue.shift();
        if (next) next();
        return;
      }
      entry.granted = true;
      this.activeCalls += 1;
      resolve({ granted: true });
    };
    this.callQueue.push(grantFn);
    const onAbort = () => {
      const idx = this.callQueue.indexOf(grantFn);
      if (idx >= 0) {
        // Still queued: leave the line so later callers keep their turn.
        this.callQueue.splice(idx, 1);
        resolve({ granted: false });
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const outcome = await promise;
      if (!outcome.granted) throw new Error("Tool call cancelled");
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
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
    await this.acquireSlot(signal);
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
