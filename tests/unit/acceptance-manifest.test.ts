import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Acceptance-manifest integrity (release review §3).
 *
 * The manifest is the release evidence ledger. A stale or hand-waved entry
 * lets a real defect carry "verified" status, so these checks are mechanical:
 *
 * - VERIFIED requires a replayable evidence artifact (a test file or a
 *   command), never a session log or a /tmp path, and a commit that names
 *   the verification.
 * - Every referenced test file must exist (globs are allowed; the literal
 *   directory prefix must exist).
 * - Placeholder audit text ("per-assertion audit pending") is only legal on
 *   a non-VERIFIED entry, and such entries must carry assertionAudit=pending.
 * - Owner-live scenarios may not claim IMPLEMENTED or VERIFIED: without the
 *   owner's authorization they are BLOCKED.
 */

const ROOT = resolve(import.meta.dirname, "../..");
const manifest = JSON.parse(readFileSync(resolve(ROOT, "docs/acceptance/coverage-manifest.json"), "utf8")) as {
  manifest: Array<Record<string, unknown>>;
  evidencePolicy?: Record<string, string>;
};

const ids = manifest.manifest.map((e) => String(e["id"]));

describe("acceptance manifest integrity", () => {
  it("has a stable id set with no duplicates", () => {
    expect(ids.length).toBeGreaterThan(150);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("documents the evidence policy", () => {
    expect(manifest.evidencePolicy).toBeDefined();
    expect(Object.keys(manifest.evidencePolicy!).sort()).toEqual(["blocked", "implemented", "verified"]);
  });

  it("never cites session logs or /tmp paths as evidence", () => {
    const offenders: string[] = [];
    for (const e of manifest.manifest) {
      const blob = JSON.stringify(e);
      if (blob.includes("session run logs") || blob.includes("/tmp/")) offenders.push(String(e["id"]));
    }
    expect(offenders).toEqual([]);
  });

  it("gives every VERIFIED entry a replayable artifact and a commit", () => {
    const offenders: string[] = [];
    for (const e of manifest.manifest) {
      if (e["status"] !== "VERIFIED") continue;
      const artifact = String(e["evidenceArtifact"] ?? "");
      const commit = String(e["lastVerifiedCommit"] ?? "");
      // Replayable = an existing file path (test or script) or an explicit
      // command. Prose alone ("identity counts equal") is not evidence.
      const paths = [...artifact.matchAll(/[\w./*-]+\.(?:ts|tsx|js|mjs|cjs|sh)/g)].map((m) => m[0]!);
      // Globs are evidence when their literal directory prefix exists.
      const anyPathExists = paths.some((p) =>
        p.includes("*")
          ? existsSync(resolve(ROOT, p.slice(0, p.indexOf("*")).replace(/\/[^/]*$/, "")))
          : existsSync(resolve(ROOT, p)),
      );
      // `docker build` is a real command; the bare word "Dockerfile" is not —
      // prose mentioning the file must not satisfy the evidence gate.
      const command = /vitest|playwright|pnpm|bash |docker build/.test(artifact);
      const replayable = anyPathExists || command;
      if (!replayable || !/^[0-9a-f]{7,40}$/.test(commit)) offenders.push(String(e["id"]));
    }
    expect(offenders).toEqual([]);
  });

  it("references only test files that exist", () => {
    const offenders: string[] = [];
    for (const e of manifest.manifest) {
      const refs = String(e["existingTests"] ?? "");
      for (const m of refs.matchAll(/[\w./*-]+\.(?:spec|test)\.[cm]?[tj]sx?/g)) {
        const ref = m[0]!;
        if (ref.includes("*")) {
          // Glob: the literal directory prefix must exist.
          const prefix = ref.slice(0, ref.indexOf("*")).replace(/\/[^/]*$/, "");
          if (prefix && !existsSync(resolve(ROOT, prefix))) offenders.push(`${e["id"]}: ${ref}`);
        } else if (!existsSync(resolve(ROOT, ref))) {
          offenders.push(`${e["id"]}: ${ref}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps pending assertion audits off VERIFIED entries", () => {
    const offenders: string[] = [];
    for (const e of manifest.manifest) {
      const pending = String(e["missingAssertions"] ?? "").includes("per-assertion audit PENDING");
      if (pending && e["status"] === "VERIFIED") offenders.push(`${e["id"]}: VERIFIED with pending audit`);
      if (pending && e["assertionAudit"] !== "pending") offenders.push(`${e["id"]}: missing assertionAudit=pending`);
    }
    expect(offenders).toEqual([]);
  });

  it("does not claim implementation for owner-live scenarios", () => {
    const offenders: string[] = [];
    for (const e of manifest.manifest) {
      if (e["lane"] !== "Owner live") continue;
      if (["VERIFIED", "IMPLEMENTED"].includes(String(e["status"]))) offenders.push(String(e["id"]));
      if (e["status"] !== "BLOCKED") offenders.push(`${e["id"]}: owner-live must be BLOCKED`);
    }
    expect(offenders).toEqual([]);
  });

  it("attributes each verification to the commit that introduced it", () => {
    // The review found entries whose lastVerifiedCommit predates the work
    // that verified them. Every VERIFIED entry must name a commit reachable
    // from HEAD (checked structurally: not a well-known pre-verification SHA).
    const preVerification = new Set(["543f684", "ad77e4b", "c616435"]);
    const offenders: string[] = [];
    for (const e of manifest.manifest) {
      if (e["status"] !== "VERIFIED") continue;
      if (preVerification.has(String(e["lastVerifiedCommit"]))) offenders.push(String(e["id"]));
    }
    expect(offenders).toEqual([]);
  });
});
