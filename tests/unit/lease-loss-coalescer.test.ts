import { describe, expect, it } from "vitest";
import { DeltaCoalescer } from "../../apps/server/src/runs/turn/delta-coalescer.js";

type AppendedEvent = { runId: string; type: string; payload: unknown };

function makeAppender(): { events: AppendedEvent[]; append: (rid: string, type: string, payload: unknown) => void } {
	const events: AppendedEvent[] = [];
	return { events, append: (rid, type, payload) => events.push({ runId: rid, type, payload }) };
}

describe("DeltaCoalescer lease-loss discard", () => {
	it("discard() emits nothing even when buffered text exists and the timer would have flushed", async () => {
		const a = makeAppender();
		const coalescer = new DeltaCoalescer("run-1", "msg-1", a.append);
		coalescer.push("partial answer");
		coalescer.push(" more text");
		expect(a.events).toHaveLength(0); // below flush threshold

		coalescer.discard();

		// Allow any pending timer to fire — it must be dead.
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(a.events).toHaveLength(0);
	});

	it("discard() is idempotent and safe after close()", () => {
		const a = makeAppender();
		const coalescer = new DeltaCoalescer("run-2", "msg-2", a.append);
		coalescer.push("text");
		coalescer.close();
		expect(a.events).toHaveLength(1);
		expect(() => coalescer.discard()).not.toThrow();
		expect(a.events).toHaveLength(1);
	});

	it("close() after discard() does not resurrect the buffer", () => {
		const a = makeAppender();
		const coalescer = new DeltaCoalescer("run-3", "msg-3", a.append);
		coalescer.push("stale");
		coalescer.discard();
		coalescer.close();
		expect(a.events).toHaveLength(0);
	});

	it("push after discard is dropped (coalescer closed by discard)", () => {
		const a = makeAppender();
		const coalescer = new DeltaCoalescer("run-4", "msg-4", a.append);
		coalescer.discard();
		coalescer.push("late frame");
		coalescer.close();
		expect(a.events).toHaveLength(0);
	});
});
