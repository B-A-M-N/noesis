import { describe, expect, it } from "vitest";
import { proposeBulkApproval, suggestedReadOnlyTools, type DiscoveredToolLite } from "../../apps/web/src/features/settings/mcpBulkReview.js";

const tools = (names: Array<[string, boolean?]>): DiscoveredToolLite[] =>
  names.map(([name, ro]) => ({ name, ...(ro === undefined ? {} : { readOnlyHint: ro }) }));

describe("mcpBulkReview proposal semantics (P1-02)", () => {
  it("annotation wins over name signals, absent annotation falls back to names", () => {
    const discovered = tools([
      ["get_user", false], // annotated MUTATING despite the name
      ["deploy_service", true], // annotated read-only despite the name
      ["list_files"], // no annotation; name signal says read-only
      ["run_query"], // no annotation, no signal
    ]);
    const suggested = suggestedReadOnlyTools(discovered);
    expect(suggested.has("deploy_service")).toBe(true); // annotation over name
    expect(suggested.has("list_files")).toBe(true); // name fallback
    expect(suggested.has("get_user")).toBe(false); // annotation over name
    expect(suggested.has("run_query")).toBe(false);
  });

  it("readonly mode unions with existing approvals and never revokes", () => {
    const discovered = tools([
      ["list_users", true],
      ["send_email", false],
    ]);
    const { proposed, summary } = proposeBulkApproval(discovered, ["custom_tool", "send_email"], "readonly");
    // custom_tool is not in discovery but IS currently approved — union keeps it.
    // send_email is currently approved AND not suggested — union NEVER revokes it.
    expect(proposed).toContain("custom_tool");
    expect(proposed).toContain("list_users");
    expect(proposed).toContain("send_email");
    expect(summary.revocations).toBe(0);
    void proposed; void summary;
  });

  it("all proposes every discovered tool with honest counts", () => {
    const discovered = tools([["a", true], ["b", false], ["c"]]);
    const { proposed, summary } = proposeBulkApproval(discovered, ["a"], "all");
    expect(proposed.sort()).toEqual(["a", "b", "c"]);
    expect(summary).toEqual({ currentlyApproved: 1, additional: 2, revocations: 0, resulting: 3 });
  });

  it("none proposes the empty set with revocation counts", () => {
    const discovered = tools([["a", true]]);
    const { proposed, summary } = proposeBulkApproval(discovered, ["a", "ghost"], "none");
    expect(proposed).toEqual([]);
    expect(summary.revocations).toBe(2);
    expect(summary.resulting).toBe(0);
  });

  it("readonly counts: additional only counts NEW approvals, revocations stay 0", () => {
    const discovered = tools([["get_x", true], ["post_y", false]]);
    const { proposed, summary } = proposeBulkApproval(discovered, ["get_x"], "readonly");
    expect(proposed).toEqual(["get_x"]);
    expect(summary.additional).toBe(0);
    expect(summary.revocations).toBe(0);
    expect(summary.resulting).toBe(1);
  });
});
