import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, dirname, resolve } from "node:path";

/**
 * Architectural boundary check (§2A): production imports only.
 * - workspace packages never import apps/*
 * - packages never import another package's src/ directly
 * - web never imports server source
 * - no new workspace cycles among packages
 * Resolves relative imports and @noesis/* aliases; node: and npm imports are out of scope.
 */
const ROOT = resolve(import.meta.dirname, "../..");

function collectSourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (["node_modules", "dist", ".git"].includes(entry)) continue;
      collectSourceFiles(full, acc);
    } else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.tsx?$/.test(entry) && !/\.d\.ts$/.test(entry)) {
      acc.push(full);
    }
  }
  return acc;
}

interface Resolved {
  from: string; // file doing the import
  target: string; // resolved absolute path or package name
  kind: "relative" | "alias";
}

function resolveImport(fromFile: string, spec: string): Resolved | null {
  if (spec.startsWith("@noesis/")) {
    // Resolve workspace alias through the package.json exports map, using src.
    const pkgName = spec.split("/").slice(0, 2).join("/");
    const sub = spec.slice(pkgName.length + 1); // "" | "util" | ...
    const pkgDir = join(ROOT, pkgName.replace("@noesis/", "packages/"));
    let pkgJson: { exports?: Record<string, unknown>; main?: string };
    try {
      pkgJson = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
    } catch {
      return { from: fromFile, target: pkgName, kind: "alias" };
    }
    const key = sub === "" || sub === undefined ? "." : `./${sub}`;
    const entry = (pkgJson.exports?.[key] ?? pkgJson.exports?.["."]) as { types?: string } | undefined;
    const typesPath = entry?.types;
    if (!typesPath) return { from: fromFile, target: spec, kind: "alias" };
    const srcPath = typesPath.replace(/^\.\/dist\//, "./src/").replace(/\.d\.ts$/, ".ts");
    return { from: fromFile, target: resolve(pkgDir, srcPath), kind: "alias" };
  }
  if (spec.startsWith(".")) {
    const base = resolve(dirname(fromFile), spec);
    for (const cand of [base + ".ts", base + ".tsx", join(base, "index.ts"), base]) {
      try {
        statSync(cand);
        return { from: fromFile, target: cand, kind: "relative" };
      } catch {
        // try next
      }
    }
    return null;
  }
  return null; // node:, npm packages: out of scope
}

function importSpecs(src: string): string[] {
  const specs: string[] = [];
  const re = /(?:import|export)[^'"]*from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) specs.push(m[1] ?? m[2] ?? m[3]!);
  return specs;
}

const pkgFiles = ["contracts", "runtime", "providers", "sources"].flatMap((p) =>
  collectSourceFiles(join(ROOT, "packages", p, "src")).map((f) => ({ file: f, pkg: p })),
);
const serverFiles = collectSourceFiles(join(ROOT, "apps/server/src")).map((f) => ({ file: f, pkg: "server" }));
const webFiles = collectSourceFiles(join(ROOT, "apps/web/src")).map((f) => ({ file: f, pkg: "web" }));
const all = [...pkgFiles, ...serverFiles, ...webFiles];

const edges: Array<{ fromPkg: string; toPkg: string; from: string; to: string }> = [];
for (const { file, pkg } of all) {
  const src = readFileSync(file, "utf8");
  for (const spec of importSpecs(src)) {
    const r = resolveImport(file, spec);
    if (!r || r.kind !== "alias") continue;
    // Alias targets another workspace package.
    const rel = relative(ROOT, r.target);
    if (!rel.startsWith("packages/")) continue;
    const toPkg = rel.split("/")[1]!;
    if (toPkg !== pkg) edges.push({ fromPkg: pkg, toPkg, from: rel, to: spec });
  }
}

describe("architecture boundaries", () => {
  it("workspace packages never import apps/*", () => {
    const violations = pkgFiles.flatMap(({ file, pkg }) => {
      const src = readFileSync(file, "utf8");
      return importSpecs(src)
        .filter((s) => /apps\//.test(s) || s.includes("../apps/"))
        .map((s) => `${pkg}: ${relative(ROOT, file)} -> ${s}`);
    });
    expect(violations, violations.join("\n")).toEqual([]);
  });

  it("packages never import another package's src/ directly", () => {
    const violations = pkgFiles.flatMap(({ file, pkg }) => {
      const src = readFileSync(file, "utf8");
      return importSpecs(src)
        .filter((s) => s.includes("/packages/") && s.includes("/src/"))
        .map((s) => `${pkg}: ${relative(ROOT, file)} -> ${s}`);
    });
    expect(violations, violations.join("\n")).toEqual([]);
  });

  it("web never imports server source or provider/db internals", () => {
    const violations = webFiles.flatMap(({ file }) => {
      const src = readFileSync(file, "utf8");
      return importSpecs(src)
        .filter((s) => /apps\/server|\/db\/|storage\/|vault/.test(s))
        .map((s) => `web: ${relative(ROOT, file)} -> ${s}`);
    });
    expect(violations, violations.join("\n")).toEqual([]);
  });

  it("workspace dependency graph stays acyclic", () => {
    // Allowed direction: sources -> contracts; runtime -> contracts, sources(util);
    // providers -> contracts; server/web -> packages.
    const allowed = new Set([
      "sources>contracts",
      "runtime>contracts",
      "runtime>sources",
      "providers>contracts",
      "server>contracts",
      "server>runtime",
      "server>providers",
      "server>sources",
      "web>contracts",
    ]);
    const violations = edges.filter((e) => !allowed.has(`${e.fromPkg}>${e.toPkg}`));
    expect(
      violations.map((v) => `${v.fromPkg} -> ${v.toPkg} (${v.from} via ${v.to})`),
      "unexpected cross-package dependency",
    ).toEqual([]);
    // Cycle check on the observed edge set.
    const adj = new Map<string, Set<string>>();
    for (const e of edges) {
      if (!adj.has(e.fromPkg)) adj.set(e.fromPkg, new Set());
      adj.get(e.fromPkg)!.add(e.toPkg);
    }
    const cyclic: string[] = [];
    const visit = (node: string, path: string[]) => {
      if (path.includes(node)) {
        cyclic.push([...path.slice(path.indexOf(node)), node].join("->"));
        return;
      }
      for (const next of adj.get(node) ?? []) visit(next, [...path, node]);
    };
    for (const node of [...adj.keys()]) visit(node, []);
    expect(cyclic, "workspace cycles").toEqual([]);
  });
});
