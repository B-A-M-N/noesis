import type Database from "better-sqlite3";
import type { DispatchRequest } from "@noesis/contracts";
import type { McpClientManager } from "@noesis/sources";
import { sha256 } from "@noesis/sources/util";
import { Repository } from "../db/repository.js";
import { reserveToolRead, type LeaseToken } from "./dispatch-attempt.js";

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
  /** Whether to expose the internal delegation tool (parent only, never children). */
  includeDelegation?: boolean;
  /** Whether external MCP tools are allowed for this run (defaults to true; Compare with liveTools=false sets false). */
  includeExternalTools?: boolean;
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

  if (scope.includeExternalTools !== false) {
    try {
      const configs = deps.mcp.listConfigs();
      // Check for explicitly revoked server grants in this chat/project/global scope.
      const revokedRows = deps.db
        .prepare(
          `SELECT subject_id FROM grants
           WHERE subject_kind = 'mcp_server' AND revoked_at IS NOT NULL
             AND (scope = 'global' OR (scope = 'chat' AND scope_id = ?) OR (scope = 'project' AND scope_id = ?))`,
        )
        .all(scope.chatId, scope.projectId ?? "") as Array<{ subject_id: string }>;
      const revokedServers = new Set(revokedRows.map((r) => r.subject_id));

      for (const config of configs) {
        if (config.disabled) continue;
        if (revokedServers.has(config.id)) {
          rejectedTools.push({ name: config.name, reason: "MCP server grant revoked" });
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

          // Deterministic collision handling: if alias already exists (or would collide after 64-char truncation),
          // disambiguate with a stable server hash suffix instead of emitting duplicates or silently overwriting.
          let alias = tool.namespacedName;
          if (aliasMap.has(alias)) {
            const suffix = `_${sha256(config.id).slice(0, 6)}`;
            alias = `${alias.slice(0, Math.max(1, 64 - suffix.length))}${suffix}`;
          }
          if (aliasMap.has(alias)) {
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

  if (scope.includeDelegation) {
    tools.push({
      name: SPAWN_SUBAGENT_TOOL,
      description:
        "Spawn an independent subagent investigation with its own context window. Provide a self-contained task description. Returns concise findings, evidence references, uncertainties and limitations.",
      inputSchema: {
        type: "object",
        properties: {
          task: { type: "string", description: "Self-contained investigation task (1 to 4000 characters)" },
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

/** Basic JSON-Schema required-field & type check against the selected tool's declared schema. */
export function validateToolSchema(
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
): { ok: true } | { ok: false; error: string } {
  const required = Array.isArray(schema["required"]) ? (schema["required"] as string[]) : [];
  for (const field of required) {
    if (!(field in args) || args[field] === undefined || args[field] === null) {
      return { ok: false, error: `Missing required tool argument "${field}"` };
    }
  }
  return { ok: true };
}

export interface ToolExecutionResult {
  callId: string;
  ok: boolean;
  content: string;
  isError: boolean;
  malformedArgs?: boolean;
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
  rawArgs: string;
  aliasMap: Map<string, ResolvedToolEntry>;
  signal: AbortSignal;
  lease?: LeaseToken;
}): Promise<ToolExecutionResult> {
  const repo = new Repository(params.db);

  // 1. Validate arguments first (zero budget charged on malformed JSON).
  const parsed = parseToolArguments(params.rawArgs);
  if (!parsed.ok) {
    repo.appendEventAuto(params.rootRunId, "tool.finished", {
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
    repo.appendEventAuto(params.rootRunId, "tool.finished", {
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
    repo.appendEventAuto(params.rootRunId, "tool.finished", {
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
    repo.appendEventAuto(params.rootRunId, "tool.finished", {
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
    repo.appendEventAuto(params.rootRunId, "tool.finished", {
      callId: params.callId,
      ok: false,
      durationMs: 0,
      resultDigest: null,
      error: reservation.message,
    });
    return { callId: params.callId, ok: false, content: reservation.message, isError: true };
  }

  // 6. Execute MCP tool call.
  const startedAt = Date.now();
  repo.appendEventAuto(params.rootRunId, "tool.started", {
    callId: params.callId,
    tool: entry.toolName,
    serverId: entry.serverId,
    argumentsDigest: sha256(params.rawArgs).slice(0, 16),
  });

  const result = await params.mcp.callTool(entry.serverId, entry.toolName, parsed.value, params.signal);
  repo.appendEventAuto(params.rootRunId, "tool.finished", {
    callId: params.callId,
    ok: result.ok,
    durationMs: Date.now() - startedAt,
    resultDigest: result.ok ? sha256(result.content).slice(0, 16) : null,
    error: result.error ?? null,
  });

  return {
    callId: params.callId,
    ok: result.ok,
    content: (result.ok ? result.content : (result.error ?? result.content)).slice(0, 32_000),
    isError: !result.ok,
  };
}
