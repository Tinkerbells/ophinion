import { describe, expect, test, vi } from 'vitest';
import type { ChatSessionSummary, ChatSessionsSnapshot } from '@ophinion/protocol/llm';
import type { ShellMessage } from '@ophinion/ui';
import {
  SHELL_BUSY_REASON,
  SHELL_MODEL_NOT_CONFIGURED_REASON,
  SHELL_SESSION_ERROR,
  ShellModel,
} from './model.js';
import { chatId } from './session-history.js';
import {
  WorkspaceSendError,
  type WorkspaceReply,
  type WorkspaceSession,
  type WorkspaceSource,
} from './workspace-source.js';

// Vitest hoists the factory; load only pure helpers to avoid the React Native barrel.
vi.mock('@ophinion/ui', async () => ({
  ...(await import('../../../../packages/ui/src/components/ui/shell/registry')),
  ...(await import('../../../../packages/ui/src/components/ui/shell/safe-reason')),
  ...(await import('../../../../packages/ui/src/components/ui/shell/composer-attachment-uri')),
  ...(await import('../../../../packages/ui/src/components/ui/shell/slash-commands')),
}));

const ready = {
  id: 'api/math',
  label: 'Math',
  status: 'ready' as const,
  reasoningLevels: ['low', 'high'],
};
const file = { id: 'notes', name: 'notes.txt', uri: 'blob:notes', mimeType: 'text/plain' };
const unavailable = new Error('private token=/home/secret');
const missing = Object.assign(new Error('private error'), { code: 'not_found' });
const first: ShellMessage = { id: 'one', role: 'learner', text: 'Question' };
const last: ShellMessage = { id: 'two', role: 'assistant', text: 'Partial', status: 'stopped' };

function summary(id: string, time = 1): ChatSessionSummary {
  const date = new Date(time).toISOString();
  return {
    id,
    title: `Lesson ${id}`,
    modelId: ready.id,
    reasoningLevel: 'high',
    goal: 'Math',
    contextUsedTokens: 12,
    busy: false,
    createdAt: date,
    updatedAt: date,
    lastActivityAt: date,
  };
}

function transcript(
  row: ChatSessionSummary,
  messages: readonly ShellMessage[] = [first, last],
  hasOlder = false,
): WorkspaceSession {
  return { id: row.id, title: row.title, summary: row, messages, hasOlder };
}

type Listener<T> = (page: T | null, error?: unknown) => void;
function history(initial: ChatSessionSummary[] = [], hasOlder = false) {
  const lists = new Set<Listener<ChatSessionsSnapshot>>();
  const views = new Map<string, Listener<WorkspaceSession>>();
  const source = {
    historyIdentity: 'daemon:a',
    listSessions: async () => initial,
    listSessionPage: vi.fn(async () => ({ sessions: initial, hasOlder })),
    subscribeSessions(listener: Listener<ChatSessionsSnapshot>) {
      lists.add(listener);
      return () => lists.delete(listener);
    },
    subscribeSession(id: string, listener: Listener<WorkspaceSession>) {
      views.set(id, listener);
      listener(null);
      return () => views.delete(id);
    },
    loadSession: vi.fn(async (id: string) => transcript(summary(id))),
    loadOlderSessions: vi.fn<NonNullable<WorkspaceSource['loadOlderSessions']>>(),
    loadOlderMessages: vi.fn<NonNullable<WorkspaceSource['loadOlderMessages']>>(),
    sendMessage: vi.fn<WorkspaceSource['sendMessage']>(),
    updateSession: vi.fn<NonNullable<WorkspaceSource['updateSession']>>(),
    deleteSession: vi.fn<NonNullable<WorkspaceSource['deleteSession']>>(),
    forkSession: vi.fn<NonNullable<WorkspaceSource['forkSession']>>(),
  } satisfies WorkspaceSource;
  const shell = new ShellModel(source);
  shell.updateModelCatalog([ready]);
  return {
    shell,
    source,
    views,
    lists,
    publish(page: ChatSessionsSnapshot | null, error?: unknown) {
      for (const listener of lists) listener(page, error);
    },
  };
}

