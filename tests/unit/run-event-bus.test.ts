import { describe, expect, it } from "vitest";
import { openDatabase, runMigrations, type DbHandle } from "../../apps/server/src/db/schema.js";
import { Repository } from "../../apps/server/src/db/repository.js";
import { DEFAULT_BUDGETS } from "@noesis/contracts";

function makeRun(repo: Repository, chatId: string, branchId: string) {
	return repo.runs.createRun({
		chatId,
		branchId,
		parentMessageId: null,
		workScope: "chat",
		connectionId: null,
		modelId: "m",
		budget: DEFAULT_BUDGETS.chat!,
		frozenInput: { versionId: 1 },
	});
}

function bootstrapChat(repo: Repository): { chatId: string; branchId: string } {
	const chat = repo.conversations.createChat("bus-test", null);
	const branch = repo.conversations.createBranch(chat.id, null, null);
	return { chatId: chat.id, branchId: branch.id };
}

describe("RunEventBus cross-repository sharing", () => {
	it("two repositories over the same handle share one bus — a writer's emit wakes a route-side subscriber", () => {
		const db: DbHandle = openDatabase(":memory:");
		runMigrations(db.db);
		const routeRepo = new Repository(db.db);
		const execRepo = new Repository(db.db);
		expect(routeRepo.runs.eventBus).toBe(execRepo.runs.eventBus);

		const { chatId, branchId } = bootstrapChat(execRepo);
		const run = makeRun(execRepo, chatId, branchId);

		let wakes = 0;
		const unsub = routeRepo.runs.eventBus.subscribe(run.id, () => {
			wakes += 1;
		});

		// Writer side: a different RunStore instance emits through the shared bus.
		execRepo.runs.appendEventAuto(run.id, "response.delta", { text: "x" });
		expect(wakes).toBe(1);

		unsub();
		execRepo.runs.appendEventAuto(run.id, "response.delta", { text: "y" });
		expect(wakes).toBe(1);
		db.db.close();
	});

	it("an event appended inside a nested transaction does not wake until the outermost commit", () => {
		const db: DbHandle = openDatabase(":memory:");
		runMigrations(db.db);
		const repo = new Repository(db.db);
		const { chatId, branchId } = bootstrapChat(repo);
		const run = makeRun(repo, chatId, branchId);

		let wakes = 0;
		const unsub = repo.runs.eventBus.subscribe(run.id, () => {
			wakes += 1;
		});

		const nested = db.db.transaction(() => {
			repo.runs.appendEventAuto(run.id, "response.delta", { text: "nested" });
			expect(wakes).toBe(0); // never wake for an uncommitted event
		});
		nested();
		// Contract (audit round-3): nested appends do not emit at all — the
		// store cannot observe the outer commit, so a deferred wake is
		// impossible without risking a phantom notification on rollback.
		// These events ride the SSE routes' recurring 5 s fallback.
		expect(wakes).toBe(0);

		// Rollback path: a nested append whose outer transaction rolls back
		// must not have woken the subscriber with a phantom event.
		let rollbackWakes = 0;
		const unsub2 = repo.runs.eventBus.subscribe(run.id, () => {
			rollbackWakes += 1;
		});
		let rollbackCaught: string | null = null;
		try {
			db.db.transaction(() => {
				repo.runs.appendEventAuto(run.id, "response.delta", { text: "doomed" });
				throw new Error("rollback");
			})();
		} catch (e) {
			rollbackCaught = e instanceof Error ? e.message : String(e);
		}
		expect(rollbackCaught).toBe("rollback");
		expect(rollbackWakes).toBe(0);
		unsub();
		unsub2();
		db.db.close();
	});
});
