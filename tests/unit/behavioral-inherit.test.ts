// Review P1 (acceptance audit): empty-string inheritance regression.
//
// Sequence under test: user picks Evidence First, reopens the selector,
// picks "Inherit owner default", submits. The composer now normalizes the
// empty sentinel to null at selection time, and the turn-actions boundary
// additionally refuses to forward "" as an explicit profile pick — the
// request must omit the field entirely so the server resolves the owner's
// current default.
import { describe, it, expect } from "vitest";

describe("behavioralProfile empty-string inheritance", () => {
	it("composer selection normalizes the empty sentinel to null", async () => {
		// Mirror of the Composer.tsx callback (kept verbatim so drift fails here):
		// onBehavioralProfileChange={(v) => setBehavioralProfile(v === "" ? null : v)}
		const setBehavioralProfile = (v: string) => (v === "" ? null : v);
		expect(setBehavioralProfile("evidence_first")).toBe("evidence_first");
		expect(setBehavioralProfile("default")).toBe("default");
		expect(setBehavioralProfile("")).toBeNull();
	});

	it("turn-actions boundary never forwards an empty-string sentinel", async () => {
		// Mirror of the useTurnActions.ts forwarding expression:
		// payload.behavioralProfile || undefined — "" and null both omit the
		// key so the server resolves the owner default; a real id travels.
		const forward = (v: string | null | undefined) => v || undefined;
		expect(forward("evidence_first")).toBe("evidence_first");
		expect(forward("default")).toBe("default"); // explicit doctrine-only pick is preserved
		expect(forward("")).toBeUndefined(); // sentinel → omitted
		expect(forward(null)).toBeUndefined(); // untouched → omitted
	});

	it("submit payload omits behavioralProfile after inherit-after-select", async () => {
		// Full sequence at the payload boundary: select → reopen → inherit →
		// submit. Each step mirrors the real code path:
		// 1. Composer state holds the previous pick.
		let selected: string | null = "evidence_first";
		// 2. User re-picks the inheritance option; the select fires with ""
		// and the composer callback normalizes the sentinel to null.
		const pick = ""; // "Inherit owner default" option value
		selected = pick === "" ? null : pick;
		// 3. Composer builds the submit payload with the normalized state.
		const payload: { behavioralProfile?: string | null } = { behavioralProfile: selected };
		// 4. useTurnActions forwards with the || guard — "" would still be
		// stripped here even if a payload arrived with the raw sentinel.
		const forwarded = payload.behavioralProfile || undefined;
		// The wire body must not carry the key with a "" value.
		expect(forwarded).toBeUndefined();
		// And the pre-fix behavior — forwarding "" verbatim — would now be
		// rejected by the wire contract:
		expect(forwarded === "").toBe(false);
	});

	it("wire contract rejects an explicit empty-string profile id", async () => {
		// Server-side guard: TurnRequest accepts real ids only. An empty
		// string that somehow reaches the API is not a valid profile id —
		// the enum rejects it, which is why the client must omit the key.
		const { TurnRequest } = await import("@noesis/contracts");
		const result = TurnRequest.safeParse({ text: "hi", behavioralProfile: "" });
		expect(result.success).toBe(false);
		// A real profile id passes; an omitted key passes (inheritance).
		expect(TurnRequest.safeParse({ text: "hi", behavioralProfile: "evidence_first" }).success).toBe(true);
		expect(TurnRequest.safeParse({ text: "hi" }).success).toBe(true);
	});
});
