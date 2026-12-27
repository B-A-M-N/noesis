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
		// Real registry mutation (review round 2): take an intact snapshot,
		// then change the CURRENT registry definition of one of its base
		// modules. The snapshot text is untouched — integrity stays intact —
		// but the recomposition from live definitions no longer reproduces
		// the frozen digest, so registryDrift must fire.
		const accepted = compileEvidenceWithStages();
		expect(verifyAcceptedPolicy(accepted).registryDrift).toBe(false);
		const target = accepted.moduleIds[0] as keyof typeof BEHAVIORAL_MODULES;
		const original = BEHAVIORAL_MODULES[target];
		try {
			BEHAVIORAL_MODULES[target] = {
				...original,
				text: `${original.text}\n[current-registry wording drift]`,
			};
			const verification = verifyAcceptedPolicy(accepted);
			expect(verification.intact).toBe(true);
			expect(verification.tampered).toBeNull();
			expect(verification.registryDrift).toBe(true);
			// And an intact snapshot still executes its FROZEN text:
			expect(frozenPolicyTextForExecution(accepted)).toBe(accepted.policyText);
		} finally {
			// Restore the registry so other tests see production definitions.
			BEHAVIORAL_MODULES[target] = original;
		}
		// After restoration the drift flag returns to false.
		expect(verifyAcceptedPolicy(accepted).registryDrift).toBe(false);
	});

	it("stage-emphasis module drift is detected via per-stage recomposition (review round 2)", () => {
		// The review's exact scenario: default profile + frame stage. The
		// frozen stage includes task_decomposition as stage emphasis; mutating
		// the CURRENT registry definition of that stage module must report
		// drift — the base-only comparison could never see it.
		const compiled = compileBehavioralPolicy({
			profileId: "default",
			explicitlySelected: false,
			stages: ["frame"],
		});
		const accepted = compiled.accepted;
		if (!accepted) throw new Error("compile failed");
		const stage = (accepted.stagePolicies ?? []).find((sp) => sp.stage === "frame");
		expect(stage).toBeTruthy();
		expect(stage!.moduleIds).toContain("task_decomposition");
		// No drift before mutation:
		expect(verifyAcceptedPolicy(accepted).registryDrift).toBe(false);
		const original = BEHAVIORAL_MODULES.task_decomposition;
		try {
			BEHAVIORAL_MODULES.task_decomposition = {
				...original,
				text: `${original.text}\n[frame-stage drift wording]`,
			};
			const verification = verifyAcceptedPolicy(accepted);
			// The frozen snapshot is untouched and intact:
			expect(verification.intact).toBe(true);
			expect(verification.tampered).toBeNull();
			// But per-stage recomposition detects the drift:
			expect(verification.registryDrift).toBe(true);
		} finally {
			BEHAVIORAL_MODULES.task_decomposition = original;
		}
		expect(verifyAcceptedPolicy(accepted).registryDrift).toBe(false);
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