// Supported Node runtimes include withResolvers; the app targets the ES2023 library.
const promises = Promise as unknown as {
  withResolvers<T>(): {
    promise: Promise<T>;
    resolve(value: T): void;
    reject(error: unknown): void;
  };
};

function turnRows(
  args: Parameters<WorkspaceSource['sendMessage']>,
  stopped = false,
): ShellMessage[] {
  const turn = args[7]!;
  return [
    { id: turn.learnerMessageId, role: 'learner', text: args[1] },
    {
      id: turn.assistantMessageId,
      role: 'assistant',
      text: 'Canonical',
      ...(stopped ? { status: 'stopped' } : {}),
    },
  ];
}

function stream(args: Parameters<WorkspaceSource['sendMessage']>, text = 'Streaming') {
  args[6]?.onUpdate({
    seq: 1,
    attempt: 1,
    segment: 1,
    text,
    reasoning: 'Window-only explanation',
    truncated: false,
  });
}

describe('daemon-backed session history', () => {
  test('keeps unsaved sessions navigable offline, subscribes before the first read and recovers without dropping drafts', async () => {
    const { shell, source, lists, publish } = history();
    source.listSessionPage.mockRejectedValueOnce(unavailable);
    await shell.loadSessions();
    expect(shell.sessionsStatus).toBe('error');
    const local = shell.newSession();
    shell.setDraft(local, 'Window only');
    shell.setAttachments(local, [file]);
    const second = shell.newSession();
    publish(null, unavailable);
    expect(shell.sessionRouteStatus(local)).toBe('available');
    expect(shell.sessionRouteStatus('unknown')).toBe('error');
    expect(shell.sidebarSessions.map((row) => row.id)).toEqual([second, local]);
    await shell.selectSession(local);
    expect(source.loadSession).not.toHaveBeenCalled();
    publish({ sessions: [summary('saved')], hasOlder: false });
    expect(shell.sessionsStatus).toBe('ready');
    expect(shell.sidebarSessions.map((row) => row.id)).toEqual([second, local, 'saved']);
    expect(shell.activeDraft).toBe('Window only');
    expect(shell.activeAttachments).toEqual([file]);
    expect(shell.isSavedSession(local)).toBe(false);
    shell.dispose();
    expect(lists.size).toBe(0);
  });

  test('keeps a home /program local session navigable after its ephemeral reply', async () => {
    const { shell, source } = history();
    source.sendMessage.mockResolvedValueOnce({ text: 'Status: ready', persisted: false });
    shell.setHomeDraft('/program javascript interview questions');
    await shell.send();
    const id = shell.activeSessionId;
    expect(id).not.toBeNull();
    expect(shell.sessionRouteStatus(id!)).toBe('available');
    expect(source.loadSession).not.toHaveBeenCalled();
    expect(shell.messagesFor(id!).map((message) => message.text)).toEqual([
      '/program javascript interview questions',
      'Status: ready',
    ]);
    const call = source.sendMessage.mock.calls[0];
    expect(call?.slice(0, 3)).toEqual([
      id,
      '/program javascript interview questions',
      { modelId: ready.id, reasoningLevel: 'low' },
    ]);
    expect(call?.[7]).toMatchObject({
      create: true,
      learnerMessageId: expect.any(String),
      assistantMessageId: expect.any(String),
    });
    shell.dispose();
  });

  test('keeps a home /program local session navigable after Stop', async () => {
    const { shell, source } = history();
    source.sendMessage.mockImplementationOnce(
      (_id, _text, _selection, signal, _a, _h, observer) => {
        observer?.onUpdate({
          attempt: 1,
          segment: 0,
          seq: 1,
          text: 'Generating program...',
          reasoning: '',
          truncated: false,
        });
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () =>
            reject(new WorkspaceSendError('cancelled', 'The reply was stopped.')),
          );
        });
      },
    );
    shell.setHomeDraft('/program javascript interview questions');
    const sending = shell.send();
    await Promise.resolve();
    const id = shell.activeSessionId!;
    shell.stop();
    await sending;
    expect(shell.sessionRouteStatus(id)).toBe('available');
    expect(source.loadSession).not.toHaveBeenCalled();
    shell.dispose();
  });

  test('reconnects without losing drafts but isolates a new daemon even if a session id is reused', async () => {
    const row = summary('same');
    const { shell, source, publish, views } = history([row]);
    await shell.loadSessions();
    const local = shell.newSession();
    shell.setDraft(local, 'Unsaved');
    await shell.selectSession(row.id);
    shell.setDraft(row.id, 'Private draft');
    shell.setAttachments(row.id, [file]);
    const old = views.get(row.id);
    publish(null, unavailable);
    expect(shell.sessionRouteStatus(row.id)).toBe('error');
    expect(shell.sessions.map((item) => item.id)).toEqual([local]);
    publish({ sessions: [row], hasOlder: false });
    old?.(transcript(row));
    expect(shell.activeDraft).toBe('Private draft');
    source.historyIdentity = 'daemon:b';
    publish(null, unavailable);
    expect(shell.messagesFor(row.id)).toEqual([]);
    expect(shell.draftFor(row.id)).toBe('');
    const replacement = { ...summary(row.id), title: 'Different session' };
    publish({ sessions: [replacement], hasOlder: false });
    old?.(transcript(row));
    expect(shell.messagesFor(row.id)).toEqual([]);
    expect(shell.draftFor(row.id)).toBe('');
    expect(shell.attachmentsFor(row.id)).toEqual([]);
    expect(shell.draftFor(local)).toBe('Unsaved');
    source.loadSession.mockResolvedValueOnce(transcript(replacement, [last]));
    await shell.selectSession(row.id);
    expect(shell.activeSessionTitle).toBe('Different session');
    expect(shell.activeSessionMessages).toEqual([last]);
  });

  test('opens a deep link beyond the tail by id, distinguishing missing, bootstrap and retryable failure', async () => {
    const { shell, source, views, publish } = history([summary('recent', 3)], true);
    await shell.loadSessions();
    expect(shell.sessionRouteStatus('older')).toBe('lookup');
    await shell.selectSession('older');
    expect(shell.activeSessionTitle).toBe('Lesson older');
    expect(shell.sessions.map((row) => row.id)).toEqual(['recent', 'older']);
    publish({ sessions: [summary('other', 4)], hasOlder: true });
    expect(shell.activeSessionTitle).toBe('Lesson older');
    expect(shell.sidebarSessions.map((row) => row.title)).toEqual(['Lesson other', 'Lesson older']);
    expect(source.loadOlderSessions).not.toHaveBeenCalled();
    views.get('older')?.(null);
    expect(shell.sessionRouteStatus('older')).toBe('available');
    source.loadSession.mockRejectedValueOnce(unavailable);
    await shell.selectSession('unknown');
    expect(shell.activeSessionError).toBe(SHELL_SESSION_ERROR);
    source.loadSession.mockRejectedValueOnce(missing);
    await shell.loadSession('unknown');
    expect(shell.sessionRouteStatus('unknown')).toBe('missing');
    expect(shell.activeSessionId).toBeNull();
    expect(views.has('older')).toBe(false);
    await shell.selectSession('older');
    views.get('older')?.(null, missing);
    expect(shell.sessionRouteStatus('older')).toBe('missing');
    expect(shell.sessions.map((row) => row.id)).toEqual(['other']);
  });

  test('restores unavailable selection, context and stopped messages; persists a replacement and rolls back a failed update', async () => {
    const row = { ...summary('saved'), modelId: 'removed/old' };
    const { shell, source, publish } = history([row]);
    source.loadSession.mockResolvedValue(transcript(row));
    await shell.loadSessions();
    await shell.selectSession(row.id);
    shell.setDraft(row.id, 'Follow-up');
    expect(shell.activeSessionMessages).toEqual([first, last]);
    expect(shell.activeModelSelection).toEqual({ modelId: 'removed/old', reasoningLevel: 'high' });
    expect(shell.activeContextUsedTokens).toBe(12);
    expect(shell.sendDisabledReason).toBe(SHELL_MODEL_NOT_CONFIGURED_REASON);
    await shell.send();
    expect(source.sendMessage).not.toHaveBeenCalled();
    source.updateSession.mockRejectedValueOnce(unavailable);
    await shell.selectModel(row.id, { modelId: ready.id });
    expect(shell.activeModelSelection.modelId).toBe('removed/old');
    expect(shell.activeActionError).toContain('could not be saved');
    const updated = summary(row.id, 2);
    source.updateSession.mockResolvedValueOnce(updated);
    await shell.selectModel(row.id, { modelId: ready.id, reasoningLevel: 'high' });
    expect(source.updateSession).toHaveBeenLastCalledWith({
      sessionId: row.id,
      modelId: ready.id,
      reasoningLevel: 'high',
    });
    expect(shell.canSend).toBe(true);
    publish({ sessions: [{ ...updated, busy: true, contextUsedTokens: 20 }], hasOlder: false });
    expect(shell.sendDisabledReason).toBe(SHELL_BUSY_REASON);
    expect(shell.activeSending).toBe(false);
    expect(shell.activeContextUsedTokens).toBe(20);
    expect(shell.activeDraft).toBe('Follow-up');
  });

  test('replaces merged pages once, keeps current rows on failure and isolates message loading across navigation', async () => {
    const row = summary('recent', 2);
    const older = summary('old');
    const { shell, source, publish, views } = history([row], true);
    await shell.loadSessions();
    source.loadOlderSessions.mockRejectedValueOnce(unavailable);
    await shell.loadOlderSessions();
    expect(shell.olderSessionsError).toContain('Older sessions');
    expect(shell.sessions).toEqual([row]);
    const list = promises.withResolvers<ChatSessionsSnapshot>();
    source.loadOlderSessions.mockReturnValueOnce(list.promise);
    const loading = shell.loadOlderSessions();
    expect(shell.loadingOlderSessions).toBe(true);
    list.resolve({ sessions: [row, older], hasOlder: false });
    await loading;
    expect(shell.hasOlderSessions).toBe(false);
    expect(shell.olderSessionsError).toBeNull();
    expect(shell.sessions.map((item) => item.id)).toEqual(['recent', 'old']);
    source.loadSession.mockResolvedValueOnce(transcript(row, [last], true));
    await shell.selectSession(row.id);
    source.loadOlderMessages.mockRejectedValueOnce(unavailable);
    await shell.loadOlderMessages(row.id);
    expect(shell.activeSessionMessages).toEqual([last]);
    expect(shell.activeOlderMessagesError).toContain('Older messages');
    const page = promises.withResolvers<WorkspaceSession>();
    source.loadOlderMessages.mockReturnValueOnce(page.promise);
    const reading = shell.loadOlderMessages(row.id);
    expect(shell.activeLoadingOlderMessages).toBe(true);
    await shell.selectSession(older.id);
    expect(shell.activeLoadingOlderMessages).toBe(false);
    page.resolve(transcript(row, [first]));
    await reading;
    expect(shell.messagesFor(row.id)).toEqual([]);
    expect([...views.keys()]).toEqual([older.id]);
    await shell.selectSession(row.id);
    expect(shell.activeOlderMessagesError).toBeNull();
    expect(shell.activeHasOlderMessages).toBe(false);
    expect(shell.activeSessionMessages).toEqual([first, last]);
    const remote = { ...summary(older.id, 3), title: 'Remote turn' };
    publish({ sessions: [remote, row], hasOlder: false });
    expect(shell.sessions[0]?.title).toBe('Remote turn');
    shell.setDraft(row.id, 'Keep me');
    publish({ sessions: [remote], hasOlder: true });
    expect(shell.activeDraft).toBe('Keep me');
    views.get(row.id)?.(transcript(row, [last], true));
    expect(shell.activeSessionMessages).toEqual([last]);
    expect(shell.activeHasOlderMessages).toBe(true);
  });

  test('releases paged transcripts on route exit without revoking a draft attachment or accepting stale reads', async () => {
    const row = summary('a');
    const next = summary('b');
    const { shell, source, views, publish } = history([row, next]);
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    try {
      await shell.loadSessions();
      source.loadSession.mockResolvedValueOnce(transcript(row, [last], true));
      await shell.selectSession(row.id);
      shell.setDraft(row.id, 'Still editing');
      shell.setAttachments(row.id, [file]);
      const old = views.get(row.id);
      source.loadOlderMessages.mockResolvedValueOnce(
        transcript(row, [{ ...first, attachments: [file] }, last]),
      );
      await shell.loadOlderMessages(row.id);
      expect(shell.activeSessionMessages[0]?.id).toBe(first.id);
      shell.setWorkspaceMounted(false, row.id);
      expect(views.size).toBe(0);
      expect(shell.activeSessionMessages).toEqual([]);
      expect(shell.activeSessionStatus).toBe('idle');
      expect(revoke).not.toHaveBeenCalled();
      shell.setWorkspaceMounted(true, row.id);
      const late = promises.withResolvers<WorkspaceSession>();
      source.loadSession.mockReturnValueOnce(late.promise);
      const opening = shell.selectSession(row.id);
      await shell.selectSession(next.id);
      shell.setWorkspaceMounted(false, row.id);
      expect([...views.keys()]).toEqual([next.id]);
      shell.setWorkspaceMounted(true, next.id);
      source.loadSession.mockResolvedValueOnce(transcript(row, [last], true));
      await shell.selectSession(row.id);
      old?.(null, missing);
      late.resolve(transcript(row));
      await opening;
      expect([...views.keys()]).toEqual([row.id]);
      expect(shell.activeSessionMessages).toEqual([last]);
      expect(shell.activeHasOlderMessages).toBe(true);
      expect(shell.activeDraft).toBe('Still editing');
      expect(shell.activeAttachments).toEqual([file]);
      await shell.selectSession(next.id);
      publish({ sessions: [next], hasOlder: true });
      expect(shell.draftFor(row.id)).toBe('Still editing');
      publish({ sessions: [next], hasOlder: false });
      expect(shell.sessionRouteStatus(row.id)).toBe('missing');
      expect(shell.draftFor(row.id)).toBe('');
      expect(revoke).toHaveBeenCalledTimes(1);
      expect(revoke).toHaveBeenCalledWith(file.uri);
    } finally {
      revoke.mockRestore();
    }
  });

  test('keeps unsaved fixture history on navigation without a durable source', async () => {
    const source = {
      listSessions: async () => [],
      loadSession: vi.fn<WorkspaceSource['loadSession']>(),
      sendMessage: async () => ({ text: 'Local answer' }),
    };
    const shell = new ShellModel(source);
    shell.updateModelCatalog([ready]);
    const id = shell.newSession();
    shell.setDraft(id, 'Local question');
    await shell.send();
    const other = shell.newSession();
    shell.setWorkspaceMounted(false, other);
    shell.setWorkspaceMounted(true, other);
    await shell.selectSession(id);
    expect(source.loadSession).not.toHaveBeenCalled();
    expect(shell.activeSessionMessages.map((message) => message.text)).toEqual([
      'Local question',
      'Local answer',
    ]);
  });

  test('does not let late bootstrap reads overwrite live updates, or deleted sessions reappear', async () => {
    const { shell, source, publish, views } = history();
    const boot = promises.withResolvers<ChatSessionsSnapshot>();
    source.listSessionPage.mockReturnValueOnce(boot.promise);
    const loading = shell.loadSessions();
    const row = summary('a');
    publish({ sessions: [row], hasOlder: false });
    boot.reject(unavailable);
    await loading;
    expect(shell.sessionsStatus).toBe('ready');
    const read = promises.withResolvers<WorkspaceSession>();
    source.loadSession.mockReturnValueOnce(read.promise);
    const opening = shell.selectSession(row.id);
    views.get(row.id)?.(transcript(row));
    read.resolve(transcript(row, [first]));
    await opening;
    expect(shell.activeSessionMessages).toEqual([first, last]);
    const late = views.get(row.id);
    publish({ sessions: [], hasOlder: false });
    late?.(transcript(row));
    expect(shell.sessionRouteStatus(row.id)).toBe('missing');
    expect(shell.sessions).toEqual([]);
    expect(shell.activeSessionId).toBeNull();
    expect(views.size).toBe(0);
  });

  test('authorizes fork through the source and refuses busy or failed deletion without losing the source draft', async () => {
    const row = summary('source');
    const fork = { ...summary('fork', 2), title: `Branch of ${row.title}` };
    const { shell, source, publish } = history([row]);
    await shell.loadSessions();
    await shell.selectSession(row.id);
    shell.setDraft(row.id, 'Source draft');
    source.forkSession.mockRejectedValueOnce(unavailable);
    expect(await shell.forkSession(row.id, 'missing')).toBeNull();
    expect(shell.activeActionError).toContain('could not be forked');
    expect(shell.activeSessionId).toBe(row.id);
    source.forkSession.mockResolvedValueOnce(fork);
    source.loadSession.mockResolvedValueOnce(transcript(fork, [first]));
    expect(await shell.forkSession(row.id, first.id)).toBe(fork.id);
    expect(source.forkSession).toHaveBeenLastCalledWith({ sessionId: row.id, messageId: first.id });
    expect(shell.activeSessionTitle).toBe(fork.title);
    expect(shell.activeSessionMessages).toEqual([first]);
    expect(shell.activeDraft).toBe('');
    publish({ sessions: [{ ...fork, busy: true }, row], hasOlder: false });
    expect(await shell.deleteSession(fork.id)).toBe(false);
    expect(shell.deleteError).toBe(SHELL_BUSY_REASON);
    expect(source.deleteSession).not.toHaveBeenCalled();
    publish({ sessions: [fork, row], hasOlder: false });
    source.deleteSession.mockRejectedValueOnce(unavailable);
    expect(await shell.deleteSession(fork.id)).toBe(false);
    expect(shell.deleteError).toContain('could not be deleted');
    expect(shell.activeSessionMessages).toEqual([first]);
    source.deleteSession.mockResolvedValueOnce(undefined);
    expect(await shell.deleteSession(fork.id)).toBe(true);
    expect(shell.activeSessionId).toBeNull();
    expect(shell.sessionRouteStatus(fork.id)).toBe('missing');
    expect(shell.draftFor(row.id)).toBe('Source draft');
    expect(shell.messagesFor(row.id)).toEqual([]);
    await shell.selectSession(row.id);
    expect(shell.activeSessionMessages).toEqual([first, last]);
  });
});

