import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer, type ServerHandles } from "../../apps/server/src/main.js";
import { Repository } from "../../apps/server/src/db/repository.js";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Reviewer §2.1: cancelRunAtomic message-finalization semantics.
 *
 * The linked path must mark THIS run's streaming assistant message
 * `cancelled` (never `partial`). The unlinked fallback must be scoped to
 * the assistant reply bound to THIS run's user message — never the newest
 * streaming assistant on the branch, which can belong to a concurrent run.
 */

let handles: ServerHandles;
let tmpDir: string;

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "noesis-cancel-"));
  const masterKeyPath = join(tmpDir, "master.key");
  writeFileSync(masterKeyPath, "cancel-run-master-key-32-bytes-long!");
  handles = await buildServer({
    dataDir: join(tmpDir, "data"),
    masterKeyPath,
    port: 0,
    host: "127.0.0.1",
    logLevel: "silent",
  });
});

afterAll(async () => {
  await handles.shutdown();
  rmSync(tmpDir, { recursive: true, force: true });
});

interface CancelMessageRow {
  id: string;
  role: string;
  status: string;
  content: string;
  parent: string | null;
}
const msg = (id: string): CancelMessageRow =>
  handles.db
    .prepare("SELECT id, role, status, content, parent_message_id AS parent FROM messages WHERE id = ?")
    .get(id) as CancelMessageRow;

function seedBranch(prefix: string) {
  const repo = new Repository(handles.db);
  const chat = repo.conversations.createChat(`cancel-${prefix}`, null);
  const branchId = chat.active_branch_id!;
  const user = repo.conversations.appendMessage({
    chatId: chat.id,
    branchId,
    parentMessageId: null,
    role: "user",
    content: `question ${prefix}`,
    status: "complete",
  });
  return { repo, chatId: chat.id, branchId, userMessageId: user.id };
}

function linkedRun(repo: Repository, chatId: string, branchId: string, userMessageId: string) {
  const run = repo.runs.createRun({
    chatId,
    branchId,
    parentMessageId: userMessageId,
    workScope: "chat",
    connectionId: null,
    modelId: null,
    budget: { maxModelCalls: 1, maxToolReads: 0, maxWallClockMs: 60_000 },
    frozenInput: { text: "x" },
  });
  const assistant = repo.conversations.appendMessage({
    chatId,
    branchId,
    parentMessageId: userMessageId,
    role: "assistant",
    content: "",
    status: "streaming",
  });
  handles.db.prepare("UPDATE runs SET assistant_message_id = ? WHERE id = ?").run(assistant.id, run.id);
  return { runId: run.id, assistantId: assistant.id };
}

function unlinkedRun(repo: Repository, chatId: string, branchId: string, userMessageId: string) {
  // Image ops / legacy rows: createRun only; no assistant_message_id binding.
  const run = repo.runs.createRun({
    chatId,
    branchId,
    parentMessageId: userMessageId,
    workScope: "chat",
    connectionId: null,
    modelId: null,
    budget: { maxModelCalls: 1, maxToolReads: 0, maxWallClockMs: 60_000 },
    frozenInput: { text: "x" },
  });
  return { runId: run.id, userMessageId };
}

