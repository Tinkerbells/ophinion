import type { SchemaModule } from '../database/index.js';

export const chatSessionsModule: SchemaModule = {
  name: 'chat-sessions',
  migrations: [
    {
      up: (sql) =>
        sql.exec(`
        CREATE TABLE chat_sessions (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          goal TEXT,
          model_id TEXT NOT NULL,
          reasoning_level TEXT,
          context_used_tokens INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          last_activity_at INTEGER NOT NULL UNIQUE,
          next_seq INTEGER NOT NULL
        ) STRICT;

        CREATE TABLE chat_turns (
          session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
          turn_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('completed', 'stopped')),
          learner_message_id TEXT NOT NULL,
          assistant_message_id TEXT NOT NULL,
          model_id TEXT NOT NULL,
          reasoning_level TEXT,
          context_used_tokens INTEGER,
          committed_at INTEGER NOT NULL,
          PRIMARY KEY (session_id, turn_id)
        ) STRICT;

        CREATE TABLE chat_messages (
          session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
          seq INTEGER NOT NULL,
          id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('learner', 'assistant')),
          text TEXT NOT NULL CHECK (instr(text, char(0)) = 0),
          status TEXT CHECK (role = 'assistant' AND status = 'stopped' OR status IS NULL),
          created_at INTEGER NOT NULL,
          truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)),
          PRIMARY KEY (session_id, seq),
          UNIQUE (session_id, id),
          UNIQUE (session_id, turn_id, role)
        ) STRICT;
      `),
    },
    {
      // A deleted head must not free a cursor for reuse on clock rollback or restart.
      up: (sql) =>
        sql.exec(`
        CREATE TABLE chat_activity_clock (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          last_ms INTEGER NOT NULL
        ) STRICT;
        INSERT INTO chat_activity_clock SELECT 1, coalesce(max(last_activity_at), 0) FROM chat_sessions;
      `),
    },
    {
      // SQLite cannot drop NOT NULL in place. Rebuild the parent and its children together so
      // foreign keys stay valid: sessions may omit model selection, committed turns may not.
      up: (sql) =>
        sql.exec(`
        CREATE TABLE chat_sessions_v3 (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          goal TEXT,
          model_id TEXT,
          reasoning_level TEXT,
          context_used_tokens INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          last_activity_at INTEGER NOT NULL UNIQUE,
          next_seq INTEGER NOT NULL
        ) STRICT;
        INSERT INTO chat_sessions_v3 SELECT * FROM chat_sessions;

        CREATE TABLE chat_turns_v3 (
          session_id TEXT NOT NULL REFERENCES chat_sessions_v3(id) ON DELETE CASCADE,
          turn_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('completed', 'stopped')),
          learner_message_id TEXT NOT NULL,
          assistant_message_id TEXT NOT NULL,
          model_id TEXT NOT NULL,
          reasoning_level TEXT,
          context_used_tokens INTEGER,
          committed_at INTEGER NOT NULL,
          PRIMARY KEY (session_id, turn_id)
        ) STRICT;
        INSERT INTO chat_turns_v3 SELECT * FROM chat_turns;

        CREATE TABLE chat_messages_v3 (
          session_id TEXT NOT NULL REFERENCES chat_sessions_v3(id) ON DELETE CASCADE,
          seq INTEGER NOT NULL,
          id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('learner', 'assistant')),
          text TEXT NOT NULL CHECK (instr(text, char(0)) = 0),
          status TEXT CHECK (role = 'assistant' AND status = 'stopped' OR status IS NULL),
          created_at INTEGER NOT NULL,
          truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)),
          PRIMARY KEY (session_id, seq),
          UNIQUE (session_id, id),
          UNIQUE (session_id, turn_id, role)
        ) STRICT;
        INSERT INTO chat_messages_v3 SELECT * FROM chat_messages;

        DROP TABLE chat_turns;
        DROP TABLE chat_messages;
        DROP TABLE chat_sessions;
        ALTER TABLE chat_sessions_v3 RENAME TO chat_sessions;
        ALTER TABLE chat_turns_v3 RENAME TO chat_turns;
        ALTER TABLE chat_messages_v3 RENAME TO chat_messages;
      `),
    },
    {
      // Old readers cannot interpret absent session models or study entries in a transcript.
      breaking: true,
      up: (sql) =>
        sql.exec(`
        CREATE TABLE chat_study_steps (
          session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
          id TEXT NOT NULL,
          seq INTEGER NOT NULL CHECK (seq >= 1),
          turn_id TEXT NOT NULL,
          concept_id TEXT NOT NULL,
          concept_version TEXT NOT NULL,
          title TEXT NOT NULL,
          topic TEXT NOT NULL,
          prompt TEXT NOT NULL CHECK (instr(prompt, char(0)) = 0),
          mode TEXT NOT NULL CHECK (mode IN ('recall', 'diagnostic')),
          reason TEXT NOT NULL CHECK (reason IN ('new', 'review', 'relearn', 'diagnostic')),
          phase TEXT NOT NULL CHECK (
            phase IN (
              'explaining', 'awaiting_answer', 'discussing', 'awaiting_assessment',
              'completed', 'skipped'
            )
          ),
          revision INTEGER NOT NULL CHECK (revision >= 0),
          answer TEXT CHECK (answer IS NULL OR instr(answer, char(0)) = 0),
          revealed INTEGER NOT NULL CHECK (revealed IN (0, 1)),
          reference TEXT CHECK (reference IS NULL OR instr(reference, char(0)) = 0),
          outcome TEXT CHECK (outcome IS NULL OR outcome IN ('correct', 'partial', 'incorrect')),
          sync_id INTEGER CHECK (sync_id IS NULL OR sync_id >= 0),
          read_only INTEGER NOT NULL CHECK (read_only IN (0, 1)),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (session_id, id),
          UNIQUE (id),
          UNIQUE (session_id, seq),
          UNIQUE (session_id, turn_id),
          CHECK (phase <> 'completed' OR outcome IS NOT NULL),
          CHECK (phase = 'completed' OR outcome IS NULL),
          CHECK (phase = 'completed' OR sync_id IS NULL),
          CHECK (revealed = 1 OR reference IS NULL)
        ) STRICT;

        CREATE UNIQUE INDEX chat_study_steps_active
        ON chat_study_steps(session_id)
        WHERE read_only = 0 AND phase NOT IN ('completed', 'skipped');

        CREATE TABLE chat_study_revisions (
          session_id TEXT NOT NULL,
          step_id TEXT NOT NULL,
          revision INTEGER NOT NULL CHECK (revision >= 0),
          phase TEXT NOT NULL CHECK (
            phase IN (
              'explaining', 'awaiting_answer', 'discussing', 'awaiting_assessment',
              'completed', 'skipped'
            )
          ),
          answer TEXT CHECK (answer IS NULL OR instr(answer, char(0)) = 0),
          revealed INTEGER NOT NULL CHECK (revealed IN (0, 1)),
          reference TEXT CHECK (reference IS NULL OR instr(reference, char(0)) = 0),
          outcome TEXT CHECK (outcome IS NULL OR outcome IN ('correct', 'partial', 'incorrect')),
          sync_id INTEGER CHECK (sync_id IS NULL OR sync_id >= 0),
          created_at INTEGER NOT NULL,
          PRIMARY KEY (session_id, step_id, revision),
          FOREIGN KEY (session_id, step_id)
            REFERENCES chat_study_steps(session_id, id) ON DELETE CASCADE
        ) STRICT;

        CREATE TABLE chat_study_operations (
          session_id TEXT NOT NULL,
          operation_id TEXT NOT NULL,
          step_id TEXT NOT NULL,
          revision INTEGER NOT NULL CHECK (revision >= 0),
          binding TEXT CHECK (binding IS NULL OR instr(binding, char(0)) = 0),
          created_at INTEGER NOT NULL,
          PRIMARY KEY (session_id, operation_id),
          FOREIGN KEY (session_id, step_id)
            REFERENCES chat_study_steps(session_id, id) ON DELETE CASCADE
        ) STRICT;

        CREATE TABLE chat_study_skips (
          session_id TEXT NOT NULL,
          step_id TEXT NOT NULL,
          topic TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (session_id, step_id),
          FOREIGN KEY (session_id, step_id)
            REFERENCES chat_study_steps(session_id, id) ON DELETE CASCADE
        ) STRICT;

        CREATE INDEX chat_study_skips_session ON chat_study_skips(session_id, topic);
      `),
    },
    {
      // Tutor effects are trusted controls attached to committed assistant messages. Older readers
      // must not treat a transcript containing them as an ordinary chat they can safely mutate.
      breaking: true,
      up: (sql) =>
        sql.exec(`
        CREATE TABLE chat_tutor_effects (
          session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
          message_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          seq INTEGER NOT NULL CHECK (seq >= 1),
          kind TEXT NOT NULL CHECK (kind IN ('program', 'present', 'assessment')),
          step_id TEXT,
          effect TEXT NOT NULL CHECK (instr(effect, char(0)) = 0),
          created_at INTEGER NOT NULL,
          PRIMARY KEY (session_id, message_id),
          UNIQUE (session_id, seq),
          FOREIGN KEY (session_id, message_id)
            REFERENCES chat_messages(session_id, id) ON DELETE CASCADE,
          FOREIGN KEY (session_id, turn_id)
            REFERENCES chat_turns(session_id, turn_id) ON DELETE CASCADE,
          CHECK (
            (kind = 'program' AND step_id IS NULL) OR
            (kind IN ('present', 'assessment') AND step_id IS NOT NULL)
          )
        ) STRICT;

        CREATE INDEX chat_tutor_effects_step
        ON chat_tutor_effects(session_id, step_id, seq);
      `),
    },
    {
      // Tutor questions carry provenance, response claims prevent paid replay and response turns
      // must stay out of ordinary model context. Older readers would ignore both markers.
      breaking: true,
      up: (sql) =>
        sql.exec(`
        ALTER TABLE chat_turns ADD COLUMN response INTEGER NOT NULL DEFAULT 0
          CHECK (response IN (0, 1));
        ALTER TABLE chat_study_steps ADD COLUMN tutor_request TEXT
          CHECK (tutor_request IS NULL OR instr(tutor_request, char(0)) = 0);
        ALTER TABLE chat_study_revisions ADD COLUMN concept_version TEXT
          CHECK (
            concept_version IS NULL OR
            (length(concept_version) > 0 AND instr(concept_version, char(0)) = 0)
          );
        ALTER TABLE chat_study_revisions ADD COLUMN tutor_request TEXT
          CHECK (tutor_request IS NULL OR instr(tutor_request, char(0)) = 0);
        ALTER TABLE chat_study_operations ADD COLUMN review_consent_id TEXT
          CHECK (
            review_consent_id IS NULL OR
            (length(review_consent_id) > 0 AND instr(review_consent_id, char(0)) = 0)
          );
        UPDATE chat_study_revisions
          SET concept_version = (
            SELECT s.concept_version FROM chat_study_steps AS s
            WHERE s.session_id = chat_study_revisions.session_id
              AND s.id = chat_study_revisions.step_id
          );

        CREATE TABLE chat_tutor_response_claims (
          session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
          operation_id TEXT NOT NULL CHECK (length(operation_id) > 0),
          turn_id TEXT NOT NULL CHECK (length(turn_id) > 0),
          step_id TEXT NOT NULL,
          revision INTEGER NOT NULL CHECK (revision >= 0),
          model_id TEXT NOT NULL CHECK (length(model_id) > 0),
          created_at INTEGER NOT NULL,
          PRIMARY KEY (session_id, operation_id),
          UNIQUE (session_id, turn_id),
          FOREIGN KEY (session_id, step_id)
            REFERENCES chat_study_steps(session_id, id) ON DELETE CASCADE
        ) STRICT;

        CREATE INDEX chat_tutor_response_claims_step
        ON chat_tutor_response_claims(session_id, step_id);
      `),
    },
    {
      // Released teaching documents and submitted option IDs are versioned message content that
      // older readers would silently project as an ordinary prompt or drop from claim checks.
      breaking: true,
      up: (sql) =>
        sql.exec(`
        ALTER TABLE chat_study_steps ADD COLUMN selection TEXT
          CHECK (selection IS NULL OR instr(selection, char(0)) = 0);
        ALTER TABLE chat_study_revisions ADD COLUMN selection TEXT
          CHECK (selection IS NULL OR instr(selection, char(0)) = 0);
      `),
    },
    {
      // Exercise activity carries the pinned question set, responses and released feedback.
      // Older readers would drop it and treat the card as a plain study prompt.
      breaking: true,
      up: (sql) =>
        sql.exec(`
        ALTER TABLE chat_study_steps ADD COLUMN exercise TEXT
          CHECK (exercise IS NULL OR instr(exercise, char(0)) = 0);
        ALTER TABLE chat_study_revisions ADD COLUMN exercise TEXT
          CHECK (exercise IS NULL OR instr(exercise, char(0)) = 0);
      `),
    },
  ],
};
