import { randomUUID } from 'node:crypto';
import {
  CHAT_SESSIONS_PAGE_LIMIT_DEFAULT,
  CHAT_SESSIONS_PAGE_LIMIT_MAX,
  CHAT_TRANSCRIPT_PAGE_LIMIT_DEFAULT,
  CHAT_TRANSCRIPT_PAGE_LIMIT_MAX,
  ChatMessageSchema,
  ChatSessionDeleteSchema,
  ChatSessionForkSchema,
  ChatSessionSummarySchema,
  ChatSessionUpdateSchema,
  ChatTurnSchema,
  LLM_LABEL_MAX_LENGTH,
  LLM_MESSAGES_MAX_COUNT,
  LLM_MESSAGE_MAX_LENGTH,
  type ChatMessage,
  type ChatSessionFork,
  type ChatSessionSummary,
  type ChatSessionUpdate,
  type ChatSessionsSnapshot,
  type ChatTranscriptSnapshot,
  type ChatTurn,
  type TaskMessage,
} from '@ophinion/protocol/llm';
import type { SyncPageRequest } from '@ophinion/protocol/sync/descriptor';
import type { DaemonDatabase, ReadSql, WriteSql } from '../database/index.js';
import { boundedText, jsonBytes, PAGE_BYTES, prefix, title } from './chat-store-bounds.js';

export { chatSessionsModule } from './chat-schema.js';

type ErrorCode = 'conflict' | 'not_found' | 'internal' | 'invalid_request';

export class ChatStoreError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ChatStoreError';
  }
}

interface CommitInput {
  chat: ChatTurn;
  learnerText: string;
  assistantText: string;
  stopped: boolean;
  reasoningLevel?: string;
  contextUsedTokens?: number;
}

interface CommitResult {
  session: ChatSessionSummary;
  messages: ChatMessage[];
  inserted: boolean;
}

interface Session {
  summary: ChatSessionSummary;
  nextSeq: number;
}

type Row = Record<string, unknown>;

const SESSION_COLUMNS = `id, title, model_id AS modelId, reasoning_level AS reasoningLevel, goal,
  context_used_tokens AS contextUsedTokens, created_at AS createdAt, updated_at AS updatedAt,
  last_activity_at AS lastActivityAt, next_seq AS nextSeq`;
const MESSAGE_COLUMNS = `id, turn_id AS turnId, seq, role, text, status, created_at AS createdAt, truncated`;

function invalid(): never {
  throw new ChatStoreError('invalid_request', 'Invalid chat session request.');
}

function malformed(): never {
  throw new ChatStoreError('internal', 'Saved chat data is unreadable.');
}

function conflict(): never {
  throw new ChatStoreError('conflict', 'This chat identifier is already in use.');
}

function storage<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof ChatStoreError) throw error;
    throw new ChatStoreError('internal', 'Chat storage is unavailable.', { cause: error });
  }
}

function stableText(value: unknown): boolean {
  return typeof value !== 'string' || (!value.includes('\0') && !/[\ud800-\udfff]/u.test(value));
}

function validateId(sessionId: string): void {
  if (!ChatSessionDeleteSchema.safeParse({ sessionId }).success || !stableText(sessionId))
    invalid();
}

function validateTurn(chat: ChatTurn): void {
  if (!ChatTurnSchema.safeParse(chat).success || !Object.values(chat).every(stableText)) invalid();
}

function iso(ms: unknown): string | undefined {
  if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms < 0 || ms > 8.64e15)
    return undefined;
  return new Date(ms).toISOString();
}

function sessionRow(row: Row): Session | undefined {
  const nextSeq = row.nextSeq;
  if (typeof nextSeq !== 'number' || !Number.isSafeInteger(nextSeq) || nextSeq < 2)
    return undefined;
  const result = ChatSessionSummarySchema.safeParse({
    id: row.id,
    title: row.title,
    modelId: row.modelId,
    ...(row.reasoningLevel === null ? {} : { reasoningLevel: row.reasoningLevel }),
    ...(row.goal === null ? {} : { goal: row.goal }),
    ...(row.contextUsedTokens === null ? {} : { contextUsedTokens: row.contextUsedTokens }),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    lastActivityAt: iso(row.lastActivityAt),
    busy: false,
  });
  if (!result.success) return undefined;
  const summary = result.data;
  if (summary.createdAt > summary.updatedAt || summary.updatedAt > summary.lastActivityAt)
    return undefined;
  return { summary, nextSeq };
}

