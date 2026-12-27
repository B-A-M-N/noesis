// Review P1 (acceptance audit): execution-boundary integrity enforcement.
//
// The audit found verifyPolicyIntegrity/stagePolicyIntegrity defined but
// never called by the execution paths — a structurally-valid snapshot with
// tampered policyText and its original digest would reach execution. These
// tests pin the enforcement: tampered base text, tampered stage text, and
// legitimate registry drift are each handled independently, with drift
// remaining informational (never invalidating an intact snapshot).
import { describe, it, expect } from "vitest";
import {
	compileBehavioralPolicy,
	verifyAcceptedPolicy,
	frozenPolicyTextForExecution,
	behavioralDigest,
	BEHAVIORAL_MODULES,
} from "@noesis/runtime";
import type { AcceptedBehavioralPolicy } from "@noesis/contracts";

function compileEvidenceWithStages(): AcceptedBehavioralPolicy {
	const compiled = compileBehavioralPolicy({
		profileId: "evidence_first",
		explicitlySelected: true,
		stages: ["evidence", "critique"],
	});
	if (!compiled.accepted) throw new Error("compile failed");
	return compiled.accepted;
}

describe("behavioral integrity enforcement (review P1)", () => {
	it("an intact snapshot verifies with no drift", () => {
		const accepted = compileEvidenceWithStages();
		const verification = verifyAcceptedPolicy(accepted);
		expect(verification.intact).toBe(true);
		expect(verification.tampered).toBeNull();
		expect(verification.registryDrift).toBe(false);
	});

	it("tampered BASE text is detected and rejected at the execution gate", () => {
		const accepted = compileEvidenceWithStages();
		const tampered: AcceptedBehavioralPolicy = {
			...accepted,
			policyText: accepted.policyText.replace(/evidence/gi, "fabricated"),
		};
		const verification = verifyAcceptedPolicy(tampered);
		expect(verification.intact).toBe(false);
		expect(verification.tampered).toBe("base");
		// The execution gate returns null — the caller must reject, never
		// execute modified instructions.
		expect(frozenPolicyTextForExecution(tampered)).toBeNull();
		// The intact snapshot still executes with its frozen text.
		expect(frozenPolicyTextForExecution(accepted)).toBe(accepted.policyText);
	});

	it("tampered STAGE text is detected independently of the base", () => {
		const accepted = compileEvidenceWithStages();
		const stages: NonNullable<AcceptedBehavioralPolicy["stagePolicies"]> = accepted.stagePolicies ?? [];
		expect(stages.length).toBeGreaterThan(0);
		const tampered: AcceptedBehavioralPolicy = {
			...accepted,
			stagePolicies: stages.map((sp, i) =>
				i === 0 ? { ...sp, text: sp.text + "\ninjected instruction" } : sp,
			),
		};
		const verification = verifyAcceptedPolicy(tampered);
		expect(verification.intact).toBe(false);
		expect(verification.tampered).toBe("stage");
		expect(verification.tamperedStage).toBe(stages[0]!.stage);
		// The base text itself is intact.
		expect(behavioralDigest(tampered.policyText)).toBe(tampered.contentDigest);
	});

	it("legitimate registry drift sets registryDrift=true while keeping an intact snapshot executable", () => {
		const accepted = compileEvidenceWithStages();
		const historicalText = `${accepted.policyText}\n\n[historical registry wording v0]`;
		const driftedButIntact: AcceptedBehavioralPolicy = {
			...accepted,
			policyText: historicalText,
			contentDigest: behavioralDigest(historicalText),
		};
		const verification = verifyAcceptedPolicy(driftedButIntact);
		// The snapshot is self-consistent (every frozen text hashes to its
		// stored digest) even though the live registry moved on.
		expect(verification.intact).toBe(true);
		expect(verification.tampered).toBeNull();
		expect(verification.registryDrift).toBe(true);
		expect(frozenPolicyTextForExecution(driftedButIntact)).toBe(historicalText);
	});

	it("a snapshot stripped of policyText but carrying contentDigest is base-tampered", () => {
		const accepted = compileEvidenceWithStages();
		const stripped: AcceptedBehavioralPolicy = { ...accepted, policyText: undefined };
		const verification = verifyAcceptedPolicy(stripped);
		expect(verification.intact).toBe(false);
		expect(verification.tampered).toBe("base");
		expect(verification.registryDrift).toBe(false);
		expect(frozenPolicyTextForExecution(stripped)).toBeNull();
	});
});
