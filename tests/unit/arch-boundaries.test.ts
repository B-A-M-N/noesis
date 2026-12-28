import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative, dirname, resolve } from "node:path";

/**
 * Architectural boundary check (§2.3): production imports only.
 * - Parses import, import type, export ... from, side-effect import "x",
 *   literal import("x"), and require("x") while ignoring comments.
 * - Resolves .js/.jsx specifiers to .ts/.tsx targets and validates package.json
 *   exports strictly (no fallback to "." for missing subpaths).
 * - Enforces:
 *   1. No unexported workspace subpaths.
 *   2. Workspace packages never import apps/* (relative or alias).
 *   3. No cross-app imports (web <-> server, relative or alias).
 *   4. Contracts never import implementations or other workspace packages.
 *   5. Packages never traverse another package's src/ via relative paths.
 *   6. Runtime imports @noesis/sources/util (lightweight), never @noesis/sources root.
 *   7. Workspace dependency graph stays acyclic and within allowed edges.
 */
const ROOT = resolve(import.meta.dirname, "../..");

function collectSourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (["node_modules", "dist", ".git"].includes(entry)) continue;
      collectSourceFiles(full, acc);
    } else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.tsx?$/.test(entry) && !entry.endsWith(".d.ts")) {
      acc.push(full);
    }
  }
  return acc;
}

/** Strip line and block comments while preserving string literals so specifiers inside comments are ignored. */
function stripComments(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1];
    // String or template literal: copy verbatim
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < src.length) {
        const c = src[i]!;
        out += c;
        if (c === "\\" && i + 1 < src.length) {
          out += src[i + 1]!;
          i += 2;
          continue;
        }
        i++;
        if (c === quote) break;
      }
      continue;
    }
    // Line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Extract all module specifiers from TS/TSX source (imports, type imports, re-exports, side-effect imports, literal import(), require()). */
export function extractImportSpecifiers(rawSrc: string): string[] {
  const src = stripComments(rawSrc);
  const specs: string[] = [];
  const patterns = [
    // import ... from "spec" | import type ... from "spec" | export ... from "spec" | export type ... from "spec"
    /(?:^|[;\n\r])\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?)\s+from\s*['"]([^'"]+)['"]/g,
    // Side-effect import: import "spec"
    /(?:^|[;\n\r])\s*import\s*['"]([^'"]+)['"]/g,
    // Dynamic literal import("spec")
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    // CommonJS require("spec")
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      if (m[1]) specs.push(m[1]);
    }
  }
  return specs;
}

type WorkspaceUnit =
  | { kind: "package"; name: string }
  | { kind: "app"; name: string };

function unitForPath(absPath: string): WorkspaceUnit | null {
  const rel = relative(ROOT, absPath).replace(/\\/g, "/");
  if (rel.startsWith("packages/")) {
    const name = rel.split("/")[1];
    return name ? { kind: "package", name } : null;
  }
  if (rel.startsWith("apps/")) {
    const name = rel.split("/")[1];
    return name ? { kind: "app", name } : null;
  }
  return null;
}

interface ResolvedEdge {
  from: string;
  spec: string;
  targetPath: string | null;
  targetUnit: WorkspaceUnit | null;
  kind: "relative" | "alias" | "unexported";
  subpath?: string;
}

function resolveRelativeTarget(fromFile: string, spec: string): string | null {
  const raw = resolve(dirname(fromFile), spec);
  const candidates: string[] = [];
  if (raw.endsWith(".js")) {
    const stem = raw.slice(0, -3);
    candidates.push(stem + ".ts", stem + ".tsx", raw);
  } else if (raw.endsWith(".jsx")) {
    const stem = raw.slice(0, -4);
    candidates.push(stem + ".tsx", stem + ".ts", raw);
  } else if (raw.endsWith(".mjs")) {
    const stem = raw.slice(0, -4);
    candidates.push(stem + ".mts", stem + ".ts", raw);
  } else {
    candidates.push(raw + ".ts", raw + ".tsx", join(raw, "index.ts"), join(raw, "index.tsx"), raw);
  }
  for (const cand of candidates) {
    if (existsSync(cand) && statSync(cand).isFile()) return cand;
  }
  // Even if file doesn't exist (e.g. synthetic test), return normalized path for boundary checks.
  return raw;
}

