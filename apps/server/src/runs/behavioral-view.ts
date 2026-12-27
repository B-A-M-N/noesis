/**
 * Shared run-view behavioral-policy projection.
 *
 * Both `/api/v1/runs/:id` and the binding-scoped Aviarchy run detail must
 * expose the SAME verdicts: which accepted snapshot governed the run and
 * whether the execution-boundary gate found it intact. Kept in one module
 * so the two surfaces can never drift.
 *
 * Wire projection (audit Perf-3): the accepted snapshot stores the FULL
 * frozen policy text (~24 KB with doctrine + stage policies). Consumers
 * render profile id, module lists and verdicts — never the raw text — so
 * the view strips `policyText` and per-stage `text`/`digest`, cutting the
 * payload by ~95% while keeping every field the UI and Aviarchy display.
 * Integrity verdicts are NOT memoized (deliberate): a tampered row can
 * carry the ORIGINAL stored digest over replaced text, so a verdict cache
 * keyed on digest/registry version could return a stale "intact" for
 * tampered data. Re-hash the persisted text on every verification.
 */
import { AcceptedBehavioralPolicy } from "@noesis/contracts";
import { verifyAcceptedPolicy } from "@noesis/runtime";

export function parseJsonField(v: unknown, fallback: unknown): unknown {
	if (typeof v !== "string" || v.length === 0) return fallback;
	try {
		return JSON.parse(v) as unknown;
	} catch {
		return fallback;
	}
}

/** Metadata-only snapshot: no policyText, no per-stage text/digest. */
function stripPolicyText(policy: Record<string, unknown>): Record<string, unknown> {
	const { policyText: _pt, ...rest } = policy;
	if (Array.isArray(rest["stagePolicies"])) {
		rest["stagePolicies"] = (rest["stagePolicies"] as Array<Record<string, unknown>>).map(
			(sp) => {
				const { text: _t, digest: _d, ...spRest } = sp;
				return spRest;
			},
		);
	}
	return rest;
}

// No verdict memo: the memo key (contentDigest) is not sufficient identity —
// a tampered row carries the ORIGINAL digest with REPLACED text, so a cached
// verdict computed before the tamper would keep reporting intact. The check
// is a sha256 over the frozen text; re-hashing per read is the correct cost.

export function projectRunBehavioralPolicy(run: Record<string, unknown>): Record<string, unknown> {
	const frozen = parseJsonField(run["frozen_input_json"], null) as Record<string, unknown> | null;
	const policy = frozen && typeof frozen === "object" && "behavioralPolicy" in frozen
		? frozen["behavioralPolicy"]
		: null;
	const view: Record<string, unknown> = {
		behavioralPolicy: policy && typeof policy === "object" ? stripPolicyText(policy as Record<string, unknown>) : (policy ?? null),
	};
	const parsedPolicy = policy ? AcceptedBehavioralPolicy.safeParse(policy) : null;
	if (parsedPolicy?.success) {
		const verification = verifyAcceptedPolicy(parsedPolicy.data);
		view["behavioralPolicyVerification"] = {
			intact: verification.intact,
			tampered: verification.tampered,
			tamperedStage: verification.tamperedStage,
			registryDrift: verification.registryDrift,
		};
	} else if (policy) {
		view["behavioralPolicyVerification"] = { intact: false, tampered: "base", tamperedStage: null, registryDrift: false, structurallyInvalid: true };
	}
	return view;
}
