export interface RawMessageRow {
  id: string;
  chat_id: string;
  branch_id: string;
  parent_message_id: string | null;
  role: string;
  content: string;
  status: string;
  settings_json: string | null;
  usage_json: string | null;
  parts_json?: string | null;
  context_excluded?: number;
  created_at: string;
}

/** Serialize a message row to the contracts Message DTO (camelCase, typed settings/usage). */
export function toMessageDTO(row: RawMessageRow): Record<string, unknown> {
  return {
    id: row.id,
    chatId: row.chat_id,
    branchId: row.branch_id,
    parentId: row.parent_message_id,
    role: row.role,
    content: row.content,
    status: row.status,
    contextExcluded: row.context_excluded === 1,
    settings: row.settings_json ? JSON.parse(row.settings_json) : null,
    usage: row.usage_json ? JSON.parse(row.usage_json) : null,
    createdAt: row.created_at,
    citations: [],
  };
}