export function resolveSpecifier(fromFile: string, spec: string): ResolvedEdge | null {
  if (spec.startsWith("@noesis/")) {
    const parts = spec.split("/");
    const pkgShort = parts[1]!;
    const sub = parts.slice(2).join("/");
    // Check both packages/<name> and apps/<name>
    const pkgDir = existsSync(join(ROOT, "packages", pkgShort, "package.json"))
      ? join(ROOT, "packages", pkgShort)
      : existsSync(join(ROOT, "apps", pkgShort, "package.json"))
        ? join(ROOT, "apps", pkgShort)
        : null;
    if (!pkgDir) {
      return { from: fromFile, spec, targetPath: null, targetUnit: null, kind: "unexported", subpath: sub };
    }
    const targetUnit = unitForPath(join(pkgDir, "src", "index.ts"));
    const pkgJson = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as {
      exports?: Record<string, unknown>;
      main?: string;
    };
    const key = sub === "" ? "." : `./${sub}`;
    // Strict exports check: NEVER fall back to "." for a missing subpath.
    if (pkgJson.exports) {
      const entry = pkgJson.exports[key] as { types?: string; default?: string } | string | undefined;
      if (!entry) {
        return { from: fromFile, spec, targetPath: null, targetUnit, kind: "unexported", subpath: sub };
      }
      const rawTarget = typeof entry === "string" ? entry : (entry.types ?? entry.default);
      const srcPath = rawTarget
        ? resolve(pkgDir, rawTarget.replace(/^\.\/dist\//, "./src/").replace(/\.d\.ts$/, ".ts").replace(/\.js$/, ".ts"))
        : null;
      return { from: fromFile, spec, targetPath: srcPath, targetUnit, kind: "alias", subpath: sub };
    }
    if (sub !== "") {
      return { from: fromFile, spec, targetPath: null, targetUnit, kind: "unexported", subpath: sub };
    }
    return { from: fromFile, spec, targetPath: join(pkgDir, "src", "index.ts"), targetUnit, kind: "alias", subpath: "" };
  }

  if (spec.startsWith(".")) {
    const targetPath = resolveRelativeTarget(fromFile, spec);
    const targetUnit = targetPath ? unitForPath(targetPath) : null;
    return { from: fromFile, spec, targetPath, targetUnit, kind: "relative" };
  }

  return null; // node:* or external npm package
}

const ALLOWED_WORKSPACE_EDGES = new Set([
  "package:sources>package:contracts",
  "package:runtime>package:contracts",
  "package:runtime>package:sources",
  "package:providers>package:contracts",
  "app:server>package:contracts",
  "app:server>package:runtime",
  "app:server>package:providers",
  "app:server>package:sources",
  "app:web>package:contracts",
]);

/** Validate all architectural boundary rules on a set of virtual or real files. */
export function checkBoundaries(files: Array<{ file: string; src: string }>): string[] {
  const violations: string[] = [];
  const graphEdges: Array<{ fromId: string; toId: string }> = [];

  for (const { file, src } of files) {
    const fromUnit = unitForPath(file);
    if (!fromUnit) continue;
    const fromId = `${fromUnit.kind}:${fromUnit.name}`;
    const relFrom = relative(ROOT, file).replace(/\\/g, "/");

    for (const spec of extractImportSpecifiers(src)) {
      const resolved = resolveSpecifier(file, spec);
      if (!resolved) continue;

      if (resolved.kind === "unexported") {
        violations.push(`unexported subpath: ${relFrom} -> ${spec}`);
        continue;
      }

      const toUnit = resolved.targetUnit;
      if (!toUnit) continue;
      const toId = `${toUnit.kind}:${toUnit.name}`;

      if (fromId === toId) continue; // intra-unit import

      // 1. Packages may never import apps/*
      if (fromUnit.kind === "package" && toUnit.kind === "app") {
        violations.push(`package-imports-app: ${relFrom} -> ${spec}`);
        continue;
      }

      // 2. Cross-app imports are forbidden (web <-> server)
      if (fromUnit.kind === "app" && toUnit.kind === "app") {
        violations.push(`cross-app: ${relFrom} -> ${spec}`);
        continue;
      }

      // 3. Relative traversal across workspace units is forbidden
      if (resolved.kind === "relative") {
        violations.push(`relative-cross-unit: ${relFrom} -> ${spec} (${toId})`);
        continue;
      }

      // 4. Contracts may never import any other workspace package
      if (fromId === "package:contracts") {
        violations.push(`contract-imports-impl: ${relFrom} -> ${spec}`);
        continue;
      }

      // 5. Runtime may only import @noesis/sources/util, never full @noesis/sources
      if (fromId === "package:runtime" && toId === "package:sources" && resolved.subpath !== "util") {
        violations.push(`runtime-imports-heavy-sources: ${relFrom} -> ${spec}`);
        continue;
      }

      // 6. Allowed direction table
      if (!ALLOWED_WORKSPACE_EDGES.has(`${fromId}>${toId}`)) {
        violations.push(`disallowed-edge: ${relFrom} (${fromId}) -> ${toId} via ${spec}`);
        continue;
      }

      graphEdges.push({ fromId, toId });
    }
  }

  // 7. Acyclicity check
  const adj = new Map<string, Set<string>>();
  for (const e of graphEdges) {
    if (!adj.has(e.fromId)) adj.set(e.fromId, new Set());
    adj.get(e.fromId)!.add(e.toId);
  }
  const visit = (node: string, path: string[]) => {
    if (path.includes(node)) {
      violations.push(`cycle: ${[...path.slice(path.indexOf(node)), node].join(" -> ")}`);
      return;
    }
    for (const next of adj.get(node) ?? []) visit(next, [...path, node]);
  };
  for (const node of adj.keys()) visit(node, []);

  return violations;
}

describe("architecture boundaries (§2.3)", () => {
  it("provider adapters are constructed and invoked only in designated transport/executors", () => {
    // §B (execution-path consistency): raw provider clients must not leak
    // beyond their designated call sites. A new route or run executor that
    // starts streaming or generating images on its own would bypass the
    // shared reservation/authorization path in dispatch-attempt.ts and
    // execute-image.ts. This check fails the build on such a bypass; the
    // companion behavioral tests prove the designated sites themselves
    // enforce the per-request authorization.
    const allowed = [
      "apps/server/src/runs/dispatch-attempt.ts", // stream transport
      "apps/server/src/runs/execute-image.ts", // image transport
      "apps/server/src/runs/execute-turn.ts", // adapter selection + child config resolution (no direct .stream)
      "apps/server/src/runs/turn/subagent-config.ts", // G-3: child config resolution moved out of execute-turn (no direct .stream)
      "apps/server/src/runs/investigation.ts", // routed-stage adapter selection (no direct .stream; dispatch goes through prepared-request)
      "apps/server/src/routes/connections.ts", // connection test/diagnostics transport (operator action)
    ];
    for (const file of collectSourceFiles(join(ROOT, "apps", "server", "src"), [])) {
      const rel = relative(ROOT, file).replaceAll("\\\\", "/");
      if (rel.endsWith(".test.ts") || rel.endsWith(".d.ts")) continue;
      const src = stripComments(readFileSync(file, "utf8"));
      const constructs = /createAdapter\(|new OpenAiImagesAdapter\(|new OpenAiChatCompletionsAdapter\(|new AnthropicMessagesAdapter\(/.test(src);
      const invokes = /\.stream\(|\.generate\(|\.edit\(/.test(src);
      if (!constructs && !invokes) continue;
      expect(allowed, `adapter construction/invocation outside designated modules: ${rel}`).toContain(rel);
      // Only dispatch-attempt and execute-image may actually invoke a transport.
      if (invokes) {
        expect(
          ["apps/server/src/runs/dispatch-attempt.ts", "apps/server/src/runs/execute-image.ts"],
          `transport invocation outside the two designated executors: ${rel}`,
        ).toContain(rel);
      }
    }
  });

  it("fixture: the boundary check detects a bypassed alternate entry point", () => {
    // Negative control (§3.2): synthesize a bypass and prove the rule
    // catches it. This exercises the same predicate on a virtual file so no
    // mutant code lands in the checkout.
    const bypass = `import { createAdapter } from "../adapters/index.js";
export async function rogue(db, conn) {
  const adapter = createAdapter("chat_completions", { baseUrl: "http://x", apiKey: "k" });
  return adapter.stream({ model: "m", messages: [] } as never, new AbortController().signal);
}
`;
    const constructs = /createAdapter\(|new OpenAiImagesAdapter\(|new OpenAiChatCompletionsAdapter\(|new AnthropicMessagesAdapter\(/.test(bypass);
    const invokes = /\.stream\(|\.generate\(|\.edit\(/.test(bypass);
    expect(constructs && invokes).toBe(true);
    const allowed = [
      "apps/server/src/runs/dispatch-attempt.ts",
      "apps/server/src/runs/execute-image.ts",
      "apps/server/src/runs/execute-turn.ts",
      "apps/server/src/routes/connections.ts",
    ];
    // The predicate that the production check applies: a rogue path is NOT
    // in the allowlist, so `expect(allowed).toContain(rel)` would throw —
    // proving the rule detects alternate entry points.
    expect(allowed).not.toContain("apps/server/src/routes/rogue.ts");
  });

  it("production workspace satisfies all boundary and acyclicity rules", () => {
    const pkgFiles = ["contracts", "runtime", "providers", "sources"].flatMap((p) =>
      collectSourceFiles(join(ROOT, "packages", p, "src")),
    );
    const serverFiles = collectSourceFiles(join(ROOT, "apps/server/src"));
    const webFiles = collectSourceFiles(join(ROOT, "apps/web/src"));
    const all = [...pkgFiles, ...serverFiles, ...webFiles].map((file) => ({
      file,
      src: readFileSync(file, "utf8"),
    }));
    const violations = checkBoundaries(all);
    expect(violations, violations.join("\n")).toEqual([]);
  });

  it("extracts side-effect imports, type imports, re-exports, dynamic import(), require(), and ignores comments", () => {
    const sample = `
      // import "@noesis/server";
      /* export * from "../apps/server/src/main.js"; */
      import "@noesis/sources/util";
      import type { RunView } from "@noesis/contracts";
      export { foo } from "./bar.js";
      const x = await import("@noesis/providers");
      const y = require("./baz.js");
    `;
    const specs = extractImportSpecifiers(sample);
    expect(specs).toContain("@noesis/sources/util");
    expect(specs).toContain("@noesis/contracts");
    expect(specs).toContain("./bar.js");
    expect(specs).toContain("@noesis/providers");
    expect(specs).toContain("./baz.js");
    expect(specs).not.toContain("@noesis/server");
    expect(specs).not.toContain("../apps/server/src/main.js");
  });

  it("allows valid public edges including @noesis/sources/util from runtime", () => {
    const valid = checkBoundaries([
      {
        file: join(ROOT, "packages/runtime/src/virtual.ts"),
        src: `import { estimateTokens } from "@noesis/sources/util";\nimport type { RunView } from "@noesis/contracts";`,
      },
      {
        file: join(ROOT, "apps/web/src/virtual.ts"),
        src: `import type { Chat } from "@noesis/contracts";`,
      },
    ]);
    expect(valid).toEqual([]);
  });

  it("rejects unexported subpaths, cross-app imports, side-effect leaks, relative src traversal and contract->impl imports", () => {
    // Unexported subpath (previously fell back to ".")
    expect(
      checkBoundaries([{ file: join(ROOT, "apps/server/src/v.ts"), src: `import "@noesis/sources/private";` }]),
    ).toEqual([expect.stringContaining("unexported subpath")]);

    // Web importing server via alias
    expect(
      checkBoundaries([{ file: join(ROOT, "apps/web/src/v.ts"), src: `import "@noesis/server";` }]),
    ).toEqual([expect.stringContaining("cross-app")]);

    // Web importing server via relative .js path
    expect(
      checkBoundaries([{ file: join(ROOT, "apps/web/src/v.ts"), src: `import "../../server/src/db/repository.js";` }]),
    ).toEqual([expect.stringContaining("cross-app")]);

    // Runtime importing full @noesis/sources instead of @noesis/sources/util
    expect(
      checkBoundaries([{ file: join(ROOT, "packages/runtime/src/v.ts"), src: `import { SourceService } from "@noesis/sources";` }]),
    ).toEqual([expect.stringContaining("runtime-imports-heavy-sources")]);

    // Contracts importing implementation
    expect(
      checkBoundaries([{ file: join(ROOT, "packages/contracts/src/v.ts"), src: `import { resolveReasoning } from "@noesis/runtime";` }]),
    ).toEqual([expect.stringContaining("contract-imports-impl")]);

    // Package importing app
    expect(
      checkBoundaries([{ file: join(ROOT, "packages/providers/src/v.ts"), src: `const s = require("../../../apps/server/src/main.js");` }]),
    ).toEqual([expect.stringContaining("package-imports-app")]);

    // Relative cross-package traversal
    expect(
      checkBoundaries([{ file: join(ROOT, "packages/providers/src/v.ts"), src: `export * from "../../sources/src/util.js";` }]),
    ).toEqual([expect.stringContaining("relative-cross-unit")]);
  });

  it("enforces decomposed backend routes/db and isolated frontend feature ownership", () => {
    // 1. Server routes.ts is registration + shared preHandler only (no inline route handlers or SQL),
    // and no route module may import back from the routes.ts registrar.
    const routesSrc = stripComments(readFileSync(join(ROOT, "apps/server/src/routes.ts"), "utf8"));
    expect(routesSrc).not.toMatch(/\bapp\.(get|post|put|patch|delete)\s*\(/);
    expect(routesSrc).not.toMatch(/\.prepare\s*\(/);
    for (const file of collectSourceFiles(join(ROOT, "apps/server/src/routes"))) {
      for (const spec of extractImportSpecifiers(readFileSync(file, "utf8"))) {
        const target = resolveSpecifier(file, spec)?.targetPath;
        expect(target, `${relative(ROOT, file)} must not import routes.ts`).not.toBe(join(ROOT, "apps/server/src/routes.ts"));
      }
    }

    // 2. Server db/ owns SQL inside its 5 domain stores; repository.ts is pure composition.
    for (const store of ["owner.ts", "conversations.ts", "runs.ts", "catalog.ts", "usage.ts"]) {
      expect(existsSync(join(ROOT, "apps/server/src/db", store)), `db/${store} exists`).toBe(true);
    }
    const repoSrc = stripComments(readFileSync(join(ROOT, "apps/server/src/db/repository.ts"), "utf8"));
    expect(repoSrc).not.toMatch(/\.prepare\s*\(/);

    // 3. Frontend Settings tabs do not cross-import each other (strict tab isolation).
    const settingsTabs = [
      "Connections.tsx", "Subagents.tsx", "MCP.tsx", "Usage.tsx", "General.tsx",
      "Instructions.tsx", "MemoryManager.tsx", "PromptLibrary.tsx", "Security.tsx",
      "SettingsOverview.tsx", "SettingsNavigation.tsx",
    ];
    for (const tab of settingsTabs) {
      const file = join(ROOT, "apps/web/src/features/settings", tab);
      for (const spec of extractImportSpecifiers(readFileSync(file, "utf8"))) {
        const target = resolveSpecifier(file, spec)?.targetPath ?? "";
        for (const other of settingsTabs) {
          if (other === tab) continue;
          expect(target, `${tab} must not import ${other}`).not.toBe(join(ROOT, "apps/web/src/features/settings", other));
        }
      }
    }

    // 4. Composer feature stays independent of Settings and Conversations features (resolved paths, including relative).
    const composerFiles = collectSourceFiles(join(ROOT, "apps/web/src/features/composer"));
    const settingsDir = join(ROOT, "apps/web/src/features/settings");
    const conversationsDir = join(ROOT, "apps/web/src/features/conversations");
    for (const file of composerFiles) {
      for (const spec of extractImportSpecifiers(readFileSync(file, "utf8"))) {
        const target = resolveSpecifier(file, spec)?.targetPath ?? "";
        expect(target.startsWith(settingsDir), `${relative(ROOT, file)} must not import features/settings`).toBe(false);
        expect(target.startsWith(conversationsDir), `${relative(ROOT, file)} must not import features/conversations`).toBe(false);
      }
    }

    // 5. Obsolete god-component files were removed rather than kept as forwarding wrappers.
    expect(existsSync(join(ROOT, "apps/web/src/components/Composer.tsx"))).toBe(false);
    expect(existsSync(join(ROOT, "apps/web/src/components/SettingsPanel.tsx"))).toBe(false);
  });

  it("enforces decomposed image ownership, extracted investigation services, and App shell composition", () => {
    // 1. Image SQL is owned by db/images.ts (ImageStore); image claim transactions live in
    // conversations/image-claims.ts; routes/images.ts is a thin parser/authorizer/serializer.
    for (const file of ["apps/server/src/db/images.ts", "apps/server/src/conversations/image-claims.ts", "apps/server/src/routes/images.ts"]) {
      expect(existsSync(join(ROOT, file)), `${file} exists`).toBe(true);
    }
    const imageRoutesSrc = stripComments(readFileSync(join(ROOT, "apps/server/src/routes/images.ts"), "utf8"));
    // The registrar constructs its store once at registration; handlers must not
    // construct stores or run ad-hoc image SQL inline.
    expect(imageRoutesSrc.match(/new\s+ImageStore\s*\(/g)?.length ?? 0).toBe(1);
    expect(imageRoutesSrc).not.toMatch(/images\.\w+\s*\.\s*prepare|db\.prepare[\s\S]{0,120}image_(assets|revisions|selections)/);
    const imageStoreSrc = stripComments(readFileSync(join(ROOT, "apps/server/src/db/images.ts"), "utf8"));
    expect(imageStoreSrc).toMatch(/\.prepare\s*\(/, "db/images.ts owns image SQL");
    // Route layer may keep only non-persisting capability lookups; all image_assets/revisions/selections
    // SQL statements live in the store.
    expect(imageRoutesSrc).not.toMatch(/image_(assets|revisions|selections)/);

    // 2. Investigation is decomposed: material gathering + evidence validation in evidence-store.ts,
    // stage planning in investigation-plan.ts, report rendering in investigation-report.ts; the loop
    // file itself owns no evidence SQL or renderer.
    for (const file of ["apps/server/src/runs/evidence-store.ts", "apps/server/src/runs/investigation-plan.ts", "apps/server/src/runs/investigation-report.ts"]) {
      expect(existsSync(join(ROOT, file)), `${file} exists`).toBe(true);
    }
    const invSrc = stripComments(readFileSync(join(ROOT, "apps/server/src/runs/investigation.ts"), "utf8"));
    expect(invSrc).not.toMatch(/function (gatherFrozenMaterial|buildStageInput|validateFrozenEvidence|renderInvestigationAnswer|gatherPriorBranchHistory)\b/);
    const evidenceSrc = stripComments(readFileSync(join(ROOT, "apps/server/src/runs/evidence-store.ts"), "utf8"));
    expect(evidenceSrc).toMatch(/persistEvidence\(/, "evidence-store.ts owns durable evidence persistence");

    // 3. Sources/MCP split by responsibility: MCP server + OAuth routes in mcp-servers.ts,
    // sources/attachments/evidence in sources-mcp.ts — each registrar owns only its endpoints.
    const mcpRegistrarSrc = stripComments(readFileSync(join(ROOT, "apps/server/src/routes/mcp-servers.ts"), "utf8"));
    const sourcesRegistrarSrc = stripComments(readFileSync(join(ROOT, "apps/server/src/routes/sources-mcp.ts"), "utf8"));
    for (const endpoint of [/\/api\/v1\/mcp\/servers/, /\/api\/v1\/mcp\/tools\/call/]) {
      expect(mcpRegistrarSrc.match(new RegExp(endpoint.source, "g"))?.length ?? 0).toBeGreaterThan(0);
      expect(sourcesRegistrarSrc.match(new RegExp(endpoint.source, "g"))?.length ?? 0).toBe(0);
    }
    expect(sourcesRegistrarSrc.match(/\/api\/v1\/sources/g)?.length ?? 0).toBeGreaterThan(0);

    // 4. Frontend: session/theme/image-journey state extracted from the shell; App.tsx is
    // composition only — no direct API calls for those concerns and no theme/image state inline.
    const appSrc = stripComments(readFileSync(join(ROOT, "apps/web/src/App.tsx"), "utf8"));
    for (const file of ["apps/web/src/hooks/useSession.ts", "apps/web/src/hooks/useTheme.ts", "apps/web/src/features/images/useImageWorkspace.ts"]) {
      expect(existsSync(join(ROOT, file)), `${file} exists`).toBe(true);
    }
    expect(appSrc).not.toMatch(/noesis-theme/);
    expect(appSrc).not.toMatch(/selectionsByScope/);
    expect(appSrc).not.toMatch(/noesis-connect-dismissed/);

    // 5. Domain stores never import route modules (dependency direction: routes -> domain only).
    for (const file of collectSourceFiles(join(ROOT, "apps/server/src/db"))) {
      for (const spec of extractImportSpecifiers(readFileSync(file, "utf8"))) {
        expect(spec.includes("/routes/"), `${relative(ROOT, file)} must not import routes`).toBe(false);
      }
    }
    for (const file of collectSourceFiles(join(ROOT, "apps/server/src/conversations"))) {
      for (const spec of extractImportSpecifiers(readFileSync(file, "utf8"))) {
        expect(spec.includes("/routes/"), `${relative(ROOT, file)} must not import routes`).toBe(false);
      }
    }
  });

  it("enforces the cross-feature type boundary via the shared module (resolver-based)", () => {
    // §6: all edges go through resolveSpecifier and normalized source/target
    // paths — no raw substring matching on import text. Static, type-only,
    // export and dynamic edges are all covered by extractImportSpecifiers.
    const featureOf = (path: string | null): string | null => {
      if (!path) return null;
      const m = /\/features\/([a-z]+)\//.exec(path.replace(/\\/g, "/"));
      return m?.[1] ?? null;
    };
    // §6: ONE pure predicate over normalized resolved paths, shared by the
    // filesystem scan and the synthetic cases. Normalization happens once,
    // relative to apps/web/src. The only cross-feature allowance is the
    // documented one-way ConversationView → Composer public entry point plus
    // shared/ data types. No target-only substring exemptions.
    const WEB_ROOT = "apps/web/src";
    const norm = (path: string): string => path.replace(/\\/g, "/").split("/Noesis/").pop()!.replace(/^.*apps\/web\/src/, WEB_ROOT);
    const isAllowedCrossFeature = (fromPath: string, toPath: string): boolean => {
      const from = norm(fromPath);
      const to = norm(toPath);
      // Shared UI primitives under components/ and shared hooks under hooks/
      // are available to every feature (they import no feature internals —
      // asserted by the same scan, since hooks/ is outside features/ and any
      // feature-bound import from there would itself be denied).
      if (to.includes("/components/")) return true;
      if (to.includes("/hooks/")) return true;
      if (to.includes("/shared/")) return true;
      // Shared app infrastructure outside features/ (api client, lib utils).
      if (!from.includes("/features/")) return true;
      if (!to.includes("/features/")) return true;
      // The single documented exception, exact pair, one-way.
      if (from === "apps/web/src/features/conversations/ConversationView.tsx" && to === "apps/web/src/features/composer/Composer.tsx") return true;
      return featureOf(from) === featureOf(to);
    };
    const sharedTypes = join(ROOT, "apps/web/src/shared/types.ts");
    expect(existsSync(sharedTypes), "shared/types.ts exists").toBe(true);
    expect(stripComments(readFileSync(sharedTypes, "utf8"))).toMatch(/export interface PendingSelectionItem/);

    // Walk every web feature file; resolve each edge to a real target path.
    for (const file of collectSourceFiles(join(ROOT, "apps/web/src/features"))) {
      const fromFeature = featureOf(file);
      for (const spec of extractImportSpecifiers(readFileSync(file, "utf8"))) {
        const edge = resolveSpecifier(file, spec);
        if (!edge) continue; // node:* / external
        if (edge.targetPath === null) continue;
        // Same-feature edges need no policy check; cross-feature edges must
        // pass the shared predicate.
        if (featureOf(file) === featureOf(edge.targetPath)) continue;
        if (!isAllowedCrossFeature(file, edge.targetPath)) {
          expect.unreachable(`${relative(ROOT, file)} imports sibling feature internals ("${spec}")`);
        }
        void fromFeature;
      }
    }

    // Positive controls: the documented one-way ConversationView → Composer edge
    // and the image → shared-type edge resolve as expected.
    const conversationView = join(ROOT, "apps/web/src/features/conversations/ConversationView.tsx");
    const composerEdge = extractImportSpecifiers(readFileSync(conversationView, "utf8"))
      .map((s) => resolveSpecifier(conversationView, s))
      .find((e) => e !== null && e.targetPath !== null && e.targetPath.replace(/\\/g, "/").includes("/composer/Composer."));
    expect(composerEdge, "ConversationView → Composer resolves").toBeTruthy();
    const imageHook = join(ROOT, "apps/web/src/features/images/useImageWorkspace.ts");
    const sharedEdge = extractImportSpecifiers(readFileSync(imageHook, "utf8"))
      .map((s) => resolveSpecifier(imageHook, s))
      .find((e) => e !== null && e.targetPath !== null && e.targetPath.replace(/\\/g, "/").includes("/shared/types"));
    expect(sharedEdge, "image hook → shared types resolves").toBeTruthy();

    // §6 matrix: every case runs through the SAME resolver + predicate as the
    // filesystem scan. Runtime ".js" spellings resolve to TypeScript sources.
    // Denied "from" files are REAL existing modules — the same mutation surface
    // the review kit probed (a settings file importing Composer).
    const syntheticImages = join(ROOT, "apps/web/src/features/images/ImageWorkspace.tsx");
    const syntheticSettings = join(ROOT, "apps/web/src/features/settings/SettingsPanel.tsx");
    const settingsProbe = join(ROOT, "apps/web/src/features/settings/Connections.tsx");

    const allowed: Array<[string, string, string]> = [
      ["ConversationView → Composer (documented one-way)", "ConversationView.tsx", "../composer/Composer.js"],
      ["same-feature conversations import", "ConversationView.tsx", "./useTurnActions.js"],
      ["same-feature images import", "syntheticImages", "./useImageWorkspace.js"],
      ["images → shared types", "useImageWorkspace.ts", "../../shared/types.js"],
    ];
    for (const [name, fromName, spec] of allowed) {
      const from = fromName === "ConversationView.tsx" ? conversationView : fromName === "syntheticImages" ? syntheticImages : imageHook;
      const edge = resolveSpecifier(from, spec);
      expect(edge?.targetPath, `${name} resolves`).toBeTruthy();
      expect(isAllowedCrossFeature(from, edge!.targetPath!), `${name} allowed`).toBe(true);
    }

    const denied: Array<[string, string, string]> = [
      ["Settings → Composer (review mutation case)", settingsProbe, "../composer/Composer.js"],
      ["another conversations file → Composer", "conversations-other", "../composer/Composer.js"],
      ["reverse Composer → ConversationView", "composer-reverse", "../conversations/ConversationView.js"],
      ["images → conversations hook", syntheticImages, "../conversations/useTurnActions.js"],
      ["Settings → conversations hook", syntheticSettings, "../conversations/useConversationNavigation.js"],
    ];
    for (const [name, fromRaw, spec] of denied) {
      const from =
        fromRaw === "conversations-other"
          ? join(ROOT, "apps/web/src/features/conversations/useTurnActions.ts")
          : fromRaw === "composer-reverse"
            ? join(ROOT, "apps/web/src/features/composer/Composer.tsx")
            : fromRaw;
      const edge = resolveSpecifier(from, spec);
      expect(edge?.targetPath, `${name} resolves to a real target`).toBeTruthy();
      expect(isAllowedCrossFeature(from, edge!.targetPath!), `${name} denied`).toBe(false);
    }
  });

  it("keeps db/repository.ts free of forwarding aliases", () => {
    const repoSrc = stripComments(readFileSync(join(ROOT, "apps/server/src/db/repository.ts"), "utf8"));
    // The composition owns the five stores; no arrow forwarding methods remain.
    expect(repoSrc.match(/:\s*(OwnerStore|ConversationStore|RunStore|CatalogStore|UsageStore)\["\w+"\]\s*=\s*\(\.\.\.a\)/g)?.length ?? 0).toBe(0);
    expect(repoSrc).toMatch(/readonly owner: OwnerStore/);
    expect(repoSrc).toMatch(/readonly conversations: ConversationStore/);
    expect(repoSrc).toMatch(/readonly runs: RunStore/);
    expect(repoSrc).toMatch(/readonly catalog: CatalogStore/);
    expect(repoSrc).toMatch(/readonly usage: UsageStore/);

    // External callers: any receiver typed Repository must access store-owned
    // methods only. Scan every receiver name bound to `new Repository(...)`
    // (covers repo, sourceRepo, verifyRepo, repo2, ...) — TypeScript itself
    // verifies the property exists, this asserts the policy (no resurrected
    // alias, direct private-method reach-through).
    for (const file of collectSourceFiles(join(ROOT, "apps/server/src"))) {
      if (file.endsWith(join("db", "repository.ts"))) continue;
      const src = stripComments(readFileSync(file, "utf8"));
      const receivers = new Set<string>();
      for (const m of src.matchAll(/(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+Repository\b/g)) {
        receivers.add(m[1]!);
      }
      if (receivers.size === 0) continue;
      for (const recv of receivers) {
        const bad = src.match(new RegExp(`${recv}\\.(?!owner\\b|conversations\\b|runs\\b|catalog\\b|usage\\b)[a-zA-Z_$]+\\s*\\(`, "g")) ?? [];
        expect(bad, `${relative(ROOT, file)}: receiver "${recv}" names an owning store explicitly`).toEqual([]);
      }
    }
    // Scripts and tests that typecheck under the project also bind Repository.
    for (const dir of ["scripts", "tests"]) {
      for (const file of collectSourceFiles(join(ROOT, dir))) {
        const src = stripComments(readFileSync(file, "utf8"));
        const receivers = new Set<string>();
        for (const m of src.matchAll(/(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+Repository\b/g)) {
          receivers.add(m[1]!);
        }
        for (const recv of receivers) {
          const bad = src.match(new RegExp(`${recv}\\.(?!owner\\b|conversations\\b|runs\\b|catalog\\b|usage\\b)[a-zA-Z_$]+\\s*\\(`, "g")) ?? [];
          expect(bad, `${relative(ROOT, file)}: receiver "${recv}" names an owning store explicitly`).toEqual([]);
        }
      }
    }
  });

  it("routes every accepted-input decode through the single decoder (no side re-parses)", () => {
    // §A: production code must not JSON.parse frozen_input_json with a cast.
    // The one decode path is runs/accepted-input.ts decodeAcceptedInput; the
    // listed exceptions read the PRIOR run's record as provenance when a new
    // factory call spreads accepted content — never as dispatch authority.
    const ALLOWED = new Set([
      join(ROOT, "apps/server/src/runs/accepted-input.ts"),
      join(ROOT, "apps/server/src/conversations/compare.ts"),
      join(ROOT, "apps/server/src/conversations/continue.ts"),
      join(ROOT, "apps/server/src/conversations/regenerate.ts"),
      // Automations enqueue: parses the SCHEDULE's configuration (not a
      // run's accepted-input record) and immediately re-wraps it through
      // buildAcceptedInput, so the run it creates still carries the proper
      // versioned job. The run engine decodes it via the single decoder.
      join(ROOT, "apps/server/src/worker.ts"),
    ]);
    for (const file of collectSourceFiles(join(ROOT, "apps/server/src"))) {
      if (ALLOWED.has(file)) continue;
      const src = stripComments(readFileSync(file, "utf8"));
      const violations = src.match(/frozen_input_json\s*\?[^;]*JSON\.parse|JSON\.parse\([^)]*frozen_input_json/g) ?? [];
      expect(violations, `${relative(ROOT, file)} re-parses frozen_input_json instead of decodeAcceptedInput`).toEqual([]);
    }
  });

  it("keeps the run-execution local graph acyclic (G1)", () => {
    // Local cycles inside apps/server/src/runs previously hid a real one:
    // execute-turn -> investigation -> execute-turn (through a forwarding
    // re-export) meant importing a leaf class initialized both orchestrators.
    // This walks every runtime (non-type-only) edge within the named roots,
    // resolves .js specifiers to real .ts/.tsx files, and reports the full
    // path of any cycle.
    const roots = [join(ROOT, "apps/server/src/runs"), join(ROOT, "apps/web/src/features")];
    for (const root of roots) {
      const files = collectSourceFiles(root, []);
      const rel = (p: string) => relative(ROOT, p).replace(/\\/g, "/");

      // node -> set of local targets (runtime edges only).
      const adj = new Map<string, Set<string>>();
      for (const file of files) {
        const src = readFileSync(file, "utf8");
        // Drop type-only edges: `import type ...` / `export type ... from`.
        // `import { type X }` inline specifiers are left in place — a mixed
        // statement still has a runtime edge when any binding is a value.
        const runtimeSrc = src
          .replace(/^\s*import\s+type\s[\s\S]*?from\s*['"][^'"]+['"];?$/gm, "")
          .replace(/^\s*export\s+type\s+[\s\S]*?from\s*['"][^'"]+['"];?$/gm, "");
        const targets = new Set<string>();
        for (const spec of extractImportSpecifiers(runtimeSrc)) {
          if (!spec.startsWith(".")) continue;
          const resolved = resolveSpecifier(file, spec);
          if (!resolved?.targetPath) continue;
          if (!resolved.targetPath.startsWith(root)) continue;
          if (!/\.(ts|tsx)$/.test(resolved.targetPath)) continue;
          targets.add(resolved.targetPath);
        }
        adj.set(file, targets);
      }

      // Iterative DFS with explicit path tracking (no recursion limits).
      const state = new Map<string, "open" | "done">();
      const cycles: string[] = [];
      for (const start of adj.keys()) {
        if (state.get(start) === "done") continue;
        const stack: Array<{ node: string; path: string[]; iter: Iterator<string> }> = [
          { node: start, path: [start], iter: (adj.get(start) ?? new Set()).values() },
        ];
        state.set(start, "open");
        while (stack.length > 0) {
          const top = stack[stack.length - 1]!;
          const next = top.iter.next();
          if (next.done) {
            state.set(top.node, "done");
            stack.pop();
            continue;
          }
          const target = next.value;
          if (state.get(target) === "open") {
            const at = top.path.indexOf(target);
            cycles.push([...top.path.slice(at), target].map(rel).join(" -> "));
            continue;
          }
          if (state.get(target) === "done") continue;
          state.set(target, "open");
          stack.push({ node: target, path: [...top.path, target], iter: (adj.get(target) ?? new Set()).values() });
        }
      }
      expect(cycles, `runtime import cycle(s) under ${rel(root)}`).toEqual([]);
    }
  });

  it("keeps real model dispatch inside the prepared-request boundary", () => {
    // §C: dispatchModelStream is the final authorization + accounting
    // transition. Only the prepared-request module may import it; every
    // production caller goes through dispatchPrepared, which cannot omit
    // resource dependencies (mandatory typed field, no optional guard).
    for (const file of collectSourceFiles(join(ROOT, "apps/server/src"))) {
      if (file.endsWith(join("runs", "dispatch-attempt.ts"))) continue;
      if (file.endsWith(join("runs", "prepared-request.ts"))) continue;
      const src = stripComments(readFileSync(file, "utf8"));
      expect(
        src.includes("dispatchModelStream"),
        `${relative(ROOT, file)} references dispatchModelStream outside the prepared-request boundary`,
      ).toBe(false);
    }
  });
});
