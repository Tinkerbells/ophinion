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
  ],
};
