/** Connection lifecycle: stdio/HTTP transport construction, bounded
 * handshake, generation fencing, stderr tail retention (G-4 decomposition).
 * Extracted verbatim from McpClientManager.connect/disconnect. */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { redactDiagnostics, cleanEnvironment } from "./diagnostics.js";
import { STDERR_TAIL_BYTES, type McpServerConfig } from "./types.js";

export class McpTransportPool {
  private clients = new Map<string, Client>();
  private transports = new Map<string, Transport>();
  /** Monotonic per-server configuration generation (§review round 3 item 4):
   * bumped on any identity change (endpoint, credential, profile, approval,
   * disablement). Every async connect captures the generation and validates
   * it after each await; a stale generation's result is discarded and its
   * transport closed so the old credential never populates the cache. */
  private configGenerations = new Map<string, number>();
  /** Retained stderr tail per server id, for connection-failure diagnostics.
   * Bounded at write time; redacted at read time; cleared on disconnect. */
  private stderrTails = new Map<string, string>();

  private configs = new Map<string, McpServerConfig>();

  /** Injected by the facade: registry view the pool fences against. */
  configsView(configs: Map<string, McpServerConfig>): void {
    this.configs = configs;
  }

  getClient(id: string): Client | undefined {
    return this.clients.get(id);
  }

  /** Map-compatible view over the pooled clients (G-4): the integration
   * suites install SDK doubles with `mcp.clients.set(...)` and assert
   * cache eviction with `mcp.clients.has(...)`. Exposed as the facade's
   * `clients` field so those tests keep working unchanged — and any
   * external double-installer keeps its exact semantics. */
  get clientsView(): Map<string, Client> {
    return this.clients;
  }

  /** Map-compatible view over pooled transports (G-4): same test-double
   * contract as `clientsView` (the §F retirement suite asserts eviction). */
  get transportsView(): Map<string, Transport> {
    return this.transports;
  }

  bumpGeneration(id: string): void {
    this.configGenerations.set(id, (this.configGenerations.get(id) ?? 0) + 1);
  }

  getGeneration(id: string): number {
    return this.configGenerations.get(id) ?? 0;
  }

  getStderrTail(id: string): string {
    return this.stderrTails.get(id) ?? "";
  }

  clearStderrTail(id: string): void {
    this.stderrTails.delete(id);
  }

  cachedIds(): string[] {
    return Array.from(this.clients.keys());
  }

  /** §F reconciliation (G-4): revoke a cached client/transport so the next
   * connection re-reads current state and re-authenticates. Used by the
   * facade when an identity-relevant config field changes. */
  async retireCachedClient(id: string): Promise<void> {
    const client = this.clients.get(id);
    if (client && typeof (client as { close?: unknown }).close === "function") {
      void client.close().catch(() => {});
    }
    this.clients.delete(id);
    const transport = this.transports.get(id);
    if (transport) {
      void transport.close().catch(() => {});
      this.transports.delete(id);
    }
  }

  async connect(id: string): Promise<Client> {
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
  }

  async disconnectAll(): Promise<void> {
    for (const id of Array.from(this.clients.keys())) {
      await this.disconnect(id);
    }
  }
}
