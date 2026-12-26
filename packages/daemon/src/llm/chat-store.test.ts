import {
  CHAT_MESSAGE_MAX_BYTES,
  CHAT_PAGE_MAX_BYTES,
  CHAT_SESSIONS_PAGE_LIMIT_DEFAULT,
  CHAT_SESSIONS_PAGE_LIMIT_MAX,
  CHAT_TITLE_MAX_LENGTH,
  CHAT_TRANSCRIPT_PAGE_LIMIT_DEFAULT,
  CHAT_TRANSCRIPT_PAGE_LIMIT_MAX,
  ChatSessionsSnapshotSchema,
  ChatTranscriptEventSchema,
  ChatTranscriptSnapshotSchema,
  LLM_MESSAGES_MAX_COUNT,
  LLM_MESSAGE_MAX_LENGTH,
  LLM_SETTINGS_STRING_MAX_LENGTH,
} from '@ophinion/protocol/llm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { openDaemonDatabase, type DaemonDatabase } from '../database/index.js';
import { ChatSessionStore, chatSessionsModule } from './chat-store.js';

let db: DaemonDatabase;
let store: ChatSessionStore;
const modelId = 'local%2Fprovider/org/model';

function turn(sessionId: string, index = 1) {
  return {
    chat: {
      sessionId,
      turnId: `turn-${index}`,
      learnerMessageId: `q-${index}`,
      assistantMessageId: `a-${index}`,
      modelId,
      create: index === 1,
    },
    learnerText: `Question ${index}`,
    assistantText: `Answer ${index}`,
    stopped: false,
  };
}

