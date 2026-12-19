import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { openDatabase, runMigrations } from "../../apps/server/src/db/schema.js";
import { Repository } from "../../apps/server/src/db/repository.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Performance test: seed 10,000 messages, measure p95 local search latency
 * and initial transcript render. Reports machine and measurement boundary.
 */
describe("performance", () => {
  let db: ReturnType<typeof openDatabase>["db"];
  let repo: Repository;
  let tmpDir: string;
  const MACHINE = `${process.arch} ${process.platform} node ${process.version}`;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "noesis-perf-"));
    const handle = openDatabase(join(tmpDir, "perf.db"));
    db = handle.db;
    runMigrations(db);
    repo = new Repository(db);
  });

  afterAll(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("seeds 10,000 messages and measures p95 search", { timeout: 60_000 }, () => {
    const chat = repo.conversations.createChat("Perf chat", null);
    const branch = repo.conversations.listBranches(chat.id)[0]!;

    // Seed 10,000 messages.
    const seedStart = Date.now();
    for (let i = 0; i < 10_000; i++) {
      repo.conversations.appendMessage({
        chatId: chat.id,
        branchId: branch.id,
        parentMessageId: null,
        role: i % 2 === 0 ? "user" : "assistant",
        content: `Message ${i}: the quick brown fox jumps over the lazy dog. Token count approximate.`,
        status: "complete",
      });
    }
    const seedMs = Date.now() - seedStart;
    console.log(`Seeded 10,000 messages in ${seedMs}ms`);

    // Measure search p95 over 100 samples.
    const samples: number[] = [];
    for (let i = 0; i < 100; i++) {
      const start = process.hrtime.bigint();
      repo.conversations.listMessages(branch.id);
      const end = process.hrtime.bigint();
      samples.push(Number(end - start) / 1_000_000); // ms
    }
    samples.sort((a, b) => a - b);
    const p95 = samples[Math.floor(samples.length * 0.95)]!;
    const p50 = samples[Math.floor(samples.length * 0.5)]!;
    console.log(`Transcript load: p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms (n=${samples.length})`);
    console.log(`Machine: ${MACHINE}`);
    console.log(`Measurement boundary: in-process SQLite read of all branch messages`);

    // Target: p95 under 500ms for local search / transcript load.
    expect(p95).toBeLessThan(500);
  });

  it("FTS search over 10,000 messages is fast", () => {
    const chat = repo.conversations.createChat("Perf FTS", null);
    const branch = repo.conversations.listBranches(chat.id)[0]!;
    for (let i = 0; i < 1000; i++) {
      repo.conversations.appendMessage({
        chatId: chat.id,
        branchId: branch.id,
        parentMessageId: null,
        role: "user",
        content: `Searchable content number ${i} with unique term ${i * 7}`,
        status: "complete",
      });
    }

    const samples: number[] = [];
    for (let i = 0; i < 50; i++) {
      const start = process.hrtime.bigint();
      db.prepare(
        `SELECT m.id FROM message_fts f JOIN messages m ON m.id = f.message_id WHERE message_fts MATCH ? LIMIT 20`
      ).all('"unique term"');
      const end = process.hrtime.bigint();
      samples.push(Number(end - start) / 1_000_000);
    }
    samples.sort((a, b) => a - b);
    const p95 = samples[Math.floor(samples.length * 0.95)]!;
    console.log(`FTS search p95: ${p95.toFixed(2)}ms (n=${samples.length})`);
    expect(p95).toBeLessThan(500);
  });
});
