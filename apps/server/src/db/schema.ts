import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

export interface DbHandle {
  db: Database.Database;
  path: string;
}

export function openDatabase(path: string): DbHandle {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  db.pragma("synchronous = NORMAL");
  // Perf-5: keep temp structures (CTE recursion, sorts, DISTINCT) in RAM
  // and enlarge the page cache to ~16 MB — the ~2 MB default forces page
  // evictions on realistic databases.
  db.pragma("temp_store = MEMORY");
  db.pragma("cache_size = -16000");
  return { db, path };
}

export function runMigrations(db: Database.Database): { applied: number[]; alreadyApplied: number[] } {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);
  const applied = new Set(
    db.prepare("SELECT version FROM schema_migrations").all().map((r) => (r as { version: number }).version),
  );
  const newlyApplied: number[] = [];
  const already: number[] = [];

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) {
      already.push(migration.version);
      continue;
    }
    const apply = db.transaction(() => {
      migration.up(db);
      db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(
        migration.version,
        new Date().toISOString(),
      );
    });
    apply();
    newlyApplied.push(migration.version);
  }

  return { applied: newlyApplied, alreadyApplied: already };
}

export interface Migration {
  version: number;
  up: (db: Database.Database) => void;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    up: (db) => {
      db.exec(`
        CREATE TABLE users (
          id TEXT PRIMARY KEY,
          password_hash TEXT NOT NULL,
          password_salt TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          token_hash TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL,
          last_used_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          user_agent TEXT,
          revoked_at TEXT
        );
        CREATE INDEX idx_sessions_user ON sessions(user_id);
        CREATE INDEX idx_sessions_token ON sessions(token_hash);

        CREATE TABLE setup_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          setup_secret_hash TEXT,
          bootstrapped INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );

        CREATE TABLE projects (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          instructions TEXT NOT NULL DEFAULT '',
          allowed_connection_ids TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE chats (
          id TEXT PRIMARY KEY,
          project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
          title TEXT NOT NULL,
          archived INTEGER NOT NULL DEFAULT 0,
          pinned INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX idx_chats_project ON chats(project_id);
        CREATE INDEX idx_chats_updated ON chats(updated_at DESC);

        CREATE TABLE branches (
          id TEXT PRIMARY KEY,
          chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
          parent_id TEXT REFERENCES branches(id) ON DELETE SET NULL,
          head_message_id TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX idx_branches_chat ON branches(chat_id);

        CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
          branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
          parent_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          status TEXT NOT NULL,
          settings_json TEXT,
          usage_json TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX idx_messages_branch ON messages(branch_id, created_at);
        CREATE INDEX idx_messages_chat ON messages(chat_id, created_at);

        CREATE VIRTUAL TABLE message_fts USING fts5(
          message_id UNINDEXED,
          content
        );

        CREATE TABLE connections (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          kind TEXT NOT NULL,
          base_url TEXT NOT NULL,
          secret_ref TEXT,
          model_ids_json TEXT NOT NULL DEFAULT '[]',
          default_model_id TEXT,
          enabled INTEGER NOT NULL DEFAULT 1,
          verified_features_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE models (
          id TEXT PRIMARY KEY,
          connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
          model_id TEXT NOT NULL,
          display_name TEXT,
          context_tokens INTEGER,
          max_output_tokens INTEGER,
          reasoning_json TEXT,
          tools INTEGER,
          structured_output INTEGER,
          vision INTEGER,
          search INTEGER,
          pricing_json TEXT,
          price_source TEXT,
          verified_at TEXT,
          UNIQUE(connection_id, model_id)
        );
        CREATE INDEX idx_models_connection ON models(connection_id);

        CREATE TABLE runs (
          id TEXT PRIMARY KEY,
          chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
          branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
          parent_message_id TEXT,
          state TEXT NOT NULL,
          state_version INTEGER NOT NULL DEFAULT 1,
          work_scope TEXT NOT NULL,
          connection_id TEXT REFERENCES connections(id) ON DELETE SET NULL,
          model_id TEXT,
          budget_json TEXT NOT NULL,
          frozen_input_json TEXT,
          consumed_json TEXT NOT NULL,
          lease_owner TEXT,
          lease_expires_at INTEGER,
          fencing_generation INTEGER NOT NULL DEFAULT 0,
          error TEXT,
          created_at TEXT NOT NULL,
          started_at TEXT,
          finished_at TEXT
        );
        CREATE INDEX idx_runs_chat ON runs(chat_id);
        CREATE INDEX idx_runs_state ON runs(state);
        CREATE INDEX idx_runs_lease ON runs(lease_expires_at);

        CREATE TABLE attempts (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
          state TEXT NOT NULL,
          kind TEXT NOT NULL,
          usage_json TEXT,
          outcome_unknown INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          dispatched_at TEXT,
          received_at TEXT
        );
        CREATE INDEX idx_attempts_run ON attempts(run_id);

        CREATE TABLE steps (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
          order_index INTEGER NOT NULL,
          kind TEXT NOT NULL,
          status TEXT NOT NULL,
          input_digest TEXT NOT NULL,
          result_digest TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX idx_steps_run ON steps(run_id, order_index);

        CREATE TABLE events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
          seq INTEGER NOT NULL,
          type TEXT NOT NULL,
          at TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          UNIQUE(run_id, seq)
        );
        CREATE INDEX idx_events_run_seq ON events(run_id, seq);

        CREATE TABLE sources (
          id TEXT PRIMARY KEY,
          chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE,
          project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
          title TEXT NOT NULL,
          kind TEXT NOT NULL,
          origin TEXT NOT NULL,
          locator TEXT NOT NULL,
          revision TEXT,
          access_scope TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX idx_sources_chat ON sources(chat_id);

        CREATE TABLE source_versions (
          id TEXT PRIMARY KEY,
          source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
          content_hash TEXT NOT NULL,
          blob_ref TEXT NOT NULL,
          byte_size INTEGER NOT NULL,
          line_count INTEGER,
          extraction_status TEXT NOT NULL,
          parser_coverage_json TEXT,
          issues_json TEXT,
          total_bytes INTEGER NOT NULL DEFAULT 0,
          truncated INTEGER NOT NULL DEFAULT 0,
          observed_at TEXT NOT NULL
        );
        CREATE INDEX idx_source_versions_source ON source_versions(source_id);
        CREATE INDEX idx_source_versions_hash ON source_versions(content_hash);

        CREATE TABLE excerpts (
          id TEXT PRIMARY KEY,
          source_version_id TEXT NOT NULL REFERENCES source_versions(id) ON DELETE CASCADE,
          source_id TEXT NOT NULL,
          branch_id TEXT NOT NULL,
          locator TEXT NOT NULL,
          excerpt TEXT NOT NULL,
          capture_method TEXT NOT NULL,
          retrieved_at TEXT NOT NULL,
          truncated INTEGER NOT NULL DEFAULT 0,
          symbol TEXT,
          line_start INTEGER,
          line_end INTEGER,
          page INTEGER
        );
        CREATE INDEX idx_experiments_branch ON excerpts(branch_id);
        CREATE INDEX idx_experiments_source ON excerpts(source_id);

        CREATE TABLE questions (
          id TEXT PRIMARY KEY,
          branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
          parent_id TEXT REFERENCES questions(id) ON DELETE SET NULL,
          text TEXT NOT NULL,
          decision_affected TEXT,
          priority INTEGER NOT NULL DEFAULT 0,
          state TEXT NOT NULL,
          next_useful_check TEXT,
          blocker TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX idx_questions_branch ON questions(branch_id);

        CREATE TABLE claims (
          id TEXT PRIMARY KEY,
          branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
          statement TEXT NOT NULL,
          type TEXT NOT NULL,
          supporting_evidence_json TEXT NOT NULL DEFAULT '[]',
          conflicting_evidence_json TEXT NOT NULL DEFAULT '[]',
          dependencies_json TEXT NOT NULL DEFAULT '[]',
          status TEXT NOT NULL,
          semantic_check_json TEXT,
          last_checked_at TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX idx_claims_branch ON claims(branch_id);

        CREATE TABLE claim_evidence (
          claim_id TEXT NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
          evidence_id TEXT NOT NULL REFERENCES excerpts(id) ON DELETE CASCADE,
          relation TEXT NOT NULL,
          PRIMARY KEY (claim_id, evidence_id, relation)
        );

        CREATE TABLE dependencies (
          id TEXT PRIMARY KEY,
          from_id TEXT NOT NULL,
          from_kind TEXT NOT NULL,
          to_id TEXT NOT NULL,
          to_kind TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX idx_dependencies_to ON dependencies(to_id, to_kind);
        CREATE INDEX idx_dependencies_from ON dependencies(from_id, from_kind);

        CREATE TABLE IF NOT EXISTS message_claims (
          message_id TEXT NOT NULL,
          claim_id TEXT NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
          relation TEXT NOT NULL,
          PRIMARY KEY (message_id, claim_id, relation)
        );
        CREATE INDEX IF NOT EXISTS idx_message_claims_message ON message_claims(message_id);

        CREATE TABLE decisions (
          id TEXT PRIMARY KEY,
          branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
          selected_option TEXT NOT NULL,
          authorizing_turn_id TEXT,
          rationale TEXT NOT NULL,
          alternatives_json TEXT NOT NULL DEFAULT '[]',
          constraints_json TEXT NOT NULL DEFAULT '[]',
          affected_claims_json TEXT NOT NULL DEFAULT '[]',
          reversal_conditions_json TEXT NOT NULL DEFAULT '[]',
          superseded_by TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX idx_decisions_branch ON decisions(branch_id);

        CREATE TABLE documents (
          id TEXT PRIMARY KEY,
          chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
          branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          format TEXT NOT NULL,
          current_revision INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX idx_documents_chat ON documents(chat_id);

        CREATE TABLE document_versions (
          id TEXT PRIMARY KEY,
          document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
          revision INTEGER NOT NULL,
          author TEXT NOT NULL,
          base_revision INTEGER NOT NULL,
          sections_json TEXT NOT NULL,
          edit_records_json TEXT NOT NULL DEFAULT '[]',
          change_summary TEXT,
          created_at TEXT NOT NULL,
          UNIQUE(document_id, revision)
        );
        CREATE INDEX idx_doc_versions_doc ON document_versions(document_id, revision);

        CREATE TABLE grants (
          id TEXT PRIMARY KEY,
          subject_kind TEXT NOT NULL,
          subject_id TEXT NOT NULL,
          scope TEXT NOT NULL,
          scope_id TEXT NOT NULL,
          granted_at TEXT NOT NULL,
          revoked_at TEXT,
          note TEXT
        );
        CREATE INDEX idx_grants_scope ON grants(scope, scope_id);
        CREATE INDEX idx_grants_subject ON grants(subject_kind, subject_id);

        CREATE TABLE settings (
          user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          theme TEXT NOT NULL DEFAULT 'system',
          personal_instructions TEXT NOT NULL DEFAULT '',
          default_effort TEXT,
          default_detail TEXT NOT NULL DEFAULT 'adaptive',
          send_on_enter INTEGER NOT NULL DEFAULT 1,
          usage_cap_tokens_per_day INTEGER,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE effort_preferences (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          scope TEXT NOT NULL,
          chat_id TEXT,
          connection_id TEXT,
          model_id TEXT,
          effort TEXT,
          updated_at TEXT NOT NULL,
          UNIQUE(user_id, scope, chat_id, connection_id, model_id)
        );

        CREATE TABLE idempotency (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          key TEXT NOT NULL,
          request_digest TEXT NOT NULL,
          response_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(user_id, key)
        );

        CREATE TABLE usage_ledger (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          run_id TEXT,
          connection_id TEXT,
          model_id TEXT,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          reasoning_tokens INTEGER NOT NULL DEFAULT 0,
          cost_amount INTEGER,
          cost_currency TEXT,
          price_version TEXT,
          recorded_at TEXT NOT NULL
        );
        CREATE INDEX idx_usage_user ON usage_ledger(user_id, recorded_at);

        CREATE TABLE mcpservers (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          transport TEXT NOT NULL,
          endpoint TEXT,
          command TEXT,
          args_json TEXT,
          cwd TEXT,
          secret_ref TEXT,
          approved_tools_json TEXT NOT NULL DEFAULT '[]',
          disabled INTEGER NOT NULL DEFAULT 0,
          discovery_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE pins (
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          scope_id TEXT NOT NULL,
          text TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX idx_pins_scope ON pins(scope, scope_id);

        CREATE TABLE drafts (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          branch_id TEXT NOT NULL,
          text TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(user_id, branch_id)
        );
      `);
    },
  },
  {
    version: 2,
    up: (db) => {
      // Connections are owned by their creator; single-user instances get the
      // primary user backfilled so existing rows remain visible.
      db.exec(`
        ALTER TABLE connections ADD COLUMN owner_user_id TEXT REFERENCES users(id);

        CREATE TABLE IF NOT EXISTS attachments (
          id TEXT PRIMARY KEY,
          chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE,
          branch_id TEXT,
          message_id TEXT,
          filename TEXT NOT NULL,
          mime_type TEXT,
          byte_size INTEGER NOT NULL DEFAULT 0,
          blob_ref TEXT NOT NULL,
          source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_attachments_chat ON attachments(chat_id);
        CREATE INDEX IF NOT EXISTS idx_attachments_message ON attachments(message_id);
      `);
    },
  },
  {
    version: 3,
    up: (db) => {
      // Temporary chats are excluded from history, search, memory and backups.
      // They keep a creation timestamp and expire via the cleanup path.
      db.exec(`
        ALTER TABLE chats ADD COLUMN temporary INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE chats ADD COLUMN temporary_expires_at TEXT;

        CREATE TABLE IF NOT EXISTS memories (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          content TEXT NOT NULL,
          scope TEXT NOT NULL DEFAULT 'global',
          scope_id TEXT,
          source TEXT NOT NULL DEFAULT 'user',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_memories_user ON memories(user_id);
      `);
    },
  },
  {
    version: 4,
    up: (db) => {
      // Canonical assistant message per run: the placeholder is created in the
      // same transaction as enqueue, so events, streaming and reconciliation
      // all reference one immutable ID (never a lookup by status or run id).
      db.exec(`
        ALTER TABLE runs ADD COLUMN assistant_message_id TEXT;
        ALTER TABLE chats ADD COLUMN active_branch_id TEXT REFERENCES branches(id);
        ALTER TABLE drafts ADD COLUMN attachment_ids_json TEXT;
      `);
      // Backfill active branches: the latest branch per chat.
      db.exec(`
        UPDATE chats SET active_branch_id = (
          SELECT b.id FROM branches b WHERE b.chat_id = chats.id ORDER BY b.created_at DESC LIMIT 1
        ) WHERE active_branch_id IS NULL;
      `);
      // Backfill assistant_message_id for runs that already have a streaming
      // or completed assistant row: newest per run's branch created at/after
      // the run. Best effort; new runs always set it directly.
      db.exec(`
        UPDATE runs SET assistant_message_id = (
          SELECT m.id FROM messages m
          WHERE m.branch_id = runs.branch_id AND m.role = 'assistant'
          ORDER BY m.created_at DESC LIMIT 1
        ) WHERE assistant_message_id IS NULL;
      `);
    },
  },
  {
    version: 5,
    up: (db) => {
      // Correlated tool-call/tool-result parts persist on messages so a run
      // can resume across restarts and the transcript can show tool activity
      // without reconstructing from events.
      db.exec(`ALTER TABLE messages ADD COLUMN parts_json TEXT;`);
    },
  },
  {
    version: 6,
    up: (db) => {
      // Context controls: a user may exclude a specific message from future
      // inference context (explicit user choice, reversible, not deletion).
      db.exec(`ALTER TABLE messages ADD COLUMN context_excluded INTEGER NOT NULL DEFAULT 0;`);
    },
  },
  {
    version: 7,
    up: (db) => {
      // Optional subagents (§7): a child run references its parent run and
      // the root turn; objective is a short human-readable task statement.
      // Nullable for ordinary runs. NULL parent = primary run.
      db.exec(`
        ALTER TABLE runs ADD COLUMN parent_run_id TEXT REFERENCES runs(id) ON DELETE CASCADE;
        ALTER TABLE runs ADD COLUMN root_run_id TEXT REFERENCES runs(id) ON DELETE CASCADE;
        ALTER TABLE runs ADD COLUMN objective TEXT;
        CREATE INDEX idx_runs_parent ON runs(parent_run_id);
        CREATE INDEX idx_runs_root ON runs(root_run_id);
      `);
    },
  },
  {
    version: 8,
    up: (db) => {
      // §3/§4/§5/§6 schema additions:
      // - attempts: root attribution, finish_reason, error, cost_status
      // - events: enforce at most one terminal event per run (deduplicate first)
      // - runs: bounded private result_excerpt & subagent_call_id for child runs
      // - attachments: owner/project/source_version scoping
      // - settings: owner-scoped subagent defaults
      // - projects: icon, color, default_model_ref_id, archived
      // - prompt_presets: reusable prompt presets
      // - mcpservers: oauth metadata & vault secret ref for OAuth tokens
      db.exec(`
        ALTER TABLE attempts ADD COLUMN root_run_id TEXT REFERENCES runs(id) ON DELETE CASCADE;
        ALTER TABLE attempts ADD COLUMN finish_reason TEXT;
        ALTER TABLE attempts ADD COLUMN error TEXT;
        ALTER TABLE attempts ADD COLUMN cost_status TEXT NOT NULL DEFAULT 'unknown';
        UPDATE attempts SET root_run_id = COALESCE(
          (SELECT COALESCE(r.root_run_id, r.id) FROM runs r WHERE r.id = attempts.run_id),
          run_id
        ) WHERE root_run_id IS NULL;
        CREATE INDEX IF NOT EXISTS idx_attempts_root ON attempts(root_run_id);

        DELETE FROM events
        WHERE type = 'terminal'
          AND id NOT IN (
            SELECT MIN(id) FROM events WHERE type = 'terminal' GROUP BY run_id
          );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_events_one_terminal ON events(run_id) WHERE type = 'terminal';

        ALTER TABLE runs ADD COLUMN result_excerpt TEXT;
        ALTER TABLE runs ADD COLUMN subagent_call_id TEXT;

        ALTER TABLE attachments ADD COLUMN owner_user_id TEXT REFERENCES users(id);
        ALTER TABLE attachments ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;
        ALTER TABLE attachments ADD COLUMN source_version_id TEXT REFERENCES source_versions(id) ON DELETE SET NULL;
        UPDATE attachments SET owner_user_id = (SELECT id FROM users ORDER BY created_at ASC LIMIT 1)
          WHERE owner_user_id IS NULL;
        UPDATE attachments SET project_id = (SELECT c.project_id FROM chats c WHERE c.id = attachments.chat_id)
          WHERE project_id IS NULL AND chat_id IS NOT NULL;

        ALTER TABLE settings ADD COLUMN subagents_json TEXT;

        ALTER TABLE projects ADD COLUMN icon TEXT;
        ALTER TABLE projects ADD COLUMN color TEXT;
        ALTER TABLE projects ADD COLUMN default_model_ref_id TEXT;
        ALTER TABLE projects ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;

        CREATE TABLE IF NOT EXISTS prompt_presets (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          content TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_prompt_presets_user ON prompt_presets(user_id);

        ALTER TABLE mcpservers ADD COLUMN oauth_json TEXT;
        ALTER TABLE mcpservers ADD COLUMN oauth_secret_ref TEXT;
      `);
    },
  },
  {
    version: 9,
    up: (db) => {
      // §2 concurrent in-flight token reservation tracking on attempts.
      db.exec(`
        ALTER TABLE attempts ADD COLUMN reserved_output_tokens INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE attempts ADD COLUMN reserved_input_tokens INTEGER NOT NULL DEFAULT 0;
      `);
    },
  },
  {
    version: 10,
    up: (db) => {
      // Image workflow: decoded attachment geometry, immutable image lineage
      // (assets + revisions), persisted region selections/masks, and explicit
      // per-model image generation/editing capabilities.
      db.exec(`
        ALTER TABLE attachments ADD COLUMN width INTEGER;
        ALTER TABLE attachments ADD COLUMN height INTEGER;
        ALTER TABLE attachments ADD COLUMN pixel_hash TEXT;
        ALTER TABLE attachments ADD COLUMN normalized_blob_ref TEXT;

        ALTER TABLE models ADD COLUMN image_capabilities_json TEXT;
        ALTER TABLE settings ADD COLUMN default_image_model_ref_id TEXT;

        CREATE TABLE IF NOT EXISTS image_assets (
          id TEXT PRIMARY KEY,
          owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE,
          project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
          branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL,
          attachment_id TEXT REFERENCES attachments(id) ON DELETE SET NULL,
          head_revision_id TEXT,
          title TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_image_assets_chat ON image_assets(chat_id);
        CREATE INDEX IF NOT EXISTS idx_image_assets_owner ON image_assets(owner_user_id);

        CREATE TABLE IF NOT EXISTS image_revisions (
          id TEXT PRIMARY KEY,
          asset_id TEXT NOT NULL REFERENCES image_assets(id) ON DELETE CASCADE,
          parent_revision_id TEXT REFERENCES image_revisions(id) ON DELETE SET NULL,
          operation TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'accepted',
          blob_ref TEXT NOT NULL,
          mask_blob_ref TEXT,
          mime_type TEXT NOT NULL,
          width INTEGER NOT NULL,
          height INTEGER NOT NULL,
          pixel_hash TEXT NOT NULL,
          prompt TEXT,
          model_id TEXT,
          connection_id TEXT,
          run_id TEXT,
          metadata_json TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_image_revisions_asset ON image_revisions(asset_id, created_at);

        CREATE TABLE IF NOT EXISTS image_selections (
          id TEXT PRIMARY KEY,
          owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE,
          branch_id TEXT REFERENCES branches(id) ON DELETE CASCADE,
          attachment_id TEXT REFERENCES attachments(id) ON DELETE CASCADE,
          revision_id TEXT REFERENCES image_revisions(id) ON DELETE CASCADE,
          label TEXT NOT NULL,
          note TEXT NOT NULL DEFAULT '',
          kind TEXT NOT NULL,
          bbox_json TEXT NOT NULL,
          geometry_json TEXT NOT NULL,
          mask_blob_ref TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_image_selections_rev ON image_selections(revision_id);
        CREATE INDEX IF NOT EXISTS idx_image_selections_att ON image_selections(attachment_id);
      `);
    },
  },
  {
    version: 11,
    up: (db) => {
      // P0 B: drafts gain a real branch foreign key so deleting a branch,
      // chat, project cascade or expired temporary chat removes its drafts
      // automatically. Existing orphaned drafts (their branch no longer
      // exists) are dropped: a purged conversation must not leave its unsent
      // prompt in the live database or in a sanitized backup.
      db.exec(`
        CREATE TABLE drafts_rebuilt (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
          text TEXT NOT NULL,
          attachment_ids_json TEXT,
          updated_at TEXT NOT NULL,
          UNIQUE(user_id, branch_id)
        );
        INSERT INTO drafts_rebuilt (id, user_id, branch_id, text, attachment_ids_json, updated_at)
          SELECT d.id, d.user_id, d.branch_id, d.text, d.attachment_ids_json, d.updated_at
          FROM drafts d
          WHERE EXISTS (SELECT 1 FROM branches b WHERE b.id = d.branch_id);
        DROP TABLE drafts;
        ALTER TABLE drafts_rebuilt RENAME TO drafts;
        CREATE INDEX IF NOT EXISTS idx_drafts_branch ON drafts(branch_id);
        DELETE FROM drafts WHERE branch_id NOT IN (SELECT id FROM branches);
      `);
    },
  },
  {
    version: 12,
    up: (db) => {
      // P0 C: monotonic connection configuration revision. Bumped
      // transactionally on every identity-affecting change (endpoint,
      // protocol, credential, enablement). Dispatch captures the revision at
      // acceptance and rechecks it before every outbound request; discovery
      // validates it in the same transaction that updates the catalog, so a
      // stale listing can never attach to a newer configuration.
      db.exec(`
        ALTER TABLE connections ADD COLUMN config_revision INTEGER NOT NULL DEFAULT 1;
        CREATE INDEX IF NOT EXISTS idx_models_connection ON models(connection_id);
      `);
    },
  },
  {
    version: 13,
    up: (db) => {
      // Durable accounting independent of chat retention (audit holds, P0 5):
      // an unpriced hold (attempt received, usage never reported) currently
      // cascades away when the run or chat is deleted, so the daily cap can
      // be bypassed by deleting the conversation. The existing usage_ledger
      // is already run-independent (run_id nullable); give it a UNIQUE
      // attempt identity and migrate every OPEN attempt (usage unknown) into
      // it exactly once. Attempt settlement reconciles the ledger row.
      db.exec(`
        ALTER TABLE usage_ledger ADD COLUMN attempt_id TEXT;
        ALTER TABLE usage_ledger ADD COLUMN state TEXT;
        ALTER TABLE usage_ledger ADD COLUMN reserved_total_tokens INTEGER;
        ALTER TABLE usage_ledger ADD COLUMN settled_total_tokens INTEGER;
        ALTER TABLE usage_ledger ADD COLUMN resolved_at TEXT;
        ALTER TABLE usage_ledger ADD COLUMN reason TEXT;
        CREATE UNIQUE INDEX idx_ledger_attempt ON usage_ledger(attempt_id);
        INSERT OR IGNORE INTO usage_ledger (id, user_id, attempt_id, state, recorded_at)
          SELECT 'ledger-' || a.id, (SELECT id FROM users ORDER BY created_at ASC LIMIT 1), a.id, 'hold', a.created_at
          FROM attempts a
          WHERE a.usage_json IS NULL
            AND a.state IN ('reserved', 'dispatched', 'received', 'uncertain', 'dispatch_uncertain');
      `);
    },
  },
  {
    // v14 (acceptance review §4/§5/§7): citation anchor, lookup index, and
    // repair of the legacy holds that migration 13 left unpriced.
    version: 14,
    up: (db) => {
      // Provenance: the producing run records the document version it
      // generated so citations resolve through the right revision.
      db.prepare("ALTER TABLE runs ADD COLUMN generated_document_version_id TEXT REFERENCES document_versions(id)").run();
      // History: the chat-detail run lookup by assistant message (§7).
      db.prepare("CREATE INDEX IF NOT EXISTS idx_runs_assistant_message ON runs(assistant_message_id)").run();
      // Ledger repair: migration 13 keyed holds by attempt but wrote
      // reserved_total_tokens = 0. Rebuild unpriced open holds from the
      // attempt's recorded reservation, and set its state to the current
      // vocabulary. Never touch settled or refunded records.
      db.prepare(
        `UPDATE usage_ledger SET state = 'uncertain'
          WHERE state = 'dispatch_uncertain'`,
      ).run();
      db.prepare(
        `UPDATE usage_ledger SET reserved_total_tokens = (
            SELECT COALESCE(a.reserved_input_tokens, 0) + COALESCE(a.reserved_output_tokens, 0)
            FROM attempts a WHERE a.id = usage_ledger.attempt_id
          )
          WHERE state IN ('hold', 'uncertain') AND (reserved_total_tokens IS NULL OR reserved_total_tokens = 0)`,
      ).run();
    },
  },
  {
    // v15 (acceptance round 2): message-to-claim links so evidence-backed
    // answers carry their citations independently of document creation, and
    // the forward hold repair for installations that already ran the
    // ORIGINAL migration 13 (744c783 release) — that version omitted the
    // actual 'uncertain' state and the unpriced-amount fix.
    version: 15,
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS message_claims (
          message_id TEXT NOT NULL,
          claim_id TEXT NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
          relation TEXT NOT NULL,
          PRIMARY KEY (message_id, claim_id, relation)
        );
        CREATE INDEX IF NOT EXISTS idx_message_claims_message ON message_claims(message_id);
      `);
      // Normalize the unresolved state vocabulary first (original 13 wrote
      // 'dispatch_uncertain'; the worker settles 'uncertain').
      db.prepare(`UPDATE usage_ledger SET state = 'uncertain' WHERE state = 'dispatch_uncertain'`).run();
      // Insert missing holds for open attempts with no usage reported and
      // no ledger row (original 13's IN list missed 'uncertain').
      db.prepare(
        `INSERT OR IGNORE INTO usage_ledger (id, user_id, attempt_id, state, recorded_at)
          SELECT 'ledger-' || a.id,
            COALESCE((SELECT user_id FROM usage_ledger LIMIT 1), (SELECT id FROM users ORDER BY created_at ASC LIMIT 1)),
            a.id, 'hold', a.created_at
          FROM attempts a
          WHERE a.usage_json IS NULL
            AND a.state IN ('reserved', 'dispatched', 'received', 'uncertain')
            AND NOT EXISTS (SELECT 1 FROM usage_ledger l WHERE l.attempt_id = a.id)`,
      ).run();
      // Repair missing amounts from each attempt's recorded reservation.
      db.prepare(
        `UPDATE usage_ledger SET reserved_total_tokens = (
            SELECT COALESCE(a.reserved_input_tokens, 0) + COALESCE(a.reserved_output_tokens, 0)
            FROM attempts a WHERE a.id = usage_ledger.attempt_id
          )
          WHERE state IN ('hold', 'uncertain') AND (reserved_total_tokens IS NULL OR reserved_total_tokens = 0)`,
      ).run();
    },
  },
  {
    // v16 (acceptance round 3 §append): section-level claim edges so an
    // ordinary editorial edit carries each preserved section's evidence
    // forward individually instead of dropping the whole document's
    // provenance when any part changes. The publisher seeds the base
    // revision's section→claim rows; the revision writer copies per section.
    // HISTORICAL IDENTITY (§review round 3): migration 16 was FIRST RELEASED
    // as the section_claims table (commit b7ebe91) and keeps that identity.
    version: 16,
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS section_claims (
          version_id TEXT NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
          section_id TEXT NOT NULL,
          claim_id TEXT NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
          relation TEXT NOT NULL,
          PRIMARY KEY (version_id, section_id, claim_id)
        );
        CREATE INDEX IF NOT EXISTS idx_section_claims_version ON section_claims(version_id);
        CREATE INDEX IF NOT EXISTS idx_section_claims_claim ON section_claims(claim_id);
      `);
    },
  },
  {
    // Operator MCP launch-profile binding (§F): the persisted stdio config
    // keeps the OPERATOR PROFILE ID and the approved definition identity it
    // was registered under. A snapshot's command/args are provenance only:
    // startup and registration must re-resolve the CURRENT operator file,
    // and a missing or changed profile disables the server pending explicit
    // re-approval (never trusts the stored snapshot after restore).
    // HISTORICAL IDENTITY (§review round 3): this is migration 17. Migration
    // 16 remains the section_claims table exactly as first released — a
    // populated version-16 database must upgrade in place without renumbering.
    version: 17,
    up: (db) => {
      db.exec(`
        ALTER TABLE mcpservers ADD COLUMN launch_profile_id TEXT;
        ALTER TABLE mcpservers ADD COLUMN launch_profile_hash TEXT;
      `);
    },
  },
  {
    // Convergence (§R12): a database created by the 73ba573 build wrote a
    // DIFFERENT migration 17 (section_claims lived there) and recorded
    // version 18 for the profile columns. This build renumbered section
    // claims back to 16 and moved profiles to 17. Convergence accepts both
    // historical layouts, applies only the operations that are missing, and
    // records THIS build's ladder identity. Never rewrites rows, never
    // lowers a recorded version, and never re-runs a conflicting ALTER.
    // A future schema (version > 19) is rejected by startup preflight.
    version: 19,
    up: (db) => {
      const hasColumn = (table: string, column: string): boolean =>
        (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>)
          .some((c) => c.name === column);
      const hasTable = (name: string): boolean =>
        (db.prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
        ).get(name) as { name: string } | undefined) !== undefined;
      // section_claims must exist under its canonical (original-16) shape.
      if (!hasTable("section_claims")) {
        db.exec(`
          CREATE TABLE section_claims (
            version_id TEXT NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
            section_id TEXT NOT NULL,
            claim_id TEXT NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
            relation TEXT NOT NULL,
            PRIMARY KEY (version_id, section_id, claim_id)
          );
          CREATE INDEX IF NOT EXISTS idx_section_claims_version ON section_claims(version_id);
          CREATE INDEX IF NOT EXISTS idx_section_claims_claim ON section_claims(claim_id);
        `);
      }
      // Profile columns: add whichever is missing (either layout may lack
      // one or both; the prior-18 shape already has both).
      if (!hasColumn("mcpservers", "launch_profile_id")) {
        db.exec("ALTER TABLE mcpservers ADD COLUMN launch_profile_id TEXT");
      }
      if (!hasColumn("mcpservers", "launch_profile_hash")) {
        db.exec("ALTER TABLE mcpservers ADD COLUMN launch_profile_hash TEXT");
      }
    },
  },
  {
    // §R06 durable run control: one checkpoint row per pausable run. Holds
    // the resume cursor (next stage index), the active-time budget already
    // consumed, the accepted-intent version the checkpoint belongs to, and
    // the steering command sequence (exactly-once application, dedup by
    // command ID). Written under the lease at a safe stage boundary before
    // the lease is released; revalidated on resume.
    version: 20,
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS run_control (
          run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
          paused INTEGER NOT NULL DEFAULT 0,
          next_stage_index INTEGER NOT NULL DEFAULT 0,
          active_elapsed_ms INTEGER NOT NULL DEFAULT 0,
          command_seq INTEGER NOT NULL DEFAULT 0,
          accepted_version TEXT,
          checkpoint_json TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS run_commands (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
          seq INTEGER NOT NULL,
          action TEXT NOT NULL,
          payload_json TEXT,
          applied INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_run_commands_run ON run_commands(run_id, seq);
      `);
    },
  },
  {
    // §5 mention aliases: a display name is presentation, never execution
    // identity. Aliases are unique across the (single-owner) server table so
    // renames never break mentions and same-named servers cannot silently
    // substitute for each other. Existing rows receive a deterministic
    // slug; collisions resolve by appending the server ID suffix.
    version: 21,
    up: (db) => {
      db.exec(`ALTER TABLE mcpservers ADD COLUMN mention_alias TEXT`);
      db.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_mcpservers_alias ON mcpservers(mention_alias) WHERE mention_alias IS NOT NULL`,
      );
      type Row = { id: string; name: string; mention_alias: string | null };
      // Stable row order so concurrent-ish upgrades on copies converge to the
      // same allocation (review §3 P1: deterministic upgrade).
      const rows = db.prepare("SELECT id, name, mention_alias FROM mcpservers ORDER BY id").all() as Row[];
      const RESERVED = new Set(["noesis", "system", "operator", "internal", "mcp"]);
      const slug = (name: string) =>
        name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "mcp";
      const seen = new Set<string>();
      for (const row of rows) {
        if (row.mention_alias) {
          seen.add(row.mention_alias);
          continue;
        }
        const base = slug(row.name);
        const tail = row.id.replace(/[^a-z0-9]/gi, "").slice(-6);
        // Reserve suffix space WITHIN the 48-char budget, then retry with
        // numeric suffixes until the candidate is unique across BOTH the
        // seen set and the table (P1 §3.2: cloned name/ID tails, reserved
        // names and duplicate tails must all converge to distinct aliases).
        let alias = RESERVED.has(base) ? `${base.slice(0, 48 - tail.length - 1).replace(/-+$/, "")}-${tail}` : base;
        for (let attempt = 0; ; attempt++) {
          if (!seen.has(alias) && !db.prepare("SELECT 1 FROM mcpservers WHERE mention_alias = ?").get(alias)) break;
          const suffix = `${tail}${attempt}`;
          alias = `${base.slice(0, Math.max(1, 48 - suffix.length - 1)).replace(/-+$/, "")}-${suffix}`;
        }
        seen.add(alias);
        db.prepare("UPDATE mcpservers SET mention_alias = ? WHERE id = ?").run(alias, row.id);
      }
    },
  },
  {
    // §10: drafts carry the selected MCP chips (branch-bound selection
    // metadata). NULL = no selection recorded (default behavior).
    version: 22,
    up: (db) => {
      db.exec("ALTER TABLE drafts ADD COLUMN mcp_selection_json TEXT");
    },
  },
  {
    version: 23,
    up: (db) => {
      // Cost workstream: cache-aware accounting. Cached input = prefix tokens
      // served from the provider cache; cache-write input = tokens written to
      // the cache this call (Anthropic cache_creation). Both are subsets of
      // input_tokens (cache-write is billed, cache-read is billed cheaper).
      db.exec("ALTER TABLE usage_ledger ADD COLUMN cached_input_tokens INTEGER NOT NULL DEFAULT 0");
      db.exec("ALTER TABLE usage_ledger ADD COLUMN cache_write_input_tokens INTEGER NOT NULL DEFAULT 0");
    },
  },
  {
    version: 24,
    up: (db) => {
      // Monetary spending caps per window. Amounts are integer subunits of
      // cost_currency; NULL cap = unlimited for that window. Column checks
      // keep historical layouts converging (same contract as migration 19):
      // a fixture or legacy DB without the settings table yet gets it from
      // migration 1 on the normal ladder, and convergence never throws.
      const hasColumn = (table: string, column: string): boolean =>
        (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
      if (hasColumn("settings", "spend_cap_daily_amount")) return;
      if (!hasColumn("settings", "user_id")) {
        db.exec("CREATE TABLE IF NOT EXISTS settings (user_id TEXT PRIMARY KEY, personal_instructions TEXT NOT NULL DEFAULT '', default_detail TEXT NOT NULL DEFAULT 'adaptive', send_on_enter INTEGER NOT NULL DEFAULT 1, usage_cap_tokens_per_day INTEGER, updated_at TEXT NOT NULL)");
      }
      db.exec("ALTER TABLE settings ADD COLUMN spend_cap_daily_amount INTEGER");
      db.exec("ALTER TABLE settings ADD COLUMN spend_cap_weekly_amount INTEGER");
      db.exec("ALTER TABLE settings ADD COLUMN spend_cap_monthly_amount INTEGER");
      db.exec("ALTER TABLE settings ADD COLUMN spend_cap_currency TEXT");
    },
  },
  {
    version: 25,
    up: (db) => {
      // Conversation compaction: persistent per-chat/branch summaries that
      // cover a contiguous prefix of a branch's history, so context-budget
      // truncation can re-inject a pinned summary instead of silently
      // dropping the oldest turns.
      db.exec(`
        CREATE TABLE IF NOT EXISTS chat_summaries (
          id TEXT PRIMARY KEY,
          chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
          branch_id TEXT,
          covers_from_message_id TEXT,
          covers_to_message_id TEXT,
          summary_text TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_chat_summaries_chat_branch ON chat_summaries(chat_id, branch_id);
      `);
    },
  },
  {
    version: 26,
    up: (db) => {
      // Responsibility→model routing table (cost workstream §4): JSON object
      // mapping internal subtask names to {connectionId, modelId}. Absent
      // entries fall back to the run's primary model. Column-checked like
      // migration 24 so historical-layout convergence never throws.
      const hasColumn = (table: string, column: string): boolean =>
        (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
      if (!hasColumn("settings", "routing_json")) {
        db.exec("ALTER TABLE settings ADD COLUMN routing_json TEXT");
      }
    },
  },
  {
    version: 27,
    up: (db) => {
      // Monetary admission (round-3 P0 §2): durable MONEY holds on the
      // ledger. reserved_total_tokens alone cannot measure exposure — two
      // concurrent 595-token holds at 10 subunits/token are 11,900 subunits
      // of projected spend, not 1,190. Each hold now carries the worst-case
      // projected amount, its currency, and the pricing snapshot version
      // accepted at reservation so settlement reconciles against the price
      // the cap admitted, not whatever the catalog says after a rate change.
      // Existing unresolved rows keep their token holds; their money amount
      // stays NULL = unknown liability (never treated as zero).
      const hasColumn = (table: string, column: string): boolean =>
        (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
      if (hasColumn("usage_ledger", "reserved_cost_amount")) return;
      db.exec("ALTER TABLE usage_ledger ADD COLUMN reserved_cost_amount INTEGER");
      db.exec("ALTER TABLE usage_ledger ADD COLUMN reserved_cost_currency TEXT");
      db.exec("ALTER TABLE usage_ledger ADD COLUMN reserved_price_version TEXT");
      db.exec("ALTER TABLE usage_ledger ADD COLUMN settled_cost_amount INTEGER");
      // Full pricing snapshot the cap admitted: settlement prices the
      // receipt from THIS JSON even if the catalog rate changed mid-flight.
      db.exec("ALTER TABLE usage_ledger ADD COLUMN reserved_pricing_json TEXT");
      // Telemetry availability (round-3 P1): cached counters must persist
      // as NULL when a provider frame carried none — a missing frame is
      // data absence, not a measured zero tier. Migration 23 created the
      // columns NOT NULL; SQLite cannot alter that in place, so the ledger
      // is rebuilt with nullable columns (same contract, NULL now legal).
      const recreate = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'usage_ledger'`).get() as { sql: string } | undefined;
      if (recreate && recreate.sql.includes("cached_input_tokens INTEGER NOT NULL")) {
        db.exec(`CREATE TABLE usage_ledger_new (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          run_id TEXT,
          connection_id TEXT,
          model_id TEXT,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          reasoning_tokens INTEGER NOT NULL DEFAULT 0,
          cached_input_tokens INTEGER,
          cache_write_input_tokens INTEGER,
          cost_amount INTEGER,
          cost_currency TEXT,
          price_version TEXT,
          recorded_at TEXT NOT NULL,
          attempt_id TEXT UNIQUE,
          state TEXT NOT NULL DEFAULT 'hold',
          reserved_total_tokens INTEGER,
          settled_total_tokens INTEGER,
          resolved_at TEXT,
          reason TEXT,
          reserved_cost_amount INTEGER,
          reserved_cost_currency TEXT,
          reserved_price_version TEXT,
          settled_cost_amount INTEGER,
          reserved_pricing_json TEXT
        )`);
        // Column-NAMED copy (not SELECT *): historical layouts may lack the
        // later columns (state from migration 13, telemetry from 23); every
        // source column is copied where it exists, NULL where it does not,
        // and state falls back to its migration-13 vocabulary.
        const ledgerCols = (db.prepare("PRAGMA table_info(usage_ledger)").all() as Array<{ name: string }>).map((c) => c.name);
        // has(name) → plain column reference; missing → literal fallback
        // aliased to the new column name. The legacy D1 fixture layout is
        // (id, user_id, tokens, created_at) — every modern column absent.
        const col = (name: string, fallback: string): string =>
          ledgerCols.includes(name) ? name : `${fallback} AS ${name}`;
        const coalesce = (name: string, fallback: string, castAs: string): string =>
          ledgerCols.includes(name) ? `COALESCE(${name}, ${fallback}) AS ${castAs}` : `${fallback} AS ${castAs}`;
        const copyCols = [
          col("id", "'l-legacy-' || rowid"), col("user_id", "(SELECT id FROM users ORDER BY created_at ASC LIMIT 1)"),
          col("run_id", "NULL"), col("connection_id", "NULL"), col("model_id", "NULL"),
          // Legacy token counts live in a single `tokens` column; attribute
          // them to input so a migrated legacy row stays visible in usage.
          ledgerCols.includes("input_tokens") ? "input_tokens"
            : ledgerCols.includes("tokens") ? "COALESCE(tokens, 0) AS input_tokens" : "0 AS input_tokens",
          col("output_tokens", "0"), col("reasoning_tokens", "0"),
          // Old schemas defaulted both to zero even without provider telemetry.
          col("cached_input_tokens", "NULL"),
          col("cache_write_input_tokens", "NULL"),
          col("cost_amount", "NULL"), col("cost_currency", "NULL"), col("price_version", "NULL"),
          ledgerCols.includes("recorded_at") ? "recorded_at"
            : ledgerCols.includes("created_at") ? "COALESCE(created_at, '') AS recorded_at" : "'' AS recorded_at",
          col("attempt_id", "NULL"),
          coalesce("state", ledgerCols.includes("attempt_id") ? "CASE WHEN attempt_id IS NULL THEN 'settled' ELSE 'hold' END" : "'settled'", "state"),
          col("reserved_total_tokens", "NULL"), col("settled_total_tokens", "NULL"),
          col("resolved_at", "NULL"), col("reason", "NULL"),
        ].join(", ");
        db.exec(`INSERT INTO usage_ledger_new (id, user_id, run_id, connection_id, model_id, input_tokens, output_tokens, reasoning_tokens,
          cached_input_tokens, cache_write_input_tokens, cost_amount, cost_currency, price_version, recorded_at,
          attempt_id, state, reserved_total_tokens, settled_total_tokens, resolved_at, reason)
          SELECT ${copyCols} FROM usage_ledger`);
        db.exec("UPDATE usage_ledger_new SET cached_input_tokens=NULL, cache_write_input_tokens=NULL WHERE cached_input_tokens=0 AND cache_write_input_tokens=0");
        db.exec("DROP TABLE usage_ledger");
        db.exec("ALTER TABLE usage_ledger_new RENAME TO usage_ledger");
        db.exec("CREATE INDEX IF NOT EXISTS idx_usage_user ON usage_ledger(user_id, recorded_at)");
        db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_attempt ON usage_ledger(attempt_id)");
      }
    },
  },
  {
    version: 28,
    up: (db) => {
      db.exec("ALTER TABLE usage_ledger ADD COLUMN cost_remainder_micros INTEGER NOT NULL DEFAULT 0");
      // Charges and historical usage records have no reservation identity.
      db.exec("UPDATE usage_ledger SET state='settled' WHERE attempt_id IS NULL AND state='hold' AND reserved_total_tokens IS NULL AND reserved_cost_amount IS NULL");
    },
  },
  {
    // v29 (auth hardening): persistent per-identity failed-login tracking so
    // brute-force protection survives process restarts. Identity is the
    // source IP when present, else a fixed bucket — the primary user is the
    // only login target, so a per-identity counter is the meaningful scope.
    // Cooldown state (failed_count, cooldown_until) is read by /login before
    // password verification and cleared on success.
    version: 29,
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS login_throttle (
        identity TEXT PRIMARY KEY,
        failed_count INTEGER NOT NULL DEFAULT 0,
        cooldown_until TEXT,
        updated_at TEXT NOT NULL
      )`);
    },
  },
  {
    // v30 (automations): first-class user schedules over the durable run
    // engine. `scheduled_jobs` holds the definition (recurrence, timezone,
    // execution config, authorization limits, next-run bookkeeping);
    // `scheduled_job_runs` holds one row per occurrence keyed by the unique
    // (schedule_id, scheduled_for) identity — atomic claiming inserts that
    // row, so two competing workers can never both execute one occurrence,
    // and crash recovery is "the occurrence row exists but has no finished
    // run": the reaper re-queues it.
    version: 30,
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS scheduled_jobs (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        cron TEXT NOT NULL,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        start_at TEXT,
        expire_at TEXT,
        overlap_policy TEXT NOT NULL DEFAULT 'skip',
        max_duration_ms INTEGER,
        chat_id TEXT,
        frozen_input_json TEXT NOT NULL,
        max_model_calls INTEGER,
        max_cost_amount INTEGER,
        max_cost_currency TEXT,
        next_run_at TEXT,
        last_run_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_scheduled_jobs_due ON scheduled_jobs(enabled, next_run_at)`);
      db.exec(`CREATE TABLE IF NOT EXISTS scheduled_job_runs (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL,
        scheduled_for TEXT NOT NULL,
        claimed_at TEXT,
        started_at TEXT,
        finished_at TEXT,
        state TEXT NOT NULL DEFAULT 'claimed',
        run_id TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(schedule_id, scheduled_for)
      )`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_scheduled_job_runs_schedule ON scheduled_job_runs(schedule_id, scheduled_for)`);
    },
  },
  {
    version: 31,
    up: (db) => {
      // Personal access tokens (P2 audit): headless CLI/webhook access.
      // Only the SHA-256 of the secret is stored; the plaintext is shown
      // exactly once at creation.
      db.exec(`CREATE TABLE IF NOT EXISTS api_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        prefix TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        expires_at TEXT
      )`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id)`);
    },
  },
  {
    version: 32,
    up: (db) => {
      db.exec("CREATE TABLE service_principals (id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, token_prefix TEXT NOT NULL, scopes_json TEXT NOT NULL, created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL, created_at TEXT NOT NULL, last_used_at TEXT, expires_at TEXT, revoked_at TEXT)");
      db.exec("CREATE INDEX idx_service_principals_created_by ON service_principals(created_by_user_id)");
      db.exec("CREATE TABLE project_bindings (id TEXT PRIMARY KEY, aviarchy_project_ref TEXT NOT NULL, service_principal_id TEXT NOT NULL REFERENCES service_principals(id) ON DELETE RESTRICT, state TEXT NOT NULL CHECK (state IN ('active','revoked')), actor_ref TEXT, created_at TEXT NOT NULL, revoked_at TEXT)");
      db.exec("CREATE INDEX idx_project_bindings_principal ON project_bindings(service_principal_id, state)");
      db.exec("CREATE UNIQUE INDEX idx_project_bindings_one_active ON project_bindings(aviarchy_project_ref) WHERE state = 'active'");
      db.exec("CREATE TRIGGER project_bindings_no_unrevoke BEFORE UPDATE OF state ON project_bindings WHEN OLD.state = 'revoked' AND NEW.state <> 'revoked' BEGIN SELECT RAISE(ABORT, 'project binding revocation is terminal'); END");
      db.exec("CREATE TRIGGER project_bindings_identity_immutable BEFORE UPDATE OF aviarchy_project_ref,service_principal_id,actor_ref,created_at ON project_bindings BEGIN SELECT RAISE(ABORT, 'project binding identity is immutable'); END");
    },
  },
  {
    version: 33,
    up: (db) => {
      db.exec("CREATE TABLE reconciliation_receipts (id TEXT PRIMARY KEY, receipt_identity TEXT NOT NULL UNIQUE, execution_id TEXT NOT NULL, investigation_id TEXT NOT NULL, receipt_seq INTEGER NOT NULL CHECK (receipt_seq > 0), binding_id TEXT NOT NULL REFERENCES project_bindings(id) ON DELETE RESTRICT, service_principal_id TEXT NOT NULL REFERENCES service_principals(id) ON DELETE RESTRICT, payload_digest TEXT NOT NULL, payload_json TEXT NOT NULL, supersedes_receipt_id TEXT REFERENCES reconciliation_receipts(id) ON DELETE RESTRICT, received_at TEXT NOT NULL, UNIQUE(execution_id, investigation_id, receipt_seq))");
      db.exec("CREATE INDEX idx_reconciliation_binding ON reconciliation_receipts(binding_id, received_at)");
      db.exec("CREATE INDEX idx_reconciliation_pair ON reconciliation_receipts(execution_id, investigation_id, receipt_seq)");
      db.exec("CREATE TRIGGER reconciliation_receipts_no_update BEFORE UPDATE ON reconciliation_receipts BEGIN SELECT RAISE(ABORT, 'reconciliation receipts are append-only'); END");
      db.exec("CREATE TRIGGER reconciliation_receipts_no_delete BEFORE DELETE ON reconciliation_receipts BEGIN SELECT RAISE(ABORT, 'reconciliation receipts are append-only'); END");
    },
  },
  {
    version: 34,
    up: (db) => {
      // Synthetic historical layouts (D1) may predate the runs table;
      // guard the ALTER the same way as the other historical-shape guards.
      const hasRuns = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'runs'").get();
      if (hasRuns) {
        const runsCols = db.prepare("PRAGMA table_info(runs)").all() as Array<{ name: string }>;
        if (runsCols.length > 0 && !runsCols.some((c) => c.name === "binding_id")) {
          db.exec("ALTER TABLE runs ADD COLUMN binding_id TEXT REFERENCES project_bindings(id) ON DELETE RESTRICT");
        }
        db.exec("CREATE INDEX IF NOT EXISTS idx_runs_binding ON runs(binding_id) WHERE binding_id IS NOT NULL");
      }
    },
  },
  {
    version: 35,
    up: (db) => {
      const hasVersions = db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'document_versions'",
      ).get();
      if (hasVersions) {
        const versionCols = db.prepare("PRAGMA table_info(document_versions)").all() as Array<{ name: string }>;
        const versionColNames = new Set(versionCols.map((c) => c.name));
        if (!versionColNames.has("origin_run_id")) {
          db.exec("ALTER TABLE document_versions ADD COLUMN origin_run_id TEXT REFERENCES runs(id) ON DELETE RESTRICT");
        }
        if (!versionColNames.has("binding_id")) {
          db.exec("ALTER TABLE document_versions ADD COLUMN binding_id TEXT REFERENCES project_bindings(id) ON DELETE RESTRICT");
        }
        db.exec("CREATE INDEX IF NOT EXISTS idx_document_versions_run ON document_versions(origin_run_id) WHERE origin_run_id IS NOT NULL");
        db.exec("CREATE INDEX IF NOT EXISTS idx_document_versions_binding ON document_versions(binding_id) WHERE binding_id IS NOT NULL");
      }
    },
  },
  {
    version: 36,
    up: (db) => {
      // Hot-path composite indexes (audit Edit 2.3.4, verification item):
      // the reservation transaction, lease recovery and ancestry queries
      // filtered single-column indexes at runtime. The composites cover:
      // - spend-cap scans over UNRESOLVED holds per owner
      // - cap-window cost sums per owner+currency
      // - in-flight attempt sums per root run and state
      // - lease recovery + claim filtering by state/parent/lease
      // - branch ancestry + compaction lookups (parent pointer)
      // Synthetic historical layouts (D1) may predate any of these tables;
      // guard each the same way as migrations 34/35 so convergence never
      // throws on a layout that never had them.
      const hasTable = (name: string): boolean =>
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) != null;
      const hasColumn = (table: string, column: string): boolean =>
        hasTable(table) &&
        (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
      if (hasColumn("usage_ledger", "state") && hasColumn("usage_ledger", "cost_currency")) {
        db.exec("CREATE INDEX IF NOT EXISTS idx_usage_user_state ON usage_ledger(user_id, state)");
        db.exec("CREATE INDEX IF NOT EXISTS idx_usage_user_currency_time ON usage_ledger(user_id, cost_currency, recorded_at)");
      }
      if (hasColumn("attempts", "root_run_id")) {
        db.exec("CREATE INDEX IF NOT EXISTS idx_attempts_root_state ON attempts(root_run_id, state)");
      }
      if (hasColumn("runs", "parent_run_id") && hasColumn("runs", "lease_expires_at")) {
        db.exec("CREATE INDEX IF NOT EXISTS idx_runs_state_parent_lease ON runs(state, parent_run_id, lease_expires_at)");
      }
      if (hasColumn("messages", "parent_message_id")) {
        db.exec("CREATE INDEX IF NOT EXISTS idx_messages_branch_parent ON messages(branch_id, parent_message_id)");
      }
    },
  },
  {
    // P0-5: every binding owns ONE deterministic Noesis project so all
    // chats/runs/snapshots created under it share a scope — kills the
    // catalog/sources ↔ resolveFrozenSources catch-22.
    version: 37,
    up: (db) => {
      const hasBindings = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_bindings'").get();
      if (!hasBindings) return;
      const cols = db.prepare("PRAGMA table_info(project_bindings)").all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === "project_id")) {
        db.exec("ALTER TABLE project_bindings ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL");
      }
      db.exec("CREATE INDEX IF NOT EXISTS idx_project_bindings_project ON project_bindings(project_id)");
    },
  },
  {
    // Behavioral profiles (§behavioral): owner-level default profile lives in
    // settings (forward-only column add; existing rows keep their defaults —
    // "default" profile = core doctrine only, so legacy behavior is the
    // documented default). Per-turn selection rides the turn request; the
    // accepted snapshot is stored on runs.frozen_input_json by the acceptance
    // path, so no separate snapshot table is needed.
    version: 38,
    up: (db) => {
      const cols = db.prepare("PRAGMA table_info(settings)").all() as Array<{ name: string }>;
      if (cols.length > 0 && !cols.some((c) => c.name === "behavioral_profile")) {
        db.exec("ALTER TABLE settings ADD COLUMN behavioral_profile TEXT NOT NULL DEFAULT 'default'");
      }
    },
  },
  {
    // Perf-5: composite indexes for the four hottest unindexed production
    // queries — lastRunId on every chat open, queued-run scan every 500 ms,
    // branch meta on every chat open, and Aviarchy catalog/source scoping.
    // Guarded with sqlite_master checks for D1 historical-layout
    // compatibility (same convention as migration 37).
    version: 39,
    up: (db) => {
      // Column-level guards (D1 historical layouts have `runs`/`messages`
      // without later columns — the audit's migration convention requires
      // convergence over ANY recorded layout, so a missing column must skip
      // only the index that needs it, not fail the whole ladder).
      const has = (table: string) =>
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
      const colsOf = (table: string) =>
        db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (has("runs")) {
        const runCols = new Set(colsOf("runs").map((c) => c.name));
        if (runCols.has("parent_run_id")) {
          db.exec("CREATE INDEX IF NOT EXISTS idx_runs_chat_branch_created ON runs(chat_id, branch_id, parent_run_id, created_at DESC)");
        }
        if (runCols.has("state")) {
          db.exec("CREATE INDEX IF NOT EXISTS idx_runs_state_created ON runs(state, created_at)");
        }
        // PERF-1 (audit): the binding-scoped Aviarchy list/join queries
        // filter runs by (binding_id, chat_id) and order by created_at.
        if (runCols.has("chat_id")) {
          db.exec("CREATE INDEX IF NOT EXISTS idx_runs_binding_chat_created ON runs(binding_id, chat_id, created_at DESC)");
        }
      }
      // PERF-1 (audit): document lookups by producing run (artifacts route).
      if (has("document_versions")) {
        const dvCols = new Set(colsOf("document_versions").map((c) => c.name));
        if (dvCols.has("origin_run_id")) {
          db.exec("CREATE INDEX IF NOT EXISTS idx_document_versions_origin_run ON document_versions(origin_run_id)");
        }
      }
      if (has("messages")) {
        const msgCols = new Set(colsOf("messages").map((c) => c.name));
        if (msgCols.has("branch_id") && msgCols.has("role")) {
          db.exec("CREATE INDEX IF NOT EXISTS idx_messages_branch_role_created ON messages(branch_id, role, created_at DESC)");
        }
      }
      if (has("sources")) {
        if (colsOf("sources").some((c) => c.name === "project_id")) {
          db.exec("CREATE INDEX IF NOT EXISTS idx_sources_project ON sources(project_id) WHERE project_id IS NOT NULL");
        }
      }
    },
  },
  {
    version: 40,
    up: (db) => {
      // Phase 6c (reviewer §4.3): optional decision topic. NULL topic keeps
      // the historical branch-wide supersession semantics; a set topic
      // scopes supersession to decisions of the same topic.
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'decisions'").get()) {
        const cols = db.prepare("PRAGMA table_info(decisions)").all() as Array<{ name: string }>;
        if (!cols.some((c) => c.name === "topic")) {
          db.exec("ALTER TABLE decisions ADD COLUMN topic TEXT");
          db.exec("CREATE INDEX IF NOT EXISTS idx_decisions_branch_topic ON decisions(branch_id, topic) WHERE topic IS NOT NULL");
        }
      }
    },
  },
  {
    version: 41,
    up: (db) => {
      // Audit P1: per-server MCP tool-call timeout. Kontrol-style long-poll
      // tools need minutes; the global 60 s default starves them. NULL = use
      // the default; values are clamped server-side to [1s, 15min].
      const cols = db.prepare("PRAGMA table_info(mcpservers)").all() as Array<{ name: string }>;
      if (cols.some((c) => c.name === "tool_timeout_ms")) return;
      db.exec("ALTER TABLE mcpservers ADD COLUMN tool_timeout_ms INTEGER");
    },
  },
];

/** Latest applied migration version; restore compatibility checks use this. */
export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;

export function blobPathFor(dataDir: string, hash: string): string {
  return join(dataDir, "blobs", hash.slice(0, 2), hash);
}