function findSession(sql: ReadSql, id: string): Session | undefined {
  const row = sql.get(`SELECT ${SESSION_COLUMNS} FROM chat_sessions WHERE id = ?`, id);
  if (row === undefined) return undefined;
  return sessionRow(row) ?? malformed();
}

function requireSession(sql: ReadSql, id: string): Session {
  const session = findSession(sql, id);
  if (!session) throw new ChatStoreError('not_found', 'Chat session not found.');
  return session;
}

function messageRow(row: Row): ChatMessage {
  if (row.truncated !== 0 && row.truncated !== 1) malformed();
  const result = ChatMessageSchema.safeParse({
    id: row.id,
    turnId: row.turnId,
    seq: row.seq,
    role: row.role,
    text: row.text,
    ...(row.status === null ? {} : { status: row.status }),
    createdAt: iso(row.createdAt),
    ...(row.truncated ? { truncated: true } : {}),
  });
  if (!result.success || result.data.seq < 1) malformed();
  if (result.data.role === 'learner' && result.data.status !== undefined) malformed();
  if (result.data.truncated && !result.data.text.endsWith('[truncated]')) malformed();
  return result.data;
}

function activity(sql: WriteSql): number {
  const clock = sql.get<{ ms: number }>(
    `UPDATE chat_activity_clock
    SET last_ms = max(last_ms + 1, ?) WHERE singleton = 1 RETURNING last_ms AS ms`,
    Date.now(),
  );
  if (!clock || iso(clock.ms) === undefined) malformed();
  return clock.ms;
}

function pageBounds(page: SyncPageRequest | undefined, defaultLimit: number, maxLimit: number) {
  const limit = page?.limit ?? defaultLimit;
  if (!Number.isSafeInteger(limit) || limit < 1) invalid();
  if (page && page.direction !== 'tail' && page.direction !== 'before') invalid();
  const before = page?.direction === 'before' ? page.cursor : Number.MAX_SAFE_INTEGER;
  if (before === undefined || !Number.isSafeInteger(before) || before < 0) invalid();
  return { limit: Math.min(limit, maxLimit), before };
}

/** Consume newest first. Stop before the first omitted item so the exclusive cursor reaches it. */
function collectPage<T>(
  rows: Iterable<Row>,
  decode: (row: Row) => T | undefined,
  items: T[],
  limit: number,
  baseBytes: number,
) {
  let bytes = baseBytes - 1; // Each item adds one separator except the first.
  const meta: { hasOlder: boolean; truncated?: boolean } = { hasOlder: false };
  for (const row of rows) {
    const item = decode(row);
    if (item === undefined) {
      meta.truncated = true;
      continue;
    }
    if (items.length === limit) return { ...meta, hasOlder: true };
    bytes += jsonBytes(item) + 1;
    if (bytes > PAGE_BYTES) {
      meta.hasOlder = true;
      meta.truncated = true;
      break;
    }
    items.push(item);
  }
  if (!items.length && meta.truncated) malformed();
  return meta;
}

function readTranscript(sql: ReadSql, id: string, page?: SyncPageRequest): ChatTranscriptSnapshot {
  const { summary: session, nextSeq } = requireSession(sql, id);
  const { before, limit } = pageBounds(
    page,
    CHAT_TRANSCRIPT_PAGE_LIMIT_DEFAULT,
    CHAT_TRANSCRIPT_PAGE_LIMIT_MAX,
  );
  const messages: ChatMessage[] = [];
  const rows = sql.iterate(
    `SELECT ${MESSAGE_COLUMNS} FROM chat_messages
    WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`,
    id,
    before,
    limit + 1,
  );
  let expected = Math.min(before, nextSeq) - 1;
  const meta = collectPage(
    rows,
    (row) => {
      if (row.seq !== expected--) malformed();
      return messageRow(row);
    },
    messages,
    limit,
    jsonBytes({ session, messages, hasOlder: false, truncated: false }),
  );
  if (!meta.hasOlder && expected > 0) malformed();
  return { session, messages: messages.reverse(), ...meta };
}

