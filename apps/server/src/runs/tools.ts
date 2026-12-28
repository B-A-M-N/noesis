import type Database from "better-sqlite3";
import { ToolResultCache, isReadOnlyHint, canonicalArgsKey } from "./tool-cache.js";
import type { DispatchRequest } from "@noesis/contracts";
import type { McpClientManager, SourceService } from "@noesis/sources";
import { sha256 } from "@noesis/sources/util";
import { encodeToolAlias } from "@noesis/sources";
import { Repository } from "../db/repository.js";
import { reserveToolRead, type LeaseToken } from "./dispatch-attempt.js";
import { sourceToolDefinitions } from "./source-tools.js";

export const INTERNAL_TOOL_PREFIX = "noesis_";
export const SPAWN_SUBAGENT_TOOL = "noesis_spawn_investigation";

export interface ResolvedToolEntry {
  alias: string;
  serverId: string;
  toolName: string;
  inputSchema: Record<string, unknown>;
}

export interface TurnToolsResolution {
  tools: DispatchRequest["tools"];
  aliasMap: Map<string, ResolvedToolEntry>;
  rejectedTools: Array<{ name: string; reason: string }>;
}

export interface ResolveTurnToolsScope {
  chatId: string;
  projectId?: string | null;
  /** Optional explicit allowlist of namespaced tool names (e.g. for child subagents). */
  allowedToolNames?: string[];
  /** Accepted tool ceiling (§review round 3 item 2): intersect the offered
   * set with the names accepted for THIS job. Empty array → offer nothing. */
  acceptedToolNames?: string[];
  /** §R02: accepted grant identities. When present, only tools whose
   * ACCEPTED grant is still ACTIVE (same grant ID) may be offered. A
   * distinct later grant never widens this job. */
  acceptedToolBindings?: Array<{ grantId: string; serverId: string; toolName: string; alias: string; wireAlias?: string; scope?: string; scopeId?: string | null }> | null;
  /** Whether to expose the internal delegation tool (parent only, never children). */
  includeDelegation?: boolean;
  /** Whether external MCP tools are allowed for this run (defaults to true; Compare with liveTools=false sets false). */
  includeExternalTools?: boolean;
  /** Built-in read-only source tools (audit Edit 1.2): when the run froze
   * authorized source refs, offer noesis_source_list/search/read/diff —
   * strictly bounded to those snapshots, never an external grant. */
  sourceContext?: {
    db: Database.Database;
    sources: SourceService;
    sourceRefs: Array<{ sourceId: string; versionId: string }>;
  } | null;
}

/**
 * Single authoritative enumeration producing BOTH wire tool definitions and the
 * per-request alias lookup map.
 * - Filters disabled servers, unapproved tools, and revoked grants.
 * - Reserves the internal `noesis_` namespace.
 * - Resolves collisions deterministically so duplicate wire definitions are never emitted.
 */
