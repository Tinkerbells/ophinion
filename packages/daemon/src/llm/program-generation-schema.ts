import type { SchemaModule } from '../database/index.js';

export const programGenerationsModule: SchemaModule = {
  name: 'program-generations',
  migrations: [
    {
      up: (sql) =>
        sql.exec(`
        CREATE TABLE program_generations (
          id TEXT PRIMARY KEY,
          caller_id TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          payload_hash TEXT NOT NULL,
          source_kind TEXT NOT NULL CHECK (source_kind IN ('goal', 'material', 'chat')),
          chat_session_id TEXT,
          source_title TEXT,
          instruction TEXT,
          status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'ready', 'failed', 'cancelled', 'applied', 'rejected')),
          task_id TEXT,
          attempts INTEGER NOT NULL CHECK (attempts >= 0),
          max_attempts INTEGER NOT NULL,
          document_json TEXT,
          digest TEXT,
          diagnostics_json TEXT,
          error_code TEXT,
          error_message TEXT,
          error_retryable INTEGER CHECK (error_retryable IS NULL OR error_retryable IN (0, 1)),
          applied_diff_json TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          finished_at INTEGER,
          applied_at INTEGER,
          rejected_at INTEGER,
          applied_sync_id INTEGER,
          UNIQUE (caller_id, idempotency_key)
        ) STRICT;

        CREATE INDEX program_generations_caller_created
          ON program_generations (caller_id, created_at DESC);
      `),
    },
    {
      // Durable tutor-program links, review-token bindings and revision source snapshots.
      // Old readers ignore these additive tables/columns and keep reading legacy generations.
      up: (sql) =>
        sql.exec(`
        ALTER TABLE program_generations ADD COLUMN route_json TEXT;
        ALTER TABLE program_generations ADD COLUMN offer_session_id TEXT;
        ALTER TABLE program_generations ADD COLUMN offer_message_id TEXT;
        ALTER TABLE program_generations ADD COLUMN parent_generation_id TEXT;

        CREATE INDEX program_generations_offer
          ON program_generations (offer_session_id, offer_message_id);

        CREATE TABLE tutor_programs (
          session_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          caller_id TEXT NOT NULL,
          generation_id TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'ready', 'failed', 'cancelled', 'applied', 'rejected')),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (session_id, message_id),
          FOREIGN KEY (generation_id) REFERENCES program_generations(id) ON DELETE CASCADE
        ) STRICT;

        CREATE INDEX tutor_programs_session_latest
          ON tutor_programs (session_id, created_at DESC);

        CREATE TABLE tutor_program_reviews (
          token TEXT PRIMARY KEY,
          caller_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          generation_id TEXT NOT NULL REFERENCES program_generations(id) ON DELETE CASCADE,
          document_digest TEXT NOT NULL,
          graph_fingerprint TEXT NOT NULL,
          created_at INTEGER NOT NULL
        ) STRICT;

        CREATE INDEX tutor_program_reviews_generation
          ON tutor_program_reviews (session_id, message_id, generation_id, created_at DESC);

        CREATE TABLE tutor_program_operations (
          session_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          operation_id TEXT NOT NULL,
          parent_generation_id TEXT NOT NULL,
          child_generation_id TEXT NOT NULL REFERENCES program_generations(id) ON DELETE CASCADE,
          instruction_hash TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (session_id, message_id, operation_id)
        ) STRICT;
      `),
    },
  ],
};