function readHistory(sql: ReadSql, id: string): TaskMessage[] {
  const session = findSession(sql, id);
  if (!session) return [];
  const messages: TaskMessage[] = [];
  const limit = LLM_MESSAGES_MAX_COUNT - 1;
  // Each stopped assistant can remove one of two messages from the context window.
  const scanLimit = limit * 2;
  const rows = sql.iterate(
    `SELECT ${MESSAGE_COLUMNS} FROM chat_messages
    WHERE session_id = ? ORDER BY seq DESC LIMIT ?`,
    id,
    scanLimit,
  );
  let expected = session.nextSeq - 1;
  for (const row of rows) {
    if (row.seq !== expected--) malformed();
    const message = messageRow(row);
    if (message.status === 'stopped') continue;
    const content = prefix(message.text, LLM_MESSAGE_MAX_LENGTH);
    if (content.trim())
      messages.push({ role: message.role === 'learner' ? 'user' : 'assistant', content });
    if (messages.length === limit) return messages.reverse();
  }
  if (expected > Math.max(0, session.nextSeq - 1 - scanLimit)) malformed();
  return messages.reverse();
}

function checkAvailable(sql: ReadSql, chat: ChatTurn, session: Session | undefined): void {
  if (chat.create && session) conflict();
  if (!session && !chat.create) throw new ChatStoreError('not_found', 'Chat session not found.');
  if (!session) return;
  if (
    sql.get(
      'SELECT 1 FROM chat_turns WHERE session_id = ? AND turn_id = ?',
      chat.sessionId,
      chat.turnId,
    ) ||
    sql.get(
      'SELECT 1 FROM chat_messages WHERE session_id = ? AND turn_id = ?',
      chat.sessionId,
      chat.turnId,
    ) ||
    sql.get(
      'SELECT 1 FROM chat_messages WHERE session_id = ? AND id IN (?, ?)',
      chat.sessionId,
      chat.learnerMessageId,
      chat.assistantMessageId,
    )
  )
    conflict();
}

function readTurn(sql: ReadSql, chat: ChatTurn): ChatMessage[] | undefined {
  const turn = sql.get(
    `SELECT learner_message_id, assistant_message_id, status, model_id FROM chat_turns
    WHERE session_id = ? AND turn_id = ?`,
    chat.sessionId,
    chat.turnId,
  );
  if (!turn) return undefined;
  if (
    turn.learner_message_id !== chat.learnerMessageId ||
    turn.assistant_message_id !== chat.assistantMessageId ||
    turn.model_id !== chat.modelId
  )
    conflict();
  const rows = sql.all(
    `SELECT ${MESSAGE_COLUMNS} FROM chat_messages
    WHERE session_id = ? AND turn_id = ? ORDER BY seq`,
    chat.sessionId,
    chat.turnId,
  );
  const messages = rows.map(messageRow);
  const [learner, assistant] = messages;
  if (
    learner?.role !== 'learner' ||
    learner.id !== chat.learnerMessageId ||
    assistant?.role !== 'assistant' ||
    assistant.id !== chat.assistantMessageId ||
    assistant.seq !== learner.seq + 1 ||
    turn.status !== (assistant.status ?? 'completed')
  )
    malformed();
  return messages;
}