export function resolveTurnTools(
  deps: { db: Database.Database; mcp: McpClientManager },
  scope: ResolveTurnToolsScope,
): TurnToolsResolution {
  const tools: DispatchRequest["tools"] = [];
  const aliasMap = new Map<string, ResolvedToolEntry>();
  const rejectedTools: Array<{ name: string; reason: string }> = [];
  const allowSet = scope.allowedToolNames ? new Set(scope.allowedToolNames) : null;
  const ceilingSet = scope.acceptedToolNames ? new Set(scope.acceptedToolNames) : null;

  if (scope.includeExternalTools !== false) {
    try {
      const configs = deps.mcp.listConfigs();
      // ONE resolver rule (§review round 3 item 2): enumeration is
      // POSITIVE-grant based. A server is offered only when an ACTIVE
      // grant covers this scope. A historic revocation is never a
      // permanent veto: revoke-then-re-grant enumerates again for newly
      // accepted jobs. (Later-use checks handle mid-run revocations.)
      const grantedServers = new Set(
        (
          deps.db
            .prepare(
              `SELECT DISTINCT subject_id FROM grants
               WHERE subject_kind = 'mcp_server' AND revoked_at IS NULL
                 AND (scope = 'global' OR (scope = 'chat' AND scope_id = ?) OR (scope = 'project' AND scope_id = ?))`,
            )
            .all(scope.chatId, scope.projectId ?? "") as Array<{ subject_id: string }>
        ).map((r) => r.subject_id),
      );
      // §7 Allow-once: a turn grant bound to this job's run also enumerates
      // its server. The run ID is provided by the acceptance path via
      // acceptedToolBindings (grant identity included there), so the
      // resolved set below already covers it; nothing extra here.
      // §R02: when the job carries accepted grant bindings, the offered
      // set is the intersection of accepted identities with CURRENT
      // active grants of the SAME ID. Revoked → gone for this job. A new
      // grant (different ID) covers only newly accepted jobs.
      const bindingList = scope.acceptedToolBindings ?? null;
      const activeGrantIds = new Set(
        (
          deps.db
            .prepare("SELECT id FROM grants WHERE subject_kind = 'mcp_server' AND revoked_at IS NULL")
            .all() as Array<{ id: string }>
        ).map((r) => r.id),
      );
      if (bindingList) {
        for (const b of bindingList) {
          if (!activeGrantIds.has(b.grantId)) continue;
          grantedServers.add(b.serverId);
        }
      }

      for (const config of configs) {
        if (config.disabled) continue;
        if (!grantedServers.has(config.id)) {
          rejectedTools.push({ name: config.name, reason: "No active MCP grant for this scope" });
          continue;
        }
        for (const tool of deps.mcp.approvedTools(config.id)) {
          // Reserve internal namespace: no external MCP tool may impersonate noesis_*.
          if (tool.namespacedName.startsWith(INTERNAL_TOOL_PREFIX) || tool.name.startsWith(INTERNAL_TOOL_PREFIX)) {
            rejectedTools.push({ name: tool.namespacedName, reason: "Reserved internal noesis_ tool namespace" });
            continue;
          }
          if (allowSet && !allowSet.has(tool.namespacedName) && !allowSet.has(tool.name)) {
            continue;
          }
          // Accepted ceiling (§review round 3 item 2): a tool not in the
          // accepted selection can never be advertised for this job, even
          // if a grant issued after acceptance would now cover it. The
          // ceiling holds WIRE aliases since P0 §2 — match the binding's
          // issued alias as well as the canonical namespaced name.
          if (ceilingSet && !ceilingSet.has(tool.namespacedName) && !ceilingSet.has(tool.name) && !ceilingSet.has(encodeToolAlias(config.id, tool.name))) {
            continue;
          }
          // §R02 / P0 §1.3: with accepted bindings present, each offered
          // tool must be backed by an ACCEPTED grant (matched by grant ID +
          // server + canonical tool name) that is STILL ACTIVE, AND the
          // offered wire name must be the binding's issued alias — only
          // exact issued aliases resolve, never a display alias parsed back.
          if (bindingList) {
            const binding = bindingList.find((b) => b.serverId === config.id && b.toolName === tool.name);
            if (!binding || !activeGrantIds.has(binding.grantId)) continue;
          }

          // P0 §2 (wire aliases): the provider function name is the
          // deterministic ASCII encoder output — no ":" or other characters
          // outside the documented Chat Completions / Anthropic alphabets.
          // Identical tool names on different servers diverge via the
          // server-ID-derived suffix; collisions after truncation are
          // detected and rejected rather than overwritten. The raw MCP tool
          // name stays authoritative for the SDK call (entry.toolName).
          let alias = encodeToolAlias(config.id, tool.name);
          if (aliasMap.has(alias)) {
            // Same alias from a different resolver pass can only mean a
            // hash-level collision across distinct identities; never emit
            // an ambiguous wire name.
            rejectedTools.push({ name: tool.namespacedName, reason: "Duplicate tool alias collision" });
            continue;
          }

          const entry: ResolvedToolEntry = {
            alias,
            serverId: config.id,
            toolName: tool.name,
            inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
          };
          aliasMap.set(alias, entry);
          tools.push({
            name: alias,
            description: tool.description,
            inputSchema: entry.inputSchema,
          });
        }
      }
    } catch {
      // MCP subsystem unavailable: proceed with zero external tools.
    }
  }

  // Built-in source exploration tools (audit Edit 1.2): offered BEFORE
  // delegation, keyed directly (not through the MCP alias map). Their wire
  // names are their execution identities — internal namespace, no external
  // tool can collide with them (the MCP loop rejects noesis_* above).
  // An explicit liveTools=false (no tools this job) suppresses them too:
  // the acceptedTools ceiling is the contract, and built-ins ride it.
  if (scope.includeExternalTools !== false && scope.sourceContext && scope.sourceContext.sourceRefs.length > 0) {
    for (const def of sourceToolDefinitions()) {
      tools.push(def);
    }
  }

  if (scope.includeDelegation) {
    tools.push({
      name: SPAWN_SUBAGENT_TOOL,
      description:
        "Spawn an independent subagent investigation with its own context window. Provide a self-contained task description. Returns concise findings, evidence references, uncertainties and limitations.",
      inputSchema: {
        type: "object",
        properties: {
          task: { type: "string", description: "Self-contained investigation task (1 to 4000 characters)" },
          roleId: { type: "string", description: "Optional named subagent role from the owner's registry (e.g. 'hostile-reviewer')" },
        },
        required: ["task"],
      },
    });
  }

  return { tools, aliasMap, rejectedTools };
}