describe('committed chat turns', () => {
  test.each(['reply', 'sync'])(
    'adopts the first commit once with %s first, preserving local reasoning until reload',
    async (order) => {
      const { shell, source, publish, views } = history();
      await shell.loadSessions();
      const task = promises.withResolvers<WorkspaceReply>();
      source.sendMessage.mockReturnValueOnce(task.promise);
      shell.setHomeDraft('Question');
      const sending = shell.send();
      const args = source.sendMessage.mock.calls[0]!;
      const id = args[0];
      const turn = args[7]!;
      expect(turn.create).toBe(true);
      expect(args[5]).toBeUndefined();
      expect(shell.activePendingMessage?.id).toBe(turn.learnerMessageId);
      stream(args);
      shell.setDraft(id, 'Next draft');
      shell.setAttachments(id, [file]);
      const row = summary(id);
      const committed = transcript(row, turnRows(args));
      source.loadSession.mockResolvedValue(committed);
      const reply = {
        text: 'Canonical',
        learnerMessageId: turn.learnerMessageId,
        assistantMessageId: turn.assistantMessageId,
      };
      if (order === 'reply') {
        task.resolve(reply);
        await sending;
      }
      publish({ sessions: [row], hasOlder: false });
      views.get(id)?.(committed);
      expect(shell.activePendingMessage).toBeNull();
      expect(shell.activeStreamingMessage).toBeNull();
      if (order === 'sync') {
        task.reject(unavailable);
        await sending;
      }
      views.get(id)?.(committed);
      expect(shell.activeSendError).toBeNull();
      expect(shell.sessions.map((item) => item.id)).toEqual([id]);
      expect(shell.activeSessionId).toBe(id);
      expect(shell.activeSessionMessages).toEqual([
        committed.messages[0],
        { ...committed.messages[1], reasoning: 'Window-only explanation' },
      ]);
      shell.toggleReasoningExpanded(turn.assistantMessageId);
      expect(shell.isReasoningExpanded(turn.assistantMessageId)).toBe(true);
      expect(shell.activeDraft).toBe('Next draft');
      expect(shell.activeAttachments).toEqual([file]);
      shell.dispose();
      const fresh = history([row]);
      fresh.source.loadSession.mockResolvedValue(committed);
      await fresh.shell.loadSessions();
      await fresh.shell.selectSession(id);
      expect(fresh.shell.activeDraft).toBe('');
      expect(fresh.shell.activeAttachments).toEqual([]);
      expect(fresh.shell.activeSessionMessages[1]?.reasoning).toBeUndefined();
    },
  );

  test.each(['first', 'follow-up'])(
    'retains a background %s turn until sync commits, then restores only local reasoning and draft on reopen',
    async (kind) => {
      const other = summary('other');
      const existing = summary('saved');
      const { shell, source, views, publish } = history([other, existing]);
      await shell.loadSessions();
      const id = kind === 'first' ? shell.newSession() : existing.id;
      await shell.selectSession(id);
      const task = promises.withResolvers<WorkspaceReply>();
      source.sendMessage.mockReturnValueOnce(task.promise);
      shell.setDraft(id, 'Question');
      const sending = shell.send();
      const args = source.sendMessage.mock.calls[0]!;
      stream(args);
      const assistant = args[7]!.assistantMessageId;
      shell.setReasoningExpanded(assistant, true);
      shell.setDraft(id, 'Next draft');
      await shell.selectSession(other.id);
      const row = summary(id, 3);
      const committed = transcript(row, turnRows(args));
      const read = promises.withResolvers<WorkspaceSession>();
      if (kind === 'first') {
        source.loadSession.mockReturnValueOnce(read.promise);
        publish({ sessions: [row, other, existing], hasOlder: false });
      }
      expect([...views.keys()].sort()).toEqual([id, other.id].sort());
      views.get(id)?.(committed);
      expect([...views.keys()]).toEqual([other.id]);
      expect(shell.messagesFor(id)).toEqual([]);
      read.resolve(committed);
      task.reject(unavailable);
      await sending;
      source.loadSession.mockResolvedValueOnce(committed);
      await shell.selectSession(id);
      expect(shell.activeDraft).toBe('Next draft');
      expect(shell.activeSessionMessages[1]?.reasoning).toBe('Window-only explanation');
      expect(shell.isReasoningExpanded(assistant)).toBe(true);
      expect([...views.keys()]).toEqual([id]);
    },
  );

  test('Stop with content on the first turn adopts a background commit, never duplicates it or recreates the session', async () => {
    const { shell, source, views, publish } = history();
    await shell.loadSessions();
    const task = promises.withResolvers<WorkspaceReply>();
    source.sendMessage.mockReturnValueOnce(task.promise);
    const id = shell.newSession();
    shell.setDraft(id, 'First');
    const sending = shell.send();
    const args = source.sendMessage.mock.calls[0]!;
    stream(args);
    shell.stop();
    expect(args[3].reason).toBe('stop');
    const other = shell.newSession();
    shell.setDraft(other, 'Another draft');
    const row = summary(id);
    const snapshot = transcript(row, turnRows(args, true));
    source.loadSession.mockResolvedValueOnce(snapshot);
    task.reject(new WorkspaceSendError('cancelled', 'stopped'));
    await sending;
    publish({ sessions: [row], hasOlder: false });
    expect(views.has(id)).toBe(false);
    expect(shell.activeDraft).toBe('Another draft');
    expect(shell.messagesFor(id)).toEqual([]);
    await shell.selectSession(id);
    expect(shell.messagesFor(id).map((message) => message.text)).toEqual(['First', 'Canonical']);
    expect(shell.messagesFor(id)[1]?.status).toBe('stopped');
    shell.setDraft(id, 'After stop');
    source.sendMessage.mockResolvedValueOnce({ text: 'Next' });
    await shell.send();
    expect(source.sendMessage.mock.calls[1]?.[7]?.create).toBe(false);
    expect(shell.activeSessionMessages.map((message) => message.text)).toEqual([
      'First',
      'Canonical',
      'After stop',
      'Next',
    ]);
  });

  test('a live stopped commit before the cancellation acknowledgement holds the slot until the source accepts a follow-up', async () => {
    const { shell, source, views, publish } = history();
    await shell.loadSessions();
    const task = promises.withResolvers<WorkspaceReply>();
    source.sendMessage.mockReturnValueOnce(task.promise);
    const id = shell.newSession();
    shell.setDraft(id, 'First');
    const sending = shell.send();
    const args = source.sendMessage.mock.calls[0]!;
    stream(args);
    shell.stop();
    shell.setDraft(id, 'After stop');
    const row = summary(id);
    publish({ sessions: [row], hasOlder: false });
    views.get(id)?.(transcript(row, turnRows(args, true)));
    expect(shell.canSend).toBe(false);
    expect(shell.activePendingMessage).toBeNull();
    task.reject(new WorkspaceSendError('cancelled', 'stopped'));
    await sending;
    expect(shell.canSend).toBe(true);
    source.sendMessage.mockResolvedValueOnce({ text: 'Next' });
    await shell.send();
    expect(source.sendMessage.mock.calls[1]?.[7]?.create).toBe(false);
    expect(shell.activeSessionMessages.map((message) => message.text)).toEqual([
      'First',
      'Canonical',
      'After stop',
      'Next',
    ]);
  });
  test('keeps routes distinct across shells and messages distinct at the same clock tick without Web Crypto', () => {
    vi.stubGlobal('crypto', undefined);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1234);
    try {
      const a = history().shell.newSession();
      const b = history().shell.newSession();
      expect(a).not.toBe(b);
      expect(a).toMatch(/^[a-z0-9-]+$/);
      expect(chatId('message')).not.toBe(chatId('message'));
    } finally {
      clock.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  test('uses fresh identities for independent sends, but stable ids for uncertain retries and preserves newer drafts', async () => {
    const { shell, source } = history();
    const id = shell.newSession();
    const other = history().shell.newSession();
    shell.setDraft(id, 'Uncertain');
    source.sendMessage.mockRejectedValueOnce(unavailable);
    await shell.send();
    const firstTurn = source.sendMessage.mock.calls[0]![7]!;
    const retry = promises.withResolvers<WorkspaceReply>();
    source.sendMessage.mockReturnValueOnce(retry.promise);
    const sending = shell.retry();
    expect(source.sendMessage.mock.calls[1]![7]).toEqual(firstTurn);
    shell.setDraft(id, 'Another draft');
    retry.reject(unavailable);
    await sending;
    source.sendMessage.mockRejectedValueOnce(unavailable);
    await shell.retry();
    expect(source.sendMessage.mock.calls[2]![7]).toEqual(firstTurn);
    expect(shell.activeDraft).toBe('Another draft');
    source.sendMessage.mockRejectedValueOnce(unavailable);
    await shell.send();
    const secondTurn = source.sendMessage.mock.calls[3]![7]!;
    const ids = [
      id,
      other,
      firstTurn.learnerMessageId,
      firstTurn.assistantMessageId,
      secondTurn.learnerMessageId,
      secondTurn.assistantMessageId,
      chatId('turn'),
    ];
    expect(new Set(ids).size).toBe(ids.length);
    for (const value of ids) expect(value).toMatch(/^[a-z0-9-]+$/);
  });

  test('reasoning-only Stop creates no history, and disposal detaches rather than stopping', async () => {
    const { shell, source } = history();
    await shell.loadSessions();
    const id = shell.newSession();
    shell.setDraft(id, 'Early');
    const task = promises.withResolvers<WorkspaceReply>();
    source.sendMessage.mockReturnValueOnce(task.promise);
    const sending = shell.send();
    stream(source.sendMessage.mock.calls[0]!, '');
    shell.stop();
    task.reject(new WorkspaceSendError('cancelled', 'cancelled'));
    await sending;
    expect(shell.activeSessionMessages).toEqual([]);
    expect(shell.isSavedSession(id)).toBe(false);
    shell.setDraft(id, 'Try again');
    const next = promises.withResolvers<WorkspaceReply>();
    source.sendMessage.mockReturnValueOnce(next.promise);
    const pending = shell.send();
    const args = source.sendMessage.mock.calls[1]!;
    expect(args[7]?.create).toBe(true);
    shell.dispose();
    expect(args[3].aborted).toBe(true);
    expect(args[3].reason).not.toBe('stop');
    next.resolve({ text: 'Detached' });
    await pending;
    expect(shell.messagesFor(id)).toEqual([]);
  });
});