beforeEach(async () => {
  db = await openDaemonDatabase({ path: ':memory:', modules: [chatSessionsModule] });
  store = new ChatSessionStore(db);
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

test('creates only on commit, normalizes titles and updates selection, goal and reported context independently', () => {
  const first = turn('one');
  store.assertTurnAvailable(first.chat);
  expect(store.list()).toEqual({ sessions: [], hasOlder: false });
  expect(store.history('one')).toEqual([]);
  const { session } = store.commit({
    ...first,
    chat: { ...first.chat, goal: 'Learn' },
    learnerText: '  A\n\t  new    question   ',
    reasoningLevel: 'high',
    contextUsedTokens: 25,
  });
  expect(session).toMatchObject({
    title: 'A new question',
    modelId,
    goal: 'Learn',
    reasoningLevel: 'high',
    contextUsedTokens: 25,
    busy: false,
  });
  const updated = store.update({ sessionId: 'one', modelId: 'other/model' });
  expect(updated).toMatchObject({
    goal: 'Learn',
    modelId: 'other/model',
    contextUsedTokens: 25,
    createdAt: session.createdAt,
  });
  expect(updated.reasoningLevel).toBeUndefined();
  expect(
    store.update({ sessionId: 'one', modelId, reasoningLevel: 'low', goal: null }).goal,
  ).toBeUndefined();
  expect(store.commit({ ...turn('one', 2), stopped: true }).session.contextUsedTokens).toBe(25);
  store.commit({ ...turn('one', 3), contextUsedTokens: 0 });
  expect(store.get('one')).toMatchObject({ title: session.title, contextUsedTokens: 0 });
  expect(store.commit({ ...turn('blank'), learnerText: '   \t ' }).session.title).toBe(
    'New session',
  );
  const long = 'a'.repeat(CHAT_TITLE_MAX_LENGTH - 1);
  expect(store.commit({ ...turn('long'), learnerText: long + '\u{1f4a1}' }).session.title).toBe(
    long,
  );
  expect(store.fork({ sessionId: 'long', messageId: 'a-1' }).title).toBe(
    ('Branch of ' + long).slice(0, CHAT_TITLE_MAX_LENGTH),
  );
});

test('rejects invalid metadata and missing sessions without changing saved rows', () => {
  const invalid = { code: 'invalid_request' };
  const missing = { code: 'not_found' };
  const input = turn('one');
  expect(() => store.commit({ ...input, stopped: true, assistantText: '' })).toThrowError(
    expect.objectContaining(invalid),
  );
  expect(() => store.commit({ ...input, contextUsedTokens: -1 })).toThrowError(
    expect.objectContaining(invalid),
  );
  expect(() =>
    store.commit({ ...input, chat: { ...input.chat, modelId: 'no route' } }),
  ).toThrowError(expect.objectContaining(invalid));
  expect(() => store.commit(turn('one', 2))).toThrowError(expect.objectContaining(missing));
  expect(() => store.update({ sessionId: 'one', modelId })).toThrowError(
    expect.objectContaining(missing),
  );
  expect(() => store.transcript('one')).toThrowError(expect.objectContaining(missing));
  expect(store.list().sessions).toEqual([]);
  const { session } = store.commit(input);
  for (const update of [
    { modelId: 'bad%2froute/model' },
    { modelId, goal: '\0bad' },
    { modelId, goal: 'x'.repeat(LLM_SETTINGS_STRING_MAX_LENGTH + 1) },
  ]) {
    expect(() => store.update({ sessionId: 'one', ...update })).toThrowError(
      expect.objectContaining(invalid),
    );
  }
  expect(store.get('one')).toEqual(session);
  expect(() => store.list({ direction: 'before' })).toThrowError(expect.objectContaining(invalid));
  expect(() => store.transcript('one', { direction: 'before', cursor: -1 })).toThrowError(
    expect.objectContaining(invalid),
  );
});

test('preflight rejects creation, turn and cross-role message collisions and commit rechecks atomically', () => {
  const first = turn('one');
  const second = turn('one', 2);
  const collision = expect.objectContaining({ code: 'conflict' });
  expect(() => store.assertTurnAvailable(second.chat)).toThrowError(
    expect.objectContaining({ code: 'not_found' }),
  );
  expect(store.committedTurn(first.chat)).toBeUndefined();
  const { messages } = store.commit(first);
  expect(() => store.assertTurnAvailable(first.chat)).toThrowError(collision);
  for (const patch of [
    { create: true },
    { turnId: first.chat.turnId },
    { learnerMessageId: first.chat.assistantMessageId },
    { assistantMessageId: first.chat.learnerMessageId },
  ]) {
    const chat = { ...second.chat, ...patch };
    expect(() => store.assertTurnAvailable(chat)).toThrowError(collision);
    expect(() => store.commit({ ...second, chat })).toThrowError(collision);
  }
  const duplicate = { ...second.chat, assistantMessageId: second.chat.learnerMessageId };
  const invalid = expect.objectContaining({ code: 'invalid_request' });
  expect(() => store.assertTurnAvailable(duplicate)).toThrowError(invalid);
  expect(() => store.commit({ ...second, chat: duplicate })).toThrowError(invalid);
  expect(() => store.committedTurn({ ...first.chat, assistantMessageId: 'another' })).toThrowError(
    collision,
  );
  expect(() => store.commit({ ...first, learnerText: 'Different' })).toThrowError(collision);
  expect(store.transcript('one').messages).toEqual(messages);
  store.assertTurnAvailable(second.chat);
  expect(store.commit(second).messages.map(({ seq }) => seq)).toEqual([3, 4]);
  expect(() =>
    db.write((sql) =>
      sql.exec("INSERT INTO chat_turns SELECT * FROM chat_turns WHERE turn_id='turn-1'"),
    ),
  ).toThrow(/UNIQUE/);
});

test('recovers the exact terminal pair beyond the tail, never replacing a stopped answer with a late success', () => {
  const first = { ...turn('one'), stopped: true };
  const initial = store.commit(first);
  for (let i = 2; i <= 110; i++) store.commit(turn('one', i));
  const latest = store.transcript('one');
  expect(latest.messages).toHaveLength(CHAT_TRANSCRIPT_PAGE_LIMIT_DEFAULT);
  expect(latest.messages[0]?.seq).toBe(121);
  expect(store.committedTurn(first.chat)).toEqual(initial.messages);
  expect(store.commit({ ...first, stopped: false, assistantText: 'Too late' })).toEqual({
    session: latest.session,
    messages: initial.messages,
    inserted: false,
  });
  const full = store.transcript('one', { direction: 'tail', limit: 999 });
  expect(full.messages).toHaveLength(CHAT_TRANSCRIPT_PAGE_LIMIT_MAX);
  const prior = store.transcript('one', { direction: 'before', cursor: full.messages[0]?.seq });
  expect(prior.hasOlder).toBe(false);
  expect([...prior.messages, ...full.messages].map(({ seq }) => seq)).toEqual(
    Array.from({ length: 220 }, (_, i) => i + 1),
  );
  expect(store.history('one')).toHaveLength(LLM_MESSAGES_MAX_COUNT - 1);
  expect(store.history('one').at(-1)).toEqual({ role: 'assistant', content: 'Answer 110' });
});

test('rolls back first and subsequent turns and a fork when the second message fails', () => {
  const first = store.commit(turn('one'));
  db.write((sql) =>
    sql.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON chat_messages
    WHEN NEW.role = 'assistant' BEGIN SELECT RAISE(ABORT, 'sensitive detail'); END`),
  );
  const error = expect.objectContaining({
    code: 'internal',
    message: 'Chat storage is unavailable.',
  });
  expect(() => store.commit(turn('new'))).toThrowError(error);
  expect(() => store.commit(turn('one', 2))).toThrowError(error);
  expect(() => store.fork({ sessionId: 'one', messageId: 'a-1' })).toThrowError(error);
  expect(store.list().sessions).toEqual([first.session]);
  expect(store.transcript('one').messages).toEqual(first.messages);
  expect(store.committedTurn(turn('one', 2).chat)).toBeUndefined();
  db.write((sql) => sql.exec('DROP TRIGGER fail_second'));
  expect(store.commit(turn('one', 2)).messages.map(({ seq }) => seq)).toEqual([3, 4]);
});

test('fork copies exactly the anchor prefix, even at a learner, and cascades stay session-local', () => {
  const input = turn('one');
  const first = store.commit({ ...input, stopped: true });
  store.commit(turn('one', 2));
  store.update({ sessionId: 'one', modelId, goal: 'Review', reasoningLevel: 'high' });
  const original = store.transcript('one');
  const missing = expect.objectContaining({ code: 'not_found' });
  expect(() => store.fork({ sessionId: 'one', messageId: 'unknown' })).toThrowError(missing);
  expect(store.list().sessions).toEqual([original.session]);
  const branch = store.fork({ sessionId: 'one', messageId: 'a-1' });
  expect(branch).toMatchObject({
    title: 'Branch of Question 1',
    modelId,
    goal: 'Review',
    reasoningLevel: 'high',
  });
  expect(store.transcript(branch.id).messages).toEqual(first.messages);
  expect(store.history(branch.id)).toEqual([{ role: 'user', content: 'Question 1' }]);
  const learner = store.fork({ sessionId: 'one', messageId: 'q-1' });
  expect(store.transcript(learner.id).messages).toEqual(first.messages.slice(0, 1));
  expect(store.committedTurn({ ...input.chat, sessionId: learner.id })).toBeUndefined();
  expect(store.commit(turn(learner.id, 2)).messages[0]?.seq).toBe(2);
  expect(store.transcript('one')).toEqual(original);
  expect(store.delete('one')).toBe(true);
  expect(store.delete('one')).toBe(false);
  expect(store.get('one')).toBeUndefined();
  expect(
    db.read((sql) => sql.get("SELECT 1 FROM chat_turns WHERE session_id='one'")),
  ).toBeUndefined();
  expect(
    db.read((sql) => sql.get("SELECT 1 FROM chat_messages WHERE session_id='one'")),
  ).toBeUndefined();
  expect(store.transcript(branch.id).messages).toEqual(first.messages);
});

test('keyset order stays strictly increasing for same-ms creation, update, commit and deleted heads', () => {
  vi.spyOn(Date, 'now').mockReturnValue(1000);
  for (let i = 1; i <= 105; i++) store.commit(turn(String(i)));
  expect(store.list().sessions).toHaveLength(CHAT_SESSIONS_PAGE_LIMIT_DEFAULT);
  const top = store.list({ direction: 'tail', limit: 999 });
  expect(top.sessions).toHaveLength(CHAT_SESSIONS_PAGE_LIMIT_MAX);
  const older = store.list({
    direction: 'before',
    cursor: Date.parse(top.sessions.at(-1)!.lastActivityAt),
  });
  expect(older.hasOlder).toBe(false);
  expect([...top.sessions, ...older.sessions].map((s) => s.id)).toEqual(
    Array.from({ length: 105 }, (_, i) => String(105 - i)),
  );
  const updated = store.update({ sessionId: '1', modelId });
  expect(store.list().sessions[0]).toEqual(updated);
  const latest = store.commit(turn('2', 2)).session;
  expect(store.list().sessions[0]).toEqual(latest);
  store.delete('2');
  expect(Date.parse(store.commit(turn('new')).session.lastActivityAt)).toBeGreaterThan(
    Date.parse(latest.lastActivityAt),
  );
});

test('malformed summaries do not hide healthy sessions and missing or malformed messages fail closed', () => {
  for (const name of ['old', 'bad', 'new']) store.commit(turn(name));
  db.write((sql) =>
    sql.exec("UPDATE chat_sessions SET model_id='sensitive invalid value' WHERE id='bad'"),
  );
  const error = expect.objectContaining({
    code: 'internal',
    message: 'Saved chat data is unreadable.',
  });
  expect(() => store.get('bad')).toThrowError(error);
  expect(() => store.transcript('bad')).toThrowError(error);
  const page = store.list({ direction: 'tail', limit: 1 });
  expect(page).toMatchObject({ truncated: true, hasOlder: true, sessions: [{ id: 'new' }] });
  expect(
    store
      .list({ direction: 'before', cursor: Date.parse(page.sessions[0]!.lastActivityAt) })
      .sessions.map((s) => s.id),
  ).toEqual(['old']);
  db.write((sql) =>
    sql.exec("UPDATE chat_messages SET created_at=-1 WHERE session_id='new' AND seq=1"),
  );
  expect(() => store.transcript('new')).toThrowError(error);
  expect(() => store.history('new')).toThrowError(error);
  db.write((sql) => sql.exec("DELETE FROM chat_messages WHERE session_id='new'"));
  expect(() => store.transcript('new')).toThrowError(error);
  expect(store.transcript('old').messages.map((m) => m.text)).toEqual(['Question 1', 'Answer 1']);
});

test('normalizes SQLite NUL and unpaired surrogates, preserves exact UTF-8 limits and clips history on code point boundaries', () => {
  const input = turn('one');
  const exact = '\u{1f4a1}'.repeat(CHAT_MESSAGE_MAX_BYTES / 4);
  const { messages } = store.commit({ ...input, learnerText: 'a\0b\ud800c', assistantText: exact });
  expect(messages[0]?.text).toBe('a\ufffdb\ufffdc');
  expect(messages[1]?.text).toBe(exact);
  expect(store.transcript('one').messages).toEqual(messages);
  const text = 'x'.repeat(LLM_MESSAGE_MAX_LENGTH - 1) + exact;
  const result = store.commit({ ...turn('one', 2), assistantText: text });
  const stored = result.messages[1]!;
  expect(stored.truncated).toBe(true);
  expect(stored.text.endsWith('[truncated]')).toBe(true);
  expect(stored.text).not.toContain('\ufffd');
  expect(Buffer.byteLength(stored.text)).toBeLessThanOrEqual(CHAT_MESSAGE_MAX_BYTES);
  expect(store.history('one').at(-1)?.content).toBe('x'.repeat(LLM_MESSAGE_MAX_LENGTH - 1));
});

test('escaped two-message live appends and transcript pages leave transport headroom without stranding older rows', () => {
  const text = '\u0001'.repeat(CHAT_MESSAGE_MAX_BYTES);
  for (let i = 1; i <= 3; i++) {
    const input = turn('one', i);
    const { session, messages } = store.commit({
      ...input,
      chat: { ...input.chat, goal: text.slice(0, LLM_SETTINGS_STRING_MAX_LENGTH) },
      learnerText: text,
      assistantText: text,
    });
    const event = { kind: 'append', session, messages };
    expect(ChatTranscriptEventSchema.safeParse(event).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(event))).toBeLessThanOrEqual(
      CHAT_PAGE_MAX_BYTES - 4096,
    );
    expect(messages.every((m) => m.truncated && m.text.endsWith('[truncated]'))).toBe(true);
  }
  let page = store.transcript('one');
  expect(page.truncated).toBe(true);
  const seq: number[] = [];
  for (;;) {
    expect(ChatTranscriptSnapshotSchema.safeParse(page).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(CHAT_PAGE_MAX_BYTES - 4096);
    seq.unshift(...page.messages.map((m) => m.seq));
    if (!page.hasOlder) break;
    page = store.transcript('one', { direction: 'before', cursor: page.messages[0]!.seq });
  }
  expect(seq).toEqual([1, 2, 3, 4, 5, 6]);
});

test('session pages count JSON escaping of goals and resume at the first omitted summary', () => {
  const goal = '\u0001'.repeat(LLM_SETTINGS_STRING_MAX_LENGTH);
  for (let i = 1; i <= 50; i++) {
    const input = turn(String(i));
    store.commit({ ...input, chat: { ...input.chat, goal } });
  }
  const first = store.list();
  expect(first).toMatchObject({ truncated: true, hasOlder: true });
  expect(ChatSessionsSnapshotSchema.safeParse(first).success).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(CHAT_PAGE_MAX_BYTES - 4096);
  const older = store.list({
    direction: 'before',
    cursor: Date.parse(first.sessions.at(-1)!.lastActivityAt),
  });
  expect(older.hasOlder).toBe(false);
  expect([...first.sessions, ...older.sessions].map((s) => s.id)).toEqual(
    Array.from({ length: 50 }, (_, i) => String(50 - i)),
  );
});
