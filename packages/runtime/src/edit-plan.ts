/**
 * B2 (review §B2): pure EditPlan validation for Exact-edits deliverables.
 *
 * The edits stage output is MODEL-AUTHORED: it may contain cycles, dangling
 * dependency references, duplicate IDs, invented passing tests, and targets
 * that do not exist in the frozen material. Nothing here executes code or
 * applies patches — the validator only CLASSIFIES what the runtime can prove,
 * so downstream rendering/persistence never presents an unverified claim as
 * verified. Test statuses authored as "observed" are demoted to "proposed":
 * only the runtime can promote observed, and no matching retained result
 * exists at generation time.
 */
import type { EditGenerationOutput } from "./prompts.js";

export type EditPlanEdit = EditGenerationOutput["edits"][number];

export interface EditPlanIssue {
  editId: string | null;
  kind:
    | "duplicate_id"
    | "dangling_requires"
    | "dangling_blockedBy"
    | "dependency_cycle"
    | "missing_target"
    | "invented_observed_test"
    | "empty_change";
  message: string;
}

export interface ValidatedEditTest {
  id: string;
  given: string;
  when: string;
  expect: string;
  /** Model-authored "observed" is demoted: the runtime has no retained
   * matching result at generation time, so it can never be evidence. */
  status: "proposed" | "observed";
}

export interface ValidatedEdit {
  id: string;
  requires: string[];
  targetPath: string;
  targetKind: "existing" | "proposed";
  symbol: string | null;
  anchor: string | null;
  currentBehavior: string;
  requiredChange: string;
  rationale: string;
  affectedCallers: string[];
  unchangedInvariants: string[];
  expectedFailureHandling: string;
  evidence: string[];
  blockedBy: string[];
  tests: ValidatedEditTest[];
  /** true when the plan dropped a dependency edge to break a cycle — the
   * affected edit's blockers are incomplete and the card must say so. */
  cycleBroken: boolean;
  /** unresolved: a proposed-new file whose path already existed, or an
   * "existing" target with no matching material (validator cannot bind it
   * without executing code — surfaced, never silently passed). */
  targetUnresolved: boolean;
}

export interface EditPlanValidation {
  edits: ValidatedEdit[];
  issues: EditPlanIssue[];
  /** true when at least one dependency cycle was detected and cut. */
  hadCycle: boolean;
}

/** Stable topological order over the `requires` edges. Every node on a
 * dependency cycle — the full loop, not just the rediscovered entry — is
 * flagged; the cycle edge is cut so output is still a DAG with a stable
 * id-sorted order. */
function topoOrder(edits: Map<string, EditPlanEdit>): { order: string[]; cycleMembers: Set<string> } {
  const cycleMembers = new Set<string>();
  const done = new Set<string>();
  const openPath: string[] = [];
  const onPath = new Set<string>();
  const order: string[] = [];
  const visit = (id: string): void => {
    if (done.has(id)) return;
    if (onPath.has(id)) {
      // Close the loop: every node from the first occurrence of `id` in
      // the current path to the top is a cycle member.
      const start = openPath.indexOf(id);
      for (const member of openPath.slice(start)) cycleMembers.add(member);
      return;
    }
    onPath.add(id);
    openPath.push(id);
    const e = edits.get(id);
    for (const dep of e?.requires ?? []) {
      if (edits.has(dep)) visit(dep);
    }
    openPath.pop();
    onPath.delete(id);
    done.add(id);
    order.push(id);
  };
  for (const id of [...edits.keys()].sort()) visit(id);
  return { order, cycleMembers };
}

export function validateEditPlan(raw: EditGenerationOutput, knownPaths?: ReadonlySet<string>): EditPlanValidation {
  const issues: EditPlanIssue[] = [];
  const byId = new Map<string, EditPlanEdit>();
  for (const e of raw.edits) {
    if (byId.has(e.id)) {
      issues.push({ editId: e.id, kind: "duplicate_id", message: `Duplicate edit id "${e.id}"; later duplicates dropped` });
      continue;
    }
    byId.set(e.id, e);
  }

  const { order, cycleMembers } = topoOrder(byId);
  const hadCycle = cycleMembers.size > 0;

  const validated: ValidatedEdit[] = [];
  for (const id of order) {
    const e = byId.get(id)!;
    // Dangling edges: referenced ids that are not part of this plan. Kept as
    // an issue, dropped from the edge list so consumers never see a blocker
    // that cannot be resolved inside this deliverable.
    const danglingRequires = e.requires.filter((r) => !byId.has(r));
    for (const r of danglingRequires) {
      issues.push({ editId: e.id, kind: "dangling_requires", message: `Edit "${e.id}" requires unknown edit "${r}"` });
    }
    const danglingBlockedBy = e.blockedBy.filter((b) => !byId.has(b));
    for (const b of danglingBlockedBy) {
      issues.push({ editId: e.id, kind: "dangling_blockedBy", message: `Edit "${e.id}" blocked by unknown edit "${b}"` });
    }

    // Model-authored "observed" tests are demoted to proposed: the runtime
    // holds no matching retained result at generation time (B2.3).
    const demoted = e.tests.filter((t) => t.status === "observed");
    for (const t of demoted) {
      issues.push({
        editId: e.id,
        kind: "invented_observed_test",
        message: `Test "${t.id}" claimed observed status; demoted to proposed (no retained runtime result)`,
      });
    }

    if (!e.requiredChange.trim()) {
      issues.push({ editId: e.id, kind: "empty_change", message: `Edit "${e.id}" has an empty required change` });
    }

    // Target binding against the frozen material is a classification only:
    // an "existing" target with no known path set stays flagged unresolved;
    // a "proposed" file whose path is already known is contradictory.
    let targetUnresolved = false;
    if (knownPaths) {
      if (e.targetKind === "proposed" && knownPaths.has(e.targetPath)) {
        issues.push({
          editId: e.id,
          kind: "missing_target",
          message: `Edit "${e.id}" proposes a new file at "${e.targetPath}" but that path already exists in the frozen material`,
        });
        targetUnresolved = true;
      } else if (e.targetKind === "existing" && !knownPaths.has(e.targetPath)) {
        issues.push({
          editId: e.id,
          kind: "missing_target",
          message: `Edit "${e.id}" targets "${e.targetPath}" as existing, but the path is not in the frozen material; treat as unresolved, never inferred from a similar name`,
        });
        targetUnresolved = true;
      }
    }

    validated.push({
      id: e.id,
      requires: e.requires.filter((r) => byId.has(r)),
      targetPath: e.targetPath,
      targetKind: e.targetKind,
      symbol: e.symbol ?? null,
      anchor: e.anchor ?? null,
      currentBehavior: e.currentBehavior,
      requiredChange: e.requiredChange,
      rationale: e.rationale,
      affectedCallers: e.affectedCallers,
      unchangedInvariants: e.unchangedInvariants,
      expectedFailureHandling: e.expectedFailureHandling,
      evidence: e.evidence,
      blockedBy: e.blockedBy.filter((b) => byId.has(b)),
      tests: e.tests.map((t) => ({ ...t, status: t.status === "observed" ? "proposed" as const : t.status })),
      // A cycle member (or its descendant) lost at least one edge.
      cycleBroken: cycleMembers.has(e.id),
      targetUnresolved,
    });
  }

  return { edits: validated, issues, hadCycle };
}
