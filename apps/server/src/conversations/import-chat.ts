export interface ImportedBranch {
  id: string;
  parentId?: string | null;
  headMessageId?: string | null;
}

export interface ImportedMessage {
  id: string;
  branchId: string;
  parentId?: string | null;
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  status: string;
  contextExcluded?: boolean;
}

export interface ImportedChatPayload {
  schemaVersion: 1;
  chat: { title: string; archived?: boolean; pinned?: boolean };
  branches: ImportedBranch[];
  messages: ImportedMessage[];
}

export type ImportValidationResult =
  | { ok: true; orderedBranches: ImportedBranch[]; orderedMessages: ImportedMessage[] }
  | { ok: false; message: string };

const ALLOWED_IMPORT_STATUSES = new Set(["complete", "partial", "cancelled", "failed", "interrupted"]);
const MAX_IMPORT_BRANCHES = 500;
const MAX_IMPORT_MESSAGES = 20_000;

/**
 * Validate branch and message DAGs independently and return both arrays in
 * strict topological (parent-before-child) order so reordered valid exports
 * preserve exact ancestry and any cycle, duplicate, dangling ref, or invalid
 * status is rejected atomically before any DB write.
 */
export function validateAndOrderImport(payload: ImportedChatPayload): ImportValidationResult {
  if (payload.branches.length === 0) {
    return { ok: false, message: "Import must include at least one branch" };
  }
  if (payload.branches.length > MAX_IMPORT_BRANCHES) {
    return { ok: false, message: `Import exceeds maximum branch count (${MAX_IMPORT_BRANCHES})` };
  }
  if (payload.messages.length > MAX_IMPORT_MESSAGES) {
    return { ok: false, message: `Import exceeds maximum message count (${MAX_IMPORT_MESSAGES})` };
  }

  // 1. Validate branch graph (uniqueness, parent existence, acyclic, at least one root).
  const branchById = new Map<string, ImportedBranch>();
  for (const b of payload.branches) {
    if (branchById.has(b.id)) {
      return { ok: false, message: `Duplicate branch ID in import: ${b.id}` };
    }
    branchById.set(b.id, b);
  }

  for (const b of payload.branches) {
    if (b.parentId != null && !branchById.has(b.parentId)) {
      return { ok: false, message: `Branch ${b.id} references unknown parent branch ${b.parentId}` };
    }
  }

  const orderedBranches = topoSort(
    payload.branches,
    (b) => b.id,
    (b) => b.parentId ?? null,
  );
  if (!orderedBranches) {
    return { ok: false, message: "Cycle detected in imported branch graph" };
  }
  if (orderedBranches[0]!.parentId != null) {
    return { ok: false, message: "Imported branch graph must contain at least one root branch" };
  }

  // Build branch ancestor sets for head ownership validation.
  const branchAncestors = new Map<string, Set<string>>();
  for (const b of orderedBranches) {
    const anc = new Set<string>([b.id]);
    if (b.parentId != null) {
      const parentAnc = branchAncestors.get(b.parentId);
      if (parentAnc) {
        for (const a of parentAnc) anc.add(a);
      }
    }
    branchAncestors.set(b.id, anc);
  }

  // 2. Validate message graph (uniqueness, branch existence, status, parent existence, acyclic).
  const msgById = new Map<string, ImportedMessage>();
  for (const m of payload.messages) {
    if (msgById.has(m.id)) {
      return { ok: false, message: `Duplicate message ID in import: ${m.id}` };
    }
    if (!branchById.has(m.branchId)) {
      return { ok: false, message: `Message ${m.id} references unknown branch ${m.branchId}` };
    }
    if (!ALLOWED_IMPORT_STATUSES.has(m.status)) {
      return { ok: false, message: `Message ${m.id} has non-importable operational status "${m.status}"` };
    }
    msgById.set(m.id, m);
  }

  for (const m of payload.messages) {
    if (m.parentId != null && !msgById.has(m.parentId)) {
      return { ok: false, message: `Message ${m.id} references unknown parent ${m.parentId}` };
    }
  }

  const orderedMessages = topoSort(
    payload.messages,
    (m) => m.id,
    (m) => m.parentId ?? null,
  );
  if (!orderedMessages) {
    return { ok: false, message: "Cycle detected in imported message graph" };
  }

  // 3. Validate branch heads exist and belong to the branch or its ancestor path.
  for (const b of orderedBranches) {
    if (b.headMessageId != null) {
      const head = msgById.get(b.headMessageId);
      if (!head) {
        return { ok: false, message: `Branch ${b.id} references unknown head message ${b.headMessageId}` };
      }
      const allowedBranches = branchAncestors.get(b.id)!;
      if (!allowedBranches.has(head.branchId)) {
        return {
          ok: false,
          message: `Branch ${b.id} head message ${b.headMessageId} belongs to unrelated branch ${head.branchId}`,
        };
      }
    }
  }

  return { ok: true, orderedBranches, orderedMessages };
}

/** Kahn's algorithm topological sort for a forest/DAG where each node has at most one parent. */
function topoSort<T>(items: T[], getId: (item: T) => string, getParentId: (item: T) => string | null): T[] | null {
  const byId = new Map<string, T>();
  const children = new Map<string, string[]>();
  const roots: string[] = [];

  for (const item of items) {
    const id = getId(item);
    byId.set(id, item);
  }
  for (const item of items) {
    const id = getId(item);
    const parentId = getParentId(item);
    if (parentId == null) {
      roots.push(id);
    } else {
      const list = children.get(parentId) ?? [];
      list.push(id);
      children.set(parentId, list);
    }
  }

  const ordered: T[] = [];
  const queue = [...roots];
  while (queue.length > 0) {
    const id = queue.shift()!;
    const node = byId.get(id);
    if (!node) continue;
    ordered.push(node);
    const next = children.get(id);
    if (next) {
      for (const childId of next) queue.push(childId);
    }
  }

  if (ordered.length !== items.length) {
    return null; // Cycle detected (nodes with non-zero in-degree remained unreachable from roots)
  }
  return ordered;
}
