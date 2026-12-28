/**
 * B2 (review §B2): pure EditPlan validation. Every case asserts a
 * classification the runtime can prove — no execution, no patch application.
 * The validator must never turn a model claim into a verified one: the only
 * permitted transition is "observed" -> "proposed" (demotion).
 */
import { describe, expect, test } from "vitest";
import { validateEditPlan, type EditPlanEdit } from "@noesis/runtime";

const baseEdit = (over: Partial<EditPlanEdit> & { id: string }): EditPlanEdit => ({
  requires: [],
  targetPath: "src/x.ts",
  targetKind: "existing",
  symbol: null,
  anchor: null,
  currentBehavior: "does X",
  requiredChange: "make X do Y",
  rationale: "because",
  affectedCallers: [],
  unchangedInvariants: [],
  expectedFailureHandling: "fail loudly",
  evidence: [],
  blockedBy: [],
  tests: [],
  ...over,
});

describe("validateEditPlan", () => {
  test("duplicate IDs are reported and later copies dropped", () => {
    const plan = { edits: [baseEdit({ id: "e1", requiredChange: "a" }), baseEdit({ id: "e1", requiredChange: "b" })] };
    const res = validateEditPlan(plan);
    expect(res.edits).toHaveLength(1);
    expect(res.issues.some((i) => i.kind === "duplicate_id" && i.editId === "e1")).toBe(true);
  });

  test("dependency cycle is detected and cut; members flagged cycleBroken", () => {
    const plan = {
      edits: [
        baseEdit({ id: "a", requires: ["b"] }),
        baseEdit({ id: "b", requires: ["a"] }),
        baseEdit({ id: "c", requires: ["a"] }), // descendant of the cycle
      ],
    };
    const res = validateEditPlan(plan);
    expect(res.hadCycle).toBe(true);
    expect(res.edits).toHaveLength(3);
    // Every member still present (content never silently dropped)…
    expect(res.edits.map((e) => e.id).sort()).toEqual(["a", "b", "c"]);
    // …and cycle members are flagged so cards disclose the cut edge.
    expect(res.edits.find((e) => e.id === "a")!.cycleBroken).toBe(true);
    expect(res.edits.find((e) => e.id === "b")!.cycleBroken).toBe(true);
  });

  test("missing predecessor blocks the descendant (edge retained, issue recorded)", () => {
    const plan = { edits: [baseEdit({ id: "child", requires: ["ghost"] })] };
    const res = validateEditPlan(plan);
    expect(res.issues.some((i) => i.kind === "dangling_requires")).toBe(true);
    // The dangling edge is cut so consumers never see an unresolvable blocker.
    expect(res.edits[0]!.requires).toEqual([]);
  });

  test("blockedBy edges referencing unknown edits are cut with an issue", () => {
    const plan = { edits: [baseEdit({ id: "e", blockedBy: ["phantom"] })] };
    const res = validateEditPlan(plan);
    expect(res.issues.some((i) => i.kind === "dangling_blockedBy")).toBe(true);
    expect(res.edits[0]!.blockedBy).toEqual([]);
  });

  test("model-authored observed tests are demoted to proposed", () => {
    const plan = {
      edits: [baseEdit({ id: "e", tests: [{ id: "t1", given: "g", when: "w", expect: "x", status: "observed" }] })],
    };
    const res = validateEditPlan(plan);
    expect(res.edits[0]!.tests[0]!.status).toBe("proposed");
    expect(res.issues.some((i) => i.kind === "invented_observed_test")).toBe(true);
  });

  test("proposed-existing contradiction and missing existing target are flagged when paths are known", () => {
    const known = new Set(["src/exists.ts"]);
    const plan = {
      edits: [
        baseEdit({ id: "newfile", targetKind: "proposed", targetPath: "src/exists.ts" }),
        baseEdit({ id: "missing", targetKind: "existing", targetPath: "src/nowhere.ts" }),
      ],
    };
    const res = validateEditPlan(plan, known);
    const kinds = res.issues.filter((i) => i.kind === "missing_target").map((i) => i.editId);
    expect(kinds.sort()).toEqual(["missing", "newfile"]);
    expect(res.edits.find((e) => e.id === "newfile")!.targetUnresolved).toBe(true);
    expect(res.edits.find((e) => e.id === "missing")!.targetUnresolved).toBe(true);
  });

  test("empty required change is an issue", () => {
    const res = validateEditPlan({ edits: [baseEdit({ id: "e", requiredChange: "   " })] });
    expect(res.issues.some((i) => i.kind === "empty_change")).toBe(true);
  });

  test("clean plan produces zero issues and preserves stable topological order", () => {
    const plan = {
      edits: [
        baseEdit({ id: "b", requires: ["a"] }),
        baseEdit({ id: "a" }),
        baseEdit({ id: "c", requires: ["b"] }),
      ],
    };
    const res = validateEditPlan(plan);
    expect(res.issues).toEqual([]);
    expect(res.hadCycle).toBe(false);
    expect(res.edits.map((e) => e.id)).toEqual(["a", "b", "c"]);
  });
});