describe("cancelRunAtomic message finalization (reviewer §2.1)", () => {
  it("linked run: marks its own streaming assistant message cancelled, not partial", () => {
    const { repo, chatId, branchId, userMessageId } = seedBranch("linked");
    const { runId, assistantId } = linkedRun(repo, chatId, branchId, userMessageId);
    const run = repo.runs.getRun(runId)!;

    const res = repo.runs.cancelRunAtomic(runId, run.state_version, "test cancel");
    expect(res.ok).toBe(true);

    const m = msg(assistantId);
    expect(m.status).toBe("cancelled");
    expect(m.status).not.toBe("partial");
  });

  it("linked run: does not touch another run's streaming message on the same branch", () => {
    const { repo, chatId, branchId, userMessageId } = seedBranch("tworuns");
    const a = linkedRun(repo, chatId, branchId, userMessageId);
    const b = linkedRun(repo, chatId, branchId, userMessageId);

    const runA = repo.runs.getRun(a.runId)!;
    repo.runs.cancelRunAtomic(a.runId, runA.state_version, "cancel A");

    // B's placeholder (also streaming on the same branch) must be untouched.
    expect(msg(b.assistantId).status).toBe("streaming");
    expect(msg(a.assistantId).status).toBe("cancelled");
  });

  it("unlinked fallback: cancels only the assistant reply to this run's user message", () => {
    const { repo, chatId, branchId, userMessageId } = seedBranch("unlinked");
    const { runId, userMessageId: parentId } = unlinkedRun(repo, chatId, branchId, userMessageId);

    // The acceptance-time binding: assistant reply parented to the user message.
    const placeholder = repo.conversations.appendMessage({
      chatId,
      branchId,
      parentMessageId: parentId,
      role: "assistant",
      content: "",
      status: "streaming",
    });
    // A decoy: a NEWER streaming assistant from a concurrent run, parented to
    // a DIFFERENT user message. The old branch-wide query would select this.
    const otherUser = repo.conversations.appendMessage({
      chatId,
      branchId,
      parentMessageId: null,
      role: "user",
      content: "other question",
      status: "complete",
    });
    const decoy = repo.conversations.appendMessage({
      chatId,
      branchId,
      parentMessageId: otherUser.id,
      role: "assistant",
      content: "",
      status: "streaming",
    });

    const run = repo.runs.getRun(runId)!;
    const res = repo.runs.cancelRunAtomic(runId, run.state_version, "test cancel");
    expect(res.ok).toBe(true);

    expect(msg(placeholder.id).status).toBe("cancelled");
    expect(msg(decoy.id).status).toBe("streaming");
  });

  it("unlinked fallback with content: still cancelled (a stopped answer is not a partial one)", () => {
    const { repo, chatId, branchId, userMessageId } = seedBranch("content");
    const { runId, userMessageId: parentId } = unlinkedRun(repo, chatId, branchId, userMessageId);
    const placeholder = repo.conversations.appendMessage({
      chatId,
      branchId,
      parentMessageId: parentId,
      role: "assistant",
      content: "Half a paragraph the user already saw",
      status: "streaming",
    });

    const run = repo.runs.getRun(runId)!;
    repo.runs.cancelRunAtomic(runId, run.state_version, "test cancel");
    expect(msg(placeholder.id).status).toBe("cancelled");
    // Content is preserved verbatim — only the status changes.
    expect(msg(placeholder.id).content).toBe("Half a paragraph the user already saw");
  });

  it("unlinked run without parent_message_id and no placeholder: no message rows change", () => {
    const { repo, chatId, branchId, userMessageId } = seedBranch("orphan");
    // Run with NO parent message at all (scheduled legacy shape is covered by
    // worker binding; this is the true orphan case).
    const run = repo.runs.createRun({
      chatId,
      branchId,
      parentMessageId: null,
      workScope: "chat",
      connectionId: null,
      modelId: null,
      budget: { maxModelCalls: 1, maxToolReads: 0, maxWallClockMs: 60_000 },
      frozenInput: { text: "x" },
    });
    // An unrelated streaming assistant exists on the branch (e.g. another
    // run's placeholder). The old fallback would have cancelled it.
    const unrelated = repo.conversations.appendMessage({
      chatId,
      branchId,
      parentMessageId: userMessageId,
      role: "assistant",
      content: "",
      status: "streaming",
    });

    const r = repo.runs.getRun(run.id)!;
    const res = repo.runs.cancelRunAtomic(run.id, r.state_version, "test cancel");
    expect(res.ok).toBe(true);
    expect(msg(unrelated.id).status).toBe("streaming");
  });
});
