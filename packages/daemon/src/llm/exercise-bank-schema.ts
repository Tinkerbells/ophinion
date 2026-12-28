import type { SchemaModule } from '../database/index.js';

/** Durable question bank: immutable revisions, exposure, source withdrawal and operation receipts. */
export const exerciseBankModule: SchemaModule = {
  name: 'exercise-bank',
  migrations: [
    {
      up: (sql) =>
        sql.exec(`
        CREATE TABLE exercise_questions (
          id TEXT PRIMARY KEY,
          created_at INTEGER NOT NULL,
          source_withdrawn INTEGER NOT NULL DEFAULT 0 CHECK (source_withdrawn IN (0, 1)),
          withdrawn_at INTEGER
        ) STRICT;

        CREATE TABLE exercise_revisions (
          question_id TEXT NOT NULL REFERENCES exercise_questions(id) ON DELETE CASCADE,
          revision INTEGER NOT NULL CHECK (revision >= 1),
          concept_id TEXT NOT NULL CHECK (instr(concept_id, char(0)) = 0),
          concept_version TEXT NOT NULL CHECK (instr(concept_version, char(0)) = 0),
          mode TEXT NOT NULL CHECK (mode IN ('recall', 'diagnostic', 'explain', 'code_reading')),
          format TEXT NOT NULL CHECK (format IN ('answer', 'choice', 'multiChoice', 'ordering')),
          prompt TEXT NOT NULL CHECK (instr(prompt, char(0)) = 0),
          options_json TEXT,
          key_json TEXT,
          reference TEXT NOT NULL CHECK (instr(reference, char(0)) = 0),
          reasoning_json TEXT,
          hint TEXT,
          worked TEXT,
          scaffold TEXT,
          source TEXT,
          origin TEXT NOT NULL CHECK (origin IN ('manual', 'sourced', 'generated')),
          status TEXT NOT NULL CHECK (
            status IN ('approved', 'candidate', 'private', 'disputed', 'retired')
          ),
          exposed INTEGER NOT NULL DEFAULT 0 CHECK (exposed IN (0, 1)),
          inspected INTEGER NOT NULL DEFAULT 0 CHECK (inspected IN (0, 1)),
          inspected_at INTEGER,
          disputed_at INTEGER,
          solution_exposed INTEGER NOT NULL DEFAULT 0 CHECK (solution_exposed IN (0, 1)),
          fingerprint TEXT NOT NULL,
          private_session_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (question_id, revision),
          CHECK (status <> 'private' OR private_session_id IS NOT NULL)
        ) STRICT;

        CREATE INDEX exercise_revisions_fingerprint
          ON exercise_revisions (fingerprint);
        CREATE INDEX exercise_revisions_concept_mode
          ON exercise_revisions (concept_id, mode);
        CREATE INDEX exercise_revisions_status
          ON exercise_revisions (status);
        CREATE INDEX exercise_revisions_private_session
          ON exercise_revisions (private_session_id);

        CREATE TABLE exercise_bank_operations (
          session_id TEXT NOT NULL,
          operation_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('save', 'generate')),
          payload_hash TEXT NOT NULL,
          result_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (session_id, operation_id)
        ) STRICT;
      `),
    },
  ],
};