function insertSession(
  sql: WriteSql,
  args: ChatSessionUpdate,
  name: string,
  usage: number | undefined,
  ms: number,
  nextSeq: number,
): void {
  sql.run(
    `INSERT INTO chat_sessions (id, title, goal, model_id, reasoning_level, context_used_tokens,
    created_at, updated_at, last_activity_at, next_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args.sessionId,
    name,
    args.goal ?? null,
    args.modelId,
    args.reasoningLevel ?? null,
    usage ?? null,
    ms,
    ms,
    ms,
    nextSeq,
  );
}

function appendTurn(sql: WriteSql, input: CommitInput): CommitResult {
  const { chat, learnerText, assistantText, stopped, reasoningLevel, contextUsedTokens } = input;
  const { sessionId, turnId, modelId } = chat;
  const current = findSession(sql, sessionId);
  const prior = current && readTurn(sql, chat);
  if (current && prior) {
    if (prior[0]?.text !== boundedText(learnerText).text) conflict();
    return { session: current.summary, messages: prior, inserted: false };
  }
  checkAvailable(sql, chat, current);
  const seq = current?.nextSeq ?? 1;
  const ms = activity(sql);
  const createdAt = new Date(ms).toISOString();
  const messages: ChatMessage[] = [
    {
      id: chat.learnerMessageId,
      turnId,
      seq,
      role: 'learner',
      ...boundedText(learnerText),
      createdAt,
    },
    {
      id: chat.assistantMessageId,
      turnId,
      seq: seq + 1,
      role: 'assistant',
      ...boundedText(assistantText),
      ...(stopped ? { status: 'stopped' } : {}),
      createdAt,
    },
  ];
  if (!current) {
    insertSession(
      sql,
      { ...chat, reasoningLevel },
      title(messages[0]!.text),
      contextUsedTokens,
      ms,
      seq + 2,
    );
  } else {
    sql.run(
      `UPDATE chat_sessions SET model_id = ?, reasoning_level = ?, context_used_tokens = coalesce(?, context_used_tokens),
      updated_at = ?, last_activity_at = ?, next_seq = ? WHERE id = ?`,
      modelId,
      reasoningLevel ?? null,
      contextUsedTokens ?? null,
      ms,
      ms,
      seq + 2,
      sessionId,
    );
  }
  sql.run(
    `INSERT INTO chat_turns (session_id, turn_id, status, learner_message_id, assistant_message_id,
    model_id, reasoning_level, context_used_tokens, committed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    sessionId,
    turnId,
    stopped ? 'stopped' : 'completed',
    chat.learnerMessageId,
    chat.assistantMessageId,
    modelId,
    reasoningLevel ?? null,
    contextUsedTokens ?? null,
    ms,
  );
  for (const message of messages) {
    sql.run(
      `INSERT INTO chat_messages (session_id, seq, id, turn_id, role, text, status, created_at, truncated)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      sessionId,
      message.seq,
      message.id,
      turnId,
      message.role,
      message.text,
      message.status ?? null,
      ms,
      message.truncated ? 1 : 0,
    );
  }
  return { session: requireSession(sql, sessionId).summary, messages, inserted: true };
}

function copyPrefix(sql: WriteSql, { sessionId, messageId }: ChatSessionFork): ChatSessionSummary {
  const { summary, nextSeq } = requireSession(sql, sessionId);
  const anchor = sql.get(
    `SELECT ${MESSAGE_COLUMNS} FROM chat_messages WHERE session_id = ? AND id = ?`,
    sessionId,
    messageId,
  );
  if (!anchor) throw new ChatStoreError('not_found', 'Chat message not found.');
  const last = messageRow(anchor).seq;
  if (last >= nextSeq) malformed();
  const id = randomUUID();
  insertSession(
    sql,
    { ...summary, sessionId: id },
    title(`Branch of ${summary.title}`),
    summary.contextUsedTokens,
    activity(sql),
    last + 1,
  );
  const copied = sql.run(
    `INSERT INTO chat_messages (session_id, seq, id, turn_id, role, text, status, created_at, truncated)
    SELECT ?, seq, id, turn_id, role, text, status, created_at, truncated FROM chat_messages
    WHERE session_id = ? AND seq BETWEEN 1 AND ?`,
    id,
    sessionId,
    last,
  );
  if (copied.changes !== last) malformed();
  // A learner anchor copies the question, not a receipt for the unselected answer.
  sql.run(
    `INSERT INTO chat_turns (session_id, turn_id, status, learner_message_id, assistant_message_id,
    model_id, reasoning_level, context_used_tokens, committed_at)
    SELECT ?, t.turn_id, t.status, t.learner_message_id, t.assistant_message_id, t.model_id,
      t.reasoning_level, t.context_used_tokens, t.committed_at FROM chat_messages AS m
    JOIN chat_turns AS t ON t.session_id = m.session_id AND t.turn_id = m.turn_id
    WHERE m.session_id = ? AND m.seq <= ? AND m.role = 'assistant'`,
    id,
    sessionId,
    last,
  );
  return requireSession(sql, id).summary;
}

export class ChatSessionStore {
  constructor(private readonly db: DaemonDatabase) {}

  get(id: string): ChatSessionSummary | undefined {
    validateId(id);
    return storage(() => this.db.read((sql) => findSession(sql, id)?.summary));
  }

  list(page?: SyncPageRequest): ChatSessionsSnapshot {
    const { before, limit } = pageBounds(
      page,
      CHAT_SESSIONS_PAGE_LIMIT_DEFAULT,
      CHAT_SESSIONS_PAGE_LIMIT_MAX,
    );
    return storage(() =>
      this.db.read((sql) => {
        const sessions: ChatSessionSummary[] = [];
        const rows = sql.iterate(
          `SELECT ${SESSION_COLUMNS} FROM chat_sessions
        WHERE last_activity_at < ? ORDER BY last_activity_at DESC`,
          before,
        );
        const meta = collectPage(
          rows,
          (row) => sessionRow(row)?.summary,
          sessions,
          limit,
          jsonBytes({ sessions, hasOlder: false, truncated: false }),
        );
        return { sessions, ...meta };
      }),
    );
  }

  transcript(id: string, page?: SyncPageRequest): ChatTranscriptSnapshot {
    validateId(id);
    return storage(() => this.db.read((sql) => readTranscript(sql, id, page)));
  }

  history(id: string): TaskMessage[] {
    validateId(id);
    return storage(() => this.db.read((sql) => readHistory(sql, id)));
  }

  assertTurnAvailable(chat: ChatTurn): void {
    validateTurn(chat);
    storage(() =>
      this.db.read((sql) => checkAvailable(sql, chat, findSession(sql, chat.sessionId))),
    );
  }

  committedTurn(chat: ChatTurn): ChatMessage[] | undefined {
    validateTurn(chat);
    return storage(() => this.db.read((sql) => readTurn(sql, chat)));
  }

  commit(input: CommitInput): CommitResult {
    validateTurn(input.chat);
    const { reasoningLevel, contextUsedTokens } = input;
    if (
      reasoningLevel !== undefined &&
      (typeof reasoningLevel !== 'string' ||
        !reasoningLevel.trim() ||
        reasoningLevel.length > LLM_LABEL_MAX_LENGTH ||
        !stableText(reasoningLevel))
    )
      invalid();
    if (
      contextUsedTokens !== undefined &&
      (!Number.isSafeInteger(contextUsedTokens) || contextUsedTokens < 0)
    )
      invalid();
    if (
      typeof input.learnerText !== 'string' ||
      typeof input.assistantText !== 'string' ||
      typeof input.stopped !== 'boolean' ||
      (input.stopped && !input.assistantText.length)
    )
      invalid();
    return storage(() => this.db.write((sql) => appendTurn(sql, input)));
  }

  update(args: ChatSessionUpdate): ChatSessionSummary {
    if (!ChatSessionUpdateSchema.safeParse(args).success || !Object.values(args).every(stableText))
      invalid();
    return storage(() =>
      this.db.write((sql) => {
        const { summary } = requireSession(sql, args.sessionId);
        const ms = activity(sql);
        const goal = args.goal === undefined ? summary.goal : args.goal;
        sql.run(
          `UPDATE chat_sessions SET model_id = ?, reasoning_level = ?, goal = ?,
        updated_at = ?, last_activity_at = ? WHERE id = ?`,
          args.modelId,
          args.reasoningLevel ?? null,
          goal ?? null,
          ms,
          ms,
          args.sessionId,
        );
        return requireSession(sql, args.sessionId).summary;
      }),
    );
  }

  fork(args: ChatSessionFork): ChatSessionSummary {
    if (!ChatSessionForkSchema.safeParse(args).success || !Object.values(args).every(stableText))
      invalid();
    return storage(() => this.db.write((sql) => copyPrefix(sql, args)));
  }

  delete(id: string): boolean {
    validateId(id);
    return storage(() =>
      this.db.write((sql) => sql.run('DELETE FROM chat_sessions WHERE id = ?', id).changes > 0),
    );
  }
}
