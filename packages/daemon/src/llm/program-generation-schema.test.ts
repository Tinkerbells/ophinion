import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { openDaemonDatabase } from '../database/index.js';
import { chatSessionsModule } from './chat-schema.js';
import { programGenerationsModule } from './program-generation-schema.js';

test('fresh in-memory database creates the program generations table and index', async () => {
  const database = await openDaemonDatabase({
    path: ':memory:',
    modules: [chatSessionsModule, programGenerationsModule],
  });
  try {
    const table = database.read((sql) =>
      sql.get<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'program_generations'",
      ),
    );
    expect(table).toEqual({ name: 'program_generations' });
    const index = database.read((sql) =>
      sql.get<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'program_generations_caller_created'",
      ),
    );
    expect(index).toEqual({ name: 'program_generations_caller_created' });
    const columns = database
      .read((sql) => sql.all<{ name: string }>('PRAGMA table_info(program_generations)'))
      .map((column) => column.name);
    expect(columns).toEqual([
      'id',
      'caller_id',
      'idempotency_key',
      'payload_hash',
      'source_kind',
      'chat_session_id',
      'source_title',
      'instruction',
      'status',
      'task_id',
      'attempts',
      'max_attempts',
      'document_json',
      'digest',
      'diagnostics_json',
      'error_code',
      'error_message',
      'error_retryable',
      'applied_diff_json',
      'created_at',
      'updated_at',
      'finished_at',
      'applied_at',
      'rejected_at',
      'applied_sync_id',
      'route_json',
      'offer_session_id',
      'offer_message_id',
      'parent_generation_id',
    ]);
    const tables = database
      .read((sql) =>
        sql.all<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('tutor_programs', 'tutor_program_reviews', 'tutor_program_operations') ORDER BY name",
        ),
      )
      .map((row) => row.name);
    expect(tables).toEqual(['tutor_program_operations', 'tutor_program_reviews', 'tutor_programs']);
    const version = database.read((sql) =>
      sql.get<{ version: number; min_reader_version: number }>(
        "SELECT version, min_reader_version FROM schema_versions WHERE module = 'program-generations'",
      ),
    );
    expect(version).toEqual({ version: 2, min_reader_version: 1 });
  } finally {
    database.close();
  }
});

test('existing chat-only database migrates additively and preserves chat data', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ophinion-program-schema-'));
  const path = join(directory, 'daemon.db');
  const start = Date.UTC(2026, 11, 26, 12, 0, 0);
  try {
    const initial = await openDaemonDatabase({ path, modules: [chatSessionsModule] });
    try {
      initial.write((sql) => {
        sql.run(
          `INSERT INTO chat_sessions (id, title, model_id, created_at, updated_at, last_activity_at, next_seq)
           VALUES ('session-1', 'Prior session', 'cfg/model', ?, ?, ?, 2)`,
          start,
          start,
          start,
        );
      });
    } finally {
      initial.close();
    }

    const upgraded = await openDaemonDatabase({
      path,
      modules: [chatSessionsModule, programGenerationsModule],
    });
    try {
      const version = upgraded.read((sql) =>
        sql.get<{ version: number }>(
          "SELECT version FROM schema_versions WHERE module = 'program-generations'",
        ),
      );
      expect(version).toEqual({ version: 2 });
      const chat = upgraded.read((sql) =>
        sql.get<{ title: string }>("SELECT title FROM chat_sessions WHERE id = 'session-1'"),
      );
      expect(chat).toEqual({ title: 'Prior session' });
      upgraded.write((sql) => {
        sql.run(
          `INSERT INTO program_generations (
            id, caller_id, idempotency_key, payload_hash, source_kind, status, attempts,
            max_attempts, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          'gen-1',
          'local',
          'key-1',
          'a'.repeat(64),
          'goal',
          'queued',
          0,
          2,
          start,
          start,
        );
      });
      const stored = upgraded.read((sql) =>
        sql.get<{ id: string }>("SELECT id FROM program_generations WHERE id = 'gen-1'"),
      );
      expect(stored).toEqual({ id: 'gen-1' });
    } finally {
      upgraded.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
