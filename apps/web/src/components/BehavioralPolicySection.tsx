// Review P2 (acceptance audit): run-details presentation of the effective
// behavioral policy. Shows which profile governed a run, whether the user
// selected it per-turn or it was inherited, the composed module list with
// versions, and the integrity/registry-drift verdict — so the user can
// verify what actually went to the model. Fetches the run on `runId` change
// (and re-fetches when `refreshSignal` bumps, e.g. a terminal transition).
import { useEffect, useState } from "react";
import type { RunView } from "@noesis/contracts";
import { api } from "../api.js";

const PROFILE_LABELS: Record<string, string> = {
	default: "Core doctrine only",
	engineering_standard: "Engineering Standard",
	evidence_first: "Evidence First",
	adversarial_review: "Adversarial Review",
	implementation_delivery: "Implementation Delivery",
};

export function BehavioralPolicySection({ runId, refreshSignal = 0 }: { runId: string | null; refreshSignal?: number }) {
	const [run, setRun] = useState<RunView | null>(null);

	useEffect(() => {
		let cancelled = false;
		if (!runId) {
			setRun(null);
			return;
		}
		api.getRun(runId)
			.then((res) => {
				if (!cancelled) setRun(res.run);
			})
			.catch(() => {
				if (!cancelled) setRun(null);
			});
		return () => {
			cancelled = true;
		};
		// `refreshSignal` bumps on a terminal transition so the verdict
		// re-fetches even when `runId` itself did not change.
	}, [runId, refreshSignal]);

	const policy = run?.behavioralPolicy ?? null;
	if (!policy) return null; // legacy run or no run yet — nothing to show

	const verification = run?.behavioralPolicyVerification;
	const profileLabel = PROFILE_LABELS[policy.profileId] ?? policy.profileId;

	return (
		<section className="behavioral-policy" data-testid="behavioral-policy">
			<h4>Behavioral profile</h4>
			<dl>
				<dt>Effective profile</dt>
				<dd>
					{profileLabel}
					{" — "}
					{policy.explicitlySelected ? "explicit per-turn selection" : "inherited from owner default"}
				</dd>
				<dt>Modules applied</dt>
				<dd>
					{policy.moduleIds.length === 0
						? "Core doctrine only"
						: policy.moduleIds
								.map((id, i) => `${id}${policy.moduleVersions?.[i] ? `@${policy.moduleVersions[i]}` : ""}`)
								.join(", ")}
				</dd>
				{(policy.stagePolicies?.length ?? 0) > 0 && (
					<>
						<dt>Stage composition</dt>
						<dd>
							{policy.stagePolicies!.map((sp) => (sp.moduleIds.length > 0 ? `${sp.stage}: +${sp.moduleIds.join(", +")}` : `${sp.stage}: base`)).join(" · ")}
						</dd>
					</>
				)}
				{verification && (
					<>
						<dt>Policy integrity</dt>
						<dd>
							{verification.intact ? "Verified (frozen text matches acceptance digest)" : `FAILED (${verification.tampered ?? "unknown"}${verification.tamperedStage ? `: ${verification.tamperedStage}` : ""})`}
						</dd>
						<dt>Registry drift</dt>
						<dd>{verification.registryDrift ? "Current definitions differ from the accepted snapshot (informational — the accepted run is unaffected)" : "None"}</dd>
					</>
				)}
			</dl>
		</section>
	);
}
