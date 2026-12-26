import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { openDaemonDatabase } from '../database/index.js';
import { ChatSessionStore, chatSessionsModule } from './chat-store.js';

test('upgrades a populated version one database, preserves activity order and reopens without replaying migrations', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ophinion-chat-'));
  const path = join(directory, 'daemon.db');
  const v1 = { ...chatSessionsModule, migrations: chatSessionsModule.migrations.slice(0, 1) };
  const start = Date.UTC(2099, 0, 1);
  const initial = await openDaemonDatabase({ path, modules: [v1] });
  try {
    initial.write((sql) => {
      sql.run(
        `INSERT INTO chat_sessions (id,title,model_id,created_at,updated_at,last_activity_at,next_seq)
               VALUES ('prior','Prior','provider/model',?,?,?,3)`,
        start,
        start,
        start,
      );
      sql.run(
        `INSERT INTO chat_turns (session_id,turn_id,status,learner_message_id,assistant_message_id,model_id,committed_at)
               VALUES ('prior','t','completed','q','a','provider/model',?)`,
        start,
      );
      sql.run(
        `INSERT INTO chat_messages (session_id,seq,id,turn_id,role,text,created_at,truncated)
               VALUES ('prior',1,'q','t','learner','Question',?,0),('prior',2,'a','t','assistant','Answer',?,0)`,
        start,
        start,
      );
    });
    initial.close();
    const upgraded = await openDaemonDatabase({ path, modules: [chatSessionsModule] });
    let branchId: string;
    try {
      const store = new ChatSessionStore(upgraded);
      const branch = store.fork({ sessionId: 'prior', messageId: 'a' });
      branchId = branch.id;
      const stopped = {
        chat: {
          sessionId: branchId,
          turnId: 'stopped',
          learnerMessageId: 'q2',
          assistantMessageId: 'a2',
          modelId: 'provider/model',
          create: false,
        },
        learnerText: 'Follow up',
        assistantText: 'Partial',
        stopped: true,
      };
      expect(store.commit(stopped).inserted).toBe(true);
      expect(store.commit(stopped).inserted).toBe(false);
      expect(Date.parse(branch.lastActivityAt)).toBeGreaterThan(start);
      expect(store.delete('prior')).toBe(true);
    } finally {
      upgraded.close();
    }
    const reopened = await openDaemonDatabase({ path, modules: [chatSessionsModule] });
    try {
      const store = new ChatSessionStore(reopened);
      expect(store.get('prior')).toBeUndefined();
      expect(store.transcript(branchId).messages.map((message) => message.text)).toEqual([
        'Question',
        'Answer',
        'Follow up',
        'Partial',
      ]);
      expect(store.history(branchId)).toEqual([
        { role: 'user', content: 'Question' },
        { role: 'assistant', content: 'Answer' },
        { role: 'user', content: 'Follow up' },
      ]);
      expect(
        store.committedTurn({
          sessionId: branchId,
          turnId: 'stopped',
          learnerMessageId: 'q2',
          assistantMessageId: 'a2',
          modelId: 'provider/model',
          create: false,
        })?.[1],
      ).toMatchObject({ text: 'Partial', status: 'stopped' });
      expect(
        reopened.read((sql) =>
          sql.get(
            "SELECT version, min_reader_version FROM schema_versions WHERE module='chat-sessions'",
          ),
        ),
      ).toEqual({ version: chatSessionsModule.migrations.length, min_reader_version: 1 });
    } finally {
      reopened.close();
    }
  } finally {
    initial.close();
    await rm(directory, { recursive: true, force: true });
  }
});