/**
 * Strict JSON object parser for tool arguments.
 * Invalid JSON or non-object values are rejected cleanly — never turned into `{}`.
 */
export function parseToolArguments(
  raw: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: {} };
  }
  try {
    const candidate = JSON.parse(trimmed) as unknown;
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      return { ok: true, value: candidate as Record<string, unknown> };
    }
    return { ok: false, error: "Malformed tool arguments (expected JSON object)" };
  } catch {
    return { ok: false, error: "Malformed tool arguments (invalid JSON)" };
  }
}

function validateSchemaValue(
  schema: Record<string, unknown>,
  value: unknown,
  path: string,
): { ok: true } | { ok: false; error: string } {
  if (Array.isArray(schema["enum"])) {
    const allowed = schema["enum"] as unknown[];
    if (!allowed.some((v) => v === value)) {
      return { ok: false, error: `Argument "${path}" must be one of the declared enum values` };
    }
  }

  const rawType = schema["type"];
  const allowedTypes = Array.isArray(rawType)
    ? (rawType as string[])
    : typeof rawType === "string"
      ? [rawType]
      : null;

  if (allowedTypes) {
    const matches = allowedTypes.some((t) => {
      if (t === "null") return value === null;
      if (t === "boolean") return typeof value === "boolean";
      if (t === "string") return typeof value === "string";
      if (t === "number") return typeof value === "number" && Number.isFinite(value);
      if (t === "integer") return typeof value === "number" && Number.isInteger(value);
      if (t === "array") return Array.isArray(value);
      if (t === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
      return true;
    });
    if (!matches) {
      return { ok: false, error: `Argument "${path}" does not match declared type ${allowedTypes.join("|")}` };
    }
  }

  if (typeof value === "number") {
    if (typeof schema["minimum"] === "number" && value < schema["minimum"]) {
      return { ok: false, error: `Argument "${path}" (${value}) is below minimum ${schema["minimum"]}` };
    }
    if (typeof schema["maximum"] === "number" && value > schema["maximum"]) {
      return { ok: false, error: `Argument "${path}" (${value}) exceeds maximum ${schema["maximum"]}` };
    }
    if (typeof schema["exclusiveMinimum"] === "number" && value <= schema["exclusiveMinimum"]) {
      return { ok: false, error: `Argument "${path}" (${value}) must be > ${schema["exclusiveMinimum"]}` };
    }
    if (typeof schema["exclusiveMaximum"] === "number" && value >= schema["exclusiveMaximum"]) {
      return { ok: false, error: `Argument "${path}" (${value}) must be < ${schema["exclusiveMaximum"]}` };
    }
  }

  if (typeof value === "string") {
    if (typeof schema["minLength"] === "number" && value.length < schema["minLength"]) {
      return { ok: false, error: `Argument "${path}" length is below minLength ${schema["minLength"]}` };
    }
    if (typeof schema["maxLength"] === "number" && value.length > schema["maxLength"]) {
      return { ok: false, error: `Argument "${path}" length exceeds maxLength ${schema["maxLength"]}` };
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema["minItems"] === "number" && value.length < schema["minItems"]) {
      return { ok: false, error: `Argument "${path}" has fewer items than minItems ${schema["minItems"]}` };
    }
    if (typeof schema["maxItems"] === "number" && value.length > schema["maxItems"]) {
      return { ok: false, error: `Argument "${path}" exceeds maxItems ${schema["maxItems"]}` };
    }
    const itemsSchema = schema["items"];
    if (itemsSchema && typeof itemsSchema === "object" && !Array.isArray(itemsSchema)) {
      for (let i = 0; i < value.length; i++) {
        const res = validateSchemaValue(itemsSchema as Record<string, unknown>, value[i], `${path}[${i}]`);
        if (!res.ok) return res;
      }
    }
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const required = Array.isArray(schema["required"]) ? (schema["required"] as string[]) : [];
    for (const field of required) {
      if (!(field in obj) || obj[field] === undefined || obj[field] === null) {
        return { ok: false, error: `Missing required tool argument "${path ? `${path}.${field}` : field}"` };
      }
    }
    const props =
      schema["properties"] && typeof schema["properties"] === "object" && !Array.isArray(schema["properties"])
        ? (schema["properties"] as Record<string, Record<string, unknown>>)
        : null;
    if (schema["additionalProperties"] === false && props) {
      for (const key of Object.keys(obj)) {
        if (!(key in props)) {
          return { ok: false, error: `Unexpected tool argument "${path ? `${path}.${key}` : key}"` };
        }
      }
    }
    if (props) {
      for (const [key, propSchema] of Object.entries(props)) {
        if (!(key in obj) || obj[key] === undefined) continue;
        if (propSchema && typeof propSchema === "object") {
          const res = validateSchemaValue(propSchema, obj[key], path ? `${path}.${key}` : key);
          if (!res.ok) return res;
        }
      }
    }
  }

  return { ok: true };
}

/** Strict JSON-Schema type, bounds, required-field & additionalProperties check without coercion. */
export function validateToolSchema(
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
): { ok: true } | { ok: false; error: string } {
  return validateSchemaValue(schema, args, "");
}

export interface ToolExecutionResult {
  callId: string;
  /** §4: authorized server identity the call resolved to (receipt grouping). */
  serverId?: string;
  ok: boolean;
  content: string;
  rawText?: string;
  isError: boolean;
  malformedArgs?: boolean;
  structuredContent?: Record<string, unknown>;
  truncated?: boolean;
  peerTruncated?: boolean;
  hostTruncated?: boolean;
  nonLineOffset?: boolean;
  nextOffset?: number | null;
  returnedLines?: number | null;
}

/**
 * One result formatter for every tool path (round-3 P1): direct execution,
 * cache hits and shared dedupe all route truncation/pagination metadata
 * through this function so a cached hit keeps exactly the provenance a cold
 * call would carry (server ID is implied by the event, text limit applied
 * once, peer vs host truncation distinguished, pagination fields returned).
 */
export interface ToolMetaInput {
  content: string;
  structuredContent: unknown | null;
  isError: boolean;
  truncated?: boolean;
  peerTruncated?: boolean;
  hostSliced?: boolean;
}

export function formatToolMeta(input: ToolMetaInput): {
  boundedText: string;
  formattedContent: string;
  truncated: boolean;
  peerTruncated: boolean;
  hostTruncated: boolean;
  nonLineOffset: boolean;
  nextOffset: number | null;
  returnedLines: number | null;
} {
  const hostSliced = Boolean(input.hostSliced) || input.content.length > 32_000;
  const boundedText = input.content.length > 32_000 ? input.content.slice(0, 32_000) : input.content;
  const sc =
    input.structuredContent && typeof input.structuredContent === "object" && !Array.isArray(input.structuredContent)
      ? (input.structuredContent as Record<string, unknown>)
      : null;
  const nextOffset = sc && typeof sc["nextOffset"] === "number" && Number.isSafeInteger(sc["nextOffset"]) ? sc["nextOffset"] : null;
  const returnedLines = sc && typeof sc["returnedLines"] === "number" && Number.isSafeInteger(sc["returnedLines"]) ? sc["returnedLines"] : null;
  const peerTruncated = Boolean(input.peerTruncated || sc?.["truncated"] === true);
  const hostTruncated = Boolean(input.hostSliced || hostSliced);
  const truncated = Boolean(input.truncated || peerTruncated || hostTruncated);

  const metaParts: string[] = [];
  if (truncated) metaParts.push("truncated=true");
  if (peerTruncated) metaParts.push("peerTruncated=true");
  if (hostTruncated) metaParts.push("hostTruncated=true");
  if (returnedLines !== null) metaParts.push(`returnedLines=${returnedLines}`);
  if (nextOffset !== null) metaParts.push(`nextOffset=${nextOffset}`);

  const formattedContent =
    !input.isError && metaParts.length > 0
      ? `${boundedText}\n\n[tool metadata: ${metaParts.join("; ")}]`
      : boundedText;

  return {
    boundedText,
    formattedContent,
    truncated,
    peerTruncated,
    hostTruncated,
    nonLineOffset: sc?.["offsetUnit"] != null && sc["offsetUnit"] !== "lines" && sc["offsetUnit"] !== "line",
    nextOffset,
    returnedLines,
  };
}

/** Shape the cache run() returns: entry fields plus preserved metadata. */
interface CacheRunResult {
  content: string;
  structuredContent: unknown | null;
  isError: boolean;
  truncated?: boolean;
  peerTruncated?: boolean;
  hostSliced?: boolean;
}

/**
 * Execute one external MCP tool call with strict authorization, schema validation,
 * and atomic tool-read reservation BEFORE MCP I/O.
 * Invalid aliases, revoked grants, and malformed arguments produce zero MCP I/O
 * and consume zero tool reads.
 */
export async function executeExternalToolCall(params: {
  db: Database.Database;
  mcp: McpClientManager;
  rootRunId: string;
  callId: string;
  rawName: string;
  /** Invocation scope for the compulsory per-call grant check (§D). */
  origin?: "model" | "manual" | "child" | "structured";
  runId?: string | null;
  userId?: string | null;
  rawArgs: string;
  aliasMap: Map<string, ResolvedToolEntry>;
  signal: AbortSignal;
  lease?: LeaseToken;
  /** Optional read-only result cache; authorization always rechecked live. */
  toolCache?: ToolResultCache;
}): Promise<ToolExecutionResult> {
  const repo = new Repository(params.db);

  // 1. Validate arguments first (zero budget charged on malformed JSON).
  const parsed = parseToolArguments(params.rawArgs);
  if (!parsed.ok) {
    repo.runs.appendEventAuto(params.rootRunId, "tool.finished", {
      callId: params.callId,
      ok: false,
      durationMs: 0,
      resultDigest: null,
      error: parsed.error,
    });
    return {
      callId: params.callId,
      ok: false,
      content: `Error: ${parsed.error}. Reissue the call with valid JSON arguments.`,
      isError: true,
      malformedArgs: true,
    };
  }

  // 2. Resolve exclusively through the per-request authorized alias map.
  const entry = params.aliasMap.get(params.rawName);
  if (!entry) {
    const errMsg = `Tool "${params.rawName}" is not authorized or has no resolvable approved server; approve it through MCP discovery`;
    repo.runs.appendEventAuto(params.rootRunId, "tool.finished", {
      callId: params.callId,
      ok: false,
      durationMs: 0,
      resultDigest: null,
      error: errMsg,
    });
    return { callId: params.callId, ok: false, content: errMsg, isError: true };
  }

  // 3. Validate arguments against the tool's schema before reserving or calling MCP.
  const schemaCheck = validateToolSchema(entry.inputSchema, parsed.value);
  if (!schemaCheck.ok) {
    repo.runs.appendEventAuto(params.rootRunId, "tool.finished", {
      callId: params.callId,
      ok: false,
      durationMs: 0,
      resultDigest: null,
      error: schemaCheck.error,
    });
    return { callId: params.callId, ok: false, content: `Error: ${schemaCheck.error}`, isError: true };
  }

  // 4. Recheck live authorization (server still enabled & tool still approved) right before I/O.
  const serverCfg = params.mcp.listConfigs().find((c) => c.id === entry.serverId);
  const stillApproved =
    serverCfg != null &&
    !serverCfg.disabled &&
    params.mcp.approvedTools(entry.serverId).some((t) => t.name === entry.toolName);
  if (!stillApproved) {
    const errMsg = `Tool "${entry.toolName}" authorization was revoked before execution`;
    repo.runs.appendEventAuto(params.rootRunId, "tool.finished", {
      callId: params.callId,
      ok: false,
      durationMs: 0,
      resultDigest: null,
      error: errMsg,
    });
    return { callId: params.callId, ok: false, content: errMsg, isError: true };
  }

  // 5. Reserve ONE tool read atomically against rootRunId BEFORE MCP I/O.
  const reservation = reserveToolRead(params.db, params.rootRunId, params.lease);
  if (!reservation.ok) {
    repo.runs.appendEventAuto(params.rootRunId, "tool.finished", {
      callId: params.callId,
      ok: false,
      durationMs: 0,
      resultDigest: null,
      error: reservation.message,
    });
    return { callId: params.callId, ok: false, content: reservation.message, isError: true };
  }

  // 6. Execute MCP tool call. Read-only hinted tools may be served from the
  // result cache ONLY when the exact same invocation is fully authorized
  // RIGHT NOW — the step-4 enabled/approval check is necessary but NOT
  // sufficient: the cache probe re-runs the manager's full current-grant
  // verification (accepted grant identity, run state, scope, ceiling) via
  // wouldAuthorizeCall() before serving cached bytes. Identical concurrent
  // reads deduplicate through cache.dedupe(); EVERY waiter re-runs the
  // probe before delivery, so a grant revoked mid-flight stops all of them.
  const startedAt = Date.now();
  const argsKey = canonicalArgsKey(parsed.value);
  const serverDescriptor = params.mcp.approvedTools(entry.serverId).find((t) => t.name === entry.toolName);
  const readOnly = isReadOnlyHint(serverDescriptor?.annotations);
  const cache = params.toolCache;
  const invocationCtx = {
    serverId: entry.serverId,
    toolName: entry.toolName,
    origin: (params.origin ?? "model") as "model" | "manual" | "child" | "structured",
    runId: params.runId ?? null,
    userId: params.userId ?? null,
  };
  const cacheable = Boolean(readOnly && cache && params.userId && params.mcp.wouldAuthorizeCall(invocationCtx));
  if (cacheable && cache && params.userId) {
    // A cold cacheable read ALSO emits tool.started: the model round sees a
    // start event for every real I/O, and terminal events carry matched IDs
    // (round-3 P1: one cold call plus one hit previously emitted only two
    // tool.finished events, both flagged cached).
    repo.runs.appendEventAuto(params.rootRunId, "tool.started", {
      callId: params.callId,
      tool: entry.toolName,
      serverId: entry.serverId,
      argumentsDigest: sha256(params.rawArgs).slice(0, 16),
    });
    // Per-waiter revalidation BEFORE delivery: every caller (leader and
    // dedupe waiters) must still be fully authorized at the moment the
    // result crosses back to the model round. The probe runs again here,
    // after the (possibly shared) await resolves.
    const authorizedNow = params.mcp.wouldAuthorizeCall(invocationCtx);
    if (!authorizedNow) {
      const errMsg = `Tool "${entry.toolName}" authorization was revoked before execution`;
      repo.runs.appendEventAuto(params.rootRunId, "tool.finished", {
        callId: params.callId,
        ok: false,
        durationMs: Date.now() - startedAt,
        resultDigest: null,
        error: errMsg,
      });
      return { callId: params.callId, ok: false, content: errMsg, isError: true };
    }
    const generation = cache.generation(entry.serverId);
    const value = await cache.dedupe(params.userId, entry.serverId, entry.toolName, argsKey, async (sharedSignal) => {
      // Miss path: actual I/O under the live per-call authorization inside
      // callTool (kept unchanged immediately before the SDK effect).
      const res = await params.mcp.callTool(entry.serverId, entry.toolName, parsed.value, {
        origin: params.origin ?? "model",
        runId: params.runId ?? null,
        userId: params.userId ?? null,
      }, sharedSignal);
      return {
        content: res.ok ? res.content : (res.error ?? res.content),
        structuredContent: res.structuredContent ?? null,
        isError: !res.ok,
        // Metadata preserved through the cache so a hit keeps pagination and
        // truncation provenance (round-3 P1: both lost truncated/offset).
        truncated: Boolean(res.truncated || res.peerTruncated),
        peerTruncated: Boolean(res.peerTruncated),
        structured: res.structuredContent ?? null,
      } as CacheRunResult;
    }, undefined, params.signal);
    // Revalidate AGAIN after the shared await — a grant revoked while this
    // caller waited must not receive the result.
    if (generation !== cache.generation(entry.serverId) || params.signal.aborted || !params.mcp.wouldAuthorizeCall(invocationCtx)) {
      const errMsg = `Tool "${entry.toolName}" result discarded after cancellation, configuration or authorization change`;
      repo.runs.appendEventAuto(params.rootRunId, "tool.finished", {
        callId: params.callId,
        ok: false,
        durationMs: Date.now() - startedAt,
        resultDigest: null,
        error: errMsg,
      });
      return { callId: params.callId, ok: false, content: errMsg, isError: true };
    }
    if (value.isError) {
      repo.runs.appendEventAuto(params.rootRunId, "tool.finished", {
        callId: params.callId,
        ok: false,
        durationMs: Date.now() - startedAt,
        resultDigest: null,
        error: value.content,
      });
      return { callId: params.callId, ok: false, content: value.content, isError: true };
    }
    // Only a stored result counts as a cache hit.
    const wasCached = value.fromCache;
    // One formatter for every path (round-3 P1): truncation/pagination
    // metadata survives the cache exactly as the direct path formats it.
    const meta = formatToolMeta(value as CacheRunResult);
    repo.runs.appendEventAuto(params.rootRunId, "tool.finished", {
      callId: params.callId,
      ok: true,
      durationMs: Date.now() - startedAt,
      resultDigest: sha256(value.content).slice(0, 16),
      error: null,
      cached: wasCached,
    });
    const cachedStructured =
      value.structuredContent != null && typeof value.structuredContent === "object" && !Array.isArray(value.structuredContent)
        ? (value.structuredContent as Record<string, unknown>)
        : undefined;
    return {
      callId: params.callId,
      ok: true,
      content: meta.formattedContent,
      rawText: meta.boundedText,
      isError: false,
      structuredContent: cachedStructured,
      truncated: meta.truncated,
      peerTruncated: meta.peerTruncated,
      hostTruncated: meta.hostTruncated,
      nextOffset: meta.nextOffset,
      returnedLines: meta.returnedLines,
      nonLineOffset: meta.nonLineOffset,
    };
  }
  repo.runs.appendEventAuto(params.rootRunId, "tool.started", {
    callId: params.callId,
    tool: entry.toolName,
    serverId: entry.serverId,
    argumentsDigest: sha256(params.rawArgs).slice(0, 16),
  });

  const result = await params.mcp.callTool(entry.serverId, entry.toolName, parsed.value, {
    origin: params.origin ?? "model",
    runId: params.runId ?? null,
    userId: params.userId ?? null,
  }, params.signal);
  repo.runs.appendEventAuto(params.rootRunId, "tool.finished", {
    callId: params.callId,
    ok: result.ok,
    durationMs: Date.now() - startedAt,
    resultDigest: result.ok ? sha256(result.content).slice(0, 16) : null,
    error: result.error ?? null,
  });

  const rawText = result.ok ? result.content : (result.error ?? result.content);
  const hostSliced = rawText.length > 32_000;

  const meta = formatToolMeta({ content: rawText, structuredContent: result.structuredContent ?? null, isError: !result.ok, truncated: Boolean(result.truncated || result.peerTruncated), peerTruncated: Boolean(result.peerTruncated), hostSliced });

  return {
    callId: params.callId,
    serverId: entry.serverId,
    ok: result.ok,
    content: meta.formattedContent,
    rawText: meta.boundedText,
    isError: !result.ok,
    truncated: meta.truncated,
    peerTruncated: meta.peerTruncated,
    hostTruncated: meta.hostTruncated,
    nonLineOffset: meta.nonLineOffset,
    nextOffset: meta.nextOffset,
    returnedLines: meta.returnedLines,
  };
}
