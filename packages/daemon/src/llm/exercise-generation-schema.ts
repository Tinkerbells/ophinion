import type { SchemaModule } from '../database/index.js';

export const exerciseGenerationModule: SchemaModule = {
  name: 'exercise-generation',
  migrations: [
    {
      up: (sql) =>
        sql.exec(`
        CREATE TABLE exercise_generations (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL CHECK (length(session_id) > 0 AND instr(session_id, char(0)) = 0),
          operation_id TEXT NOT NULL CHECK (length(operation_id) > 0 AND instr(operation_id, char(0)) = 0),
          payload_hash TEXT NOT NULL,
          concept_id TEXT NOT NULL,
          concept_version TEXT NOT NULL,
          mode TEXT NOT NULL CHECK (mode IN ('recall', 'diagnostic', 'explain', 'code_reading')),
          model_id TEXT NOT NULL,
          consent_id TEXT NOT NULL,
          count INTEGER NOT NULL CHECK (count BETWEEN 1 AND 4),
          one_off INTEGER NOT NULL CHECK (one_off IN (0, 1)),
          status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'ready', 'failed', 'cancelled')),
          task_id TEXT,
          pins_json TEXT,
          notice TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          finished_at INTEGER,
          CHECK (one_off = 0 OR count = 1),
          UNIQUE (session_id, operation_id)
        ) STRICT;

        CREATE INDEX exercise_generations_session_created
          ON exercise_generations (session_id, created_at DESC, id DESC);
      `),
    },
  ],
};
