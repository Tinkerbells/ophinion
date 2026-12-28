// New file (not derived from Paseo): tests for shell chat transcript appending and safe failures.

import { describe, expect, test, vi } from 'vitest';
import type {
  ComposerAttachment,
  ModelOption,
  ModelSelection,
  ShellMessage,
  ShellSessionSummary,
} from '@ophinion/ui';
import { SHELL_SEND_ERROR, ShellModel } from './model.js';
import {
  WORKSPACE_BUDGET_REASON,
  WORKSPACE_GRANT_REASON,
  WORKSPACE_PROVIDER_REASON,
  WORKSPACE_ROUTE_REASON,
  WORKSPACE_TIMEOUT_REASON,
  WorkspaceSendError,
  type WorkspaceReply,
  type WorkspaceSession,
  type WorkspaceSource,
  type WorkspaceTurnObserver,
  type WorkspaceTurnUpdate,
} from './workspace-source.js';

// The UI barrel pulls React Native surfaces; pure shell helpers are enough here.
vi.mock('@ophinion/ui', async () => {
  const registry = await import('../../../../packages/ui/src/components/ui/shell/registry');
  const safeReason = await import('../../../../packages/ui/src/components/ui/shell/safe-reason');
  const attachmentUri =
    await import('../../../../packages/ui/src/components/ui/shell/composer-attachment-uri');
  const slashCommands =
    await import('../../../../packages/ui/src/components/ui/shell/slash-commands');
  return { ...registry, ...safeReason, ...attachmentUri, ...slashCommands };
});

interface Submission {
  readonly id: string;
  readonly text: string;
  readonly selection: ModelSelection;
  readonly signal: AbortSignal;
  readonly attachments?: readonly ComposerAttachment[];
  readonly history?: readonly ShellMessage[];
  readonly observer?: WorkspaceTurnObserver;
}

interface ManualFrames {
  readonly schedule: (callback: () => void) => () => void;
  flushAll(): void;
  readonly pending: number;
  readonly cancelled: number;
}

function manualFrames(): ManualFrames {
  let nextId = 1;
  let cancelled = 0;
  const frames = new Map<number, () => void>();
  return {
    schedule: (callback) => {
      const id = nextId++;
      frames.set(id, callback);
      return () => {
        if (frames.delete(id)) cancelled += 1;
      };
    },
    flushAll: () => {
      for (const [id, callback] of Array.from(frames.entries())) {
        if (!frames.delete(id)) continue;
        callback();
      }
    },
    get pending() {
      return frames.size;
    },
    get cancelled() {
      return cancelled;
    },
  };
}

function turnUpdate(overrides: Partial<WorkspaceTurnUpdate> = {}): WorkspaceTurnUpdate {
  return {
    attempt: 1,
    segment: 1,
    seq: 1,
    text: '',
    reasoning: '',
    truncated: false,
    ...overrides,
  };
}

class ReplySource implements WorkspaceSource {
  readonly sent: Submission[] = [];
  reply: string | null = 'Assistant reply';
  fail: unknown = null;
  hold = false;
  private readonly pending: Array<{
    readonly resolve: (reply: WorkspaceReply | void) => void;
    readonly reject: (error: unknown) => void;
  }> = [];

  listSessions(): Promise<readonly ShellSessionSummary[]> {
    return Promise.resolve([]);
  }

  loadSession(id: string): Promise<WorkspaceSession> {
    return Promise.reject(new Error(`not stored: ${id}`));
  }

  sendMessage(
    id: string,
    text: string,
    selection: ModelSelection,
    signal: AbortSignal,
    attachments?: readonly ComposerAttachment[],
    history?: readonly ShellMessage[],
    observer?: WorkspaceTurnObserver,
  ): Promise<WorkspaceReply | void> {
    this.sent.push({
      id,
      text,
      selection,
      signal,
      ...(attachments !== undefined ? { attachments } : {}),
      ...(history !== undefined ? { history } : {}),
      ...(observer !== undefined ? { observer } : {}),
    });
    if (this.fail !== null) return Promise.reject(this.fail);
    if (!this.hold) {
      return Promise.resolve(this.reply === null ? undefined : { text: this.reply });
    }
    return new Promise<WorkspaceReply | void>((resolve, reject) => {
      this.pending.push({ resolve, reject });
    });
  }

  resolveNext(reply: string | null = this.reply): void {
    const pending = this.pending.shift();
    if (pending === undefined) throw new Error('Expected a pending reply');
    pending.resolve(reply === null ? undefined : { text: reply });
  }

  rejectNext(error: unknown): void {
    const pending = this.pending.shift();
    if (pending === undefined) throw new Error('Expected a pending reply');
    pending.reject(error);
  }
}

const MODEL_A: ModelOption = { id: 'provider-a/model-a', label: 'Model A', status: 'ready' };
const MODEL_B: ModelOption = { id: 'provider-b/model-b', label: 'Model B', status: 'ready' };
const ATTACHMENT: ComposerAttachment = {
  id: 'att-1',
  name: 'notes.txt',
  uri: 'file:///notes.txt',
  mimeType: 'text/plain',
  size: 12,
};

describe('ShellModel chat turns', () => {
  test('appends the learner message and assistant reply in order on the first turn', async () => {
    const source = new ReplySource();
    const shell = new ShellModel(source);
    shell.updateModelCatalog([MODEL_A]);
    const session = shell.newSession();
    shell.setDraft(session, 'Explain spacing');

    await shell.send();

    expect(source.sent).toHaveLength(1);
    expect(source.sent[0]).toMatchObject({
      id: session,
      text: 'Explain spacing',
      selection: { modelId: MODEL_A.id },
      history: [],
    });
    expect(shell.messagesFor(session).map((message) => [message.role, message.text])).toEqual([
      ['learner', 'Explain spacing'],
      ['assistant', 'Assistant reply'],
    ]);
    expect(shell.draftFor(session)).toBe('');
    expect(shell.activeSendError).toBeNull();
    expect(shell.activeBusy).toBe(false);
  });

  test('shows the pending learner turn while replying and reuses it when the reply arrives', async () => {
    const source = new ReplySource();
    source.hold = true;
    const shell = new ShellModel(source);
    shell.updateModelCatalog([MODEL_A]);
    const session = shell.newSession();
    shell.setDraft(session, 'Explain spacing');
    shell.setAttachments(session, [ATTACHMENT]);

    const sending = shell.send();
    const pending = shell.activePendingMessage;

    expect(shell.activeBusy).toBe(true);
    expect(shell.messagesFor(session)).toEqual([]);
    expect(pending).toMatchObject({
      role: 'learner',
      text: 'Explain spacing',
      attachments: [ATTACHMENT],
    });
    expect(shell.pendingMessageFor(session)).toBe(pending);

    source.resolveNext('Reply');
    await sending;

    expect(shell.activePendingMessage).toBeNull();
    expect(shell.activeBusy).toBe(false);
    expect(shell.messagesFor(session).map((message) => [message.role, message.text])).toEqual([
      ['learner', 'Explain spacing'],
      ['assistant', 'Reply'],
    ]);
    expect(shell.messagesFor(session)[0]).toEqual(pending);
  });

  test('scopes the pending learner turn to its session while another session is active', async () => {
    const source = new ReplySource();
    source.hold = true;
    const shell = new ShellModel(source);
    shell.updateModelCatalog([MODEL_A]);
    const first = shell.newSession();
    shell.setDraft(first, 'First question');
    const sending = shell.send();
    const pending = shell.activePendingMessage;

    const second = shell.newSession();
    expect(shell.activePendingMessage).toBeNull();
    expect(shell.pendingMessageFor(first)).toBe(pending);

    await shell.selectSession(first);
    expect(shell.activePendingMessage).toBe(pending);
    source.resolveNext('First reply');
    await sending;

    expect(shell.activePendingMessage).toBeNull();
    expect(shell.messagesFor(first).map((message) => message.text)).toEqual([
      'First question',
      'First reply',
    ]);
    expect(shell.messagesFor(second)).toEqual([]);
  });

  test('clears the pending learner turn on stop, failure and dispose', async () => {
    const stopSource = new ReplySource();
    stopSource.hold = true;
    const stopped = new ShellModel(stopSource);
    stopped.updateModelCatalog([MODEL_A]);
    const stopSession = stopped.newSession();
    stopped.setDraft(stopSession, 'Stop me');
    const stopping = stopped.send();
    expect(stopped.activePendingMessage?.text).toBe('Stop me');
    stopped.stop(stopSession);
    expect(stopped.activePendingMessage).toBeNull();
    stopSource.resolveNext('Late reply');
    await stopping;
    expect(stopped.messagesFor(stopSession)).toEqual([]);
    expect(stopped.activeBusy).toBe(false);

    const failSource = new ReplySource();
    failSource.hold = true;
    const failed = new ShellModel(failSource);
    failed.updateModelCatalog([MODEL_A]);
    const failSession = failed.newSession();
    failed.setDraft(failSession, 'Fail me');
    const failing = failed.send();
    expect(failed.activePendingMessage?.text).toBe('Fail me');
    failSource.rejectNext(new WorkspaceSendError('provider', WORKSPACE_PROVIDER_REASON));
    await failing;
    expect(failed.activePendingMessage).toBeNull();
    expect(failed.draftFor(failSession)).toBe('Fail me');
    expect(failed.messagesFor(failSession)).toEqual([]);
    expect(failed.activeBusy).toBe(false);

    const disposeSource = new ReplySource();
    disposeSource.hold = true;
    const disposed = new ShellModel(disposeSource);
    disposed.updateModelCatalog([MODEL_A]);
    const disposeSession = disposed.newSession();
    disposed.setDraft(disposeSession, 'Dispose me');
    const disposing = disposed.send();
    expect(disposed.activePendingMessage?.text).toBe('Dispose me');
    disposed.dispose();
    expect(disposed.activePendingMessage).toBeNull();
    disposeSource.resolveNext('Late reply');
    await disposing;
    expect(disposed.messagesFor(disposeSession)).toEqual([]);
    expect(disposed.activeBusy).toBe(false);
  });

  test('clears the pending learner turn when a source completes without a reply', async () => {
    const source = new ReplySource();
    source.reply = null;
    const shell = new ShellModel(source);
    shell.updateModelCatalog([MODEL_A]);
    const session = shell.newSession();
    shell.setDraft(session, 'No reply');
    await shell.send();

    expect(shell.activePendingMessage).toBeNull();
    expect(shell.messagesFor(session)).toEqual([]);
    expect(shell.activeBusy).toBe(false);
  });

  test('passes prior conversation history and keeps multi-turn order', async () => {
    const source = new ReplySource();
    const shell = new ShellModel(source);
    shell.updateModelCatalog([MODEL_A]);
    const session = shell.newSession();
    shell.setDraft(session, 'First question');
    await shell.send();
    shell.setDraft(session, 'Second question');
    source.reply = 'Second answer';

    await shell.send();

    expect(source.sent).toHaveLength(2);
    expect(source.sent[1]?.history?.map((message) => [message.role, message.text])).toEqual([
      ['learner', 'First question'],
      ['assistant', 'Assistant reply'],
    ]);
    expect(shell.messagesFor(session).map((message) => [message.role, message.text])).toEqual([
      ['learner', 'First question'],
      ['assistant', 'Assistant reply'],
      ['learner', 'Second question'],
      ['assistant', 'Second answer'],
    ]);
  });

  test('uses each session model selection independently', async () => {
    const source = new ReplySource();
    const shell = new ShellModel(source);
    shell.updateModelCatalog([MODEL_A, MODEL_B]);
    const first = shell.newSession();
    shell.selectModel(first, { modelId: MODEL_A.id });
    shell.setDraft(first, 'Question A');
    await shell.send();
    const second = shell.newSession();
    shell.selectModel(second, { modelId: MODEL_B.id });
    shell.setDraft(second, 'Question B');
    await shell.send();

    expect(source.sent.map((item) => [item.id, item.selection.modelId])).toEqual([
      [first, MODEL_A.id],
      [second, MODEL_B.id],
    ]);
  });

  test('blocks duplicate submit while a turn is active', async () => {
    const source = new ReplySource();
    source.hold = true;
    const shell = new ShellModel(source);
    shell.updateModelCatalog([MODEL_A]);
    const session = shell.newSession();
    shell.setDraft(session, 'Only once');

    const first = shell.send();
    const second = shell.send();
    expect(source.sent).toHaveLength(1);
    expect(shell.usableModel?.id).toBe(MODEL_A.id);

    source.resolveNext('Reply');
    await Promise.all([first, second]);
    expect(shell.messagesFor(session)).toHaveLength(2);
  });

  test('stop aborts the turn, preserves the next draft and ignores a late reply', async () => {
    const source = new ReplySource();
    source.hold = true;
    const shell = new ShellModel(source);
    shell.updateModelCatalog([MODEL_A]);
    const session = shell.newSession();
    shell.setDraft(session, 'Stop me');

    const pending = shell.send();
    shell.setDraft(session, 'Next draft');
    shell.stop(session);
    expect(source.sent[0]?.signal.aborted).toBe(true);
    source.resolveNext('Late reply');
    await pending;

    expect(shell.messagesFor(session)).toEqual([]);
    expect(shell.draftFor(session)).toBe('Next draft');
    expect(shell.isBusy(session)).toBe(false);
    expect(shell.activeSendError).toBeNull();
  });

  test('ignores a late rejection after stop', async () => {
    const source = new ReplySource();
    source.hold = true;
    const shell = new ShellModel(source);
    shell.updateModelCatalog([MODEL_A]);
    const session = shell.newSession();
    shell.setDraft(session, 'Stop then fail');
    const pending = shell.send();
    shell.setDraft(session, 'Next draft');
    shell.stop(session);
    source.rejectNext(new Error('late failure token=abc /home/secret'));
    await pending;

    expect(shell.messagesFor(session)).toEqual([]);
    expect(shell.activeSendError).toBeNull();
    expect(shell.draftFor(session)).toBe('Next draft');
  });

  test('retries a failed turn without duplicating the learner message', async () => {
    const source = new ReplySource();
    source.fail = new WorkspaceSendError('provider', WORKSPACE_PROVIDER_REASON);
    const shell = new ShellModel(source);
    shell.updateModelCatalog([MODEL_A]);
    const session = shell.newSession();
    shell.setDraft(session, 'Try again');
    await shell.send();

    expect(shell.messagesFor(session)).toEqual([]);
    expect(shell.activeSendError).toBe(WORKSPACE_PROVIDER_REASON);
    expect(shell.draftFor(session)).toBe('Try again');
    expect(shell.retryTargetFor(session)).toBe('draft');

    source.fail = null;
    await shell.retry(session);

    expect(source.sent).toHaveLength(2);
    expect(source.sent[1]?.text).toBe('Try again');
    expect(shell.messagesFor(session).map((message) => [message.role, message.text])).toEqual([
      ['learner', 'Try again'],
      ['assistant', 'Assistant reply'],
    ]);
    expect(shell.messagesFor(session).filter((message) => message.role === 'learner')).toHaveLength(
      1,
    );
    expect(shell.draftFor(session)).toBe('');
    expect(shell.retryTargetFor(session)).toBeNull();
  });

  test('surfaces only bounded safe reasons for provider, grant, route, timeout and budget errors', async () => {
    const cases: Array<[WorkspaceSendError, string]> = [
      [new WorkspaceSendError('provider', WORKSPACE_PROVIDER_REASON), WORKSPACE_PROVIDER_REASON],
      [new WorkspaceSendError('grant', WORKSPACE_GRANT_REASON), WORKSPACE_GRANT_REASON],
      [new WorkspaceSendError('route', WORKSPACE_ROUTE_REASON), WORKSPACE_ROUTE_REASON],
      [new WorkspaceSendError('timeout', WORKSPACE_TIMEOUT_REASON), WORKSPACE_TIMEOUT_REASON],
      [new WorkspaceSendError('budget', WORKSPACE_BUDGET_REASON), WORKSPACE_BUDGET_REASON],
    ];
    for (const [error, reason] of cases) {
      const source = new ReplySource();
      source.fail = error;
      const shell = new ShellModel(source);
      shell.updateModelCatalog([MODEL_A]);
      const session = shell.newSession();
      shell.setDraft(session, 'Question');
      await shell.send();
      expect(shell.activeSendError).toBe(reason);
      expect(shell.messagesFor(session)).toEqual([]);
      expect(shell.draftFor(session)).toBe('Question');
    }

    const source = new ReplySource();
    source.fail = new Error('raw failure token=abc /home/secret');
    const shell = new ShellModel(source);
    shell.updateModelCatalog([MODEL_A]);
    const session = shell.newSession();
    shell.setDraft(session, 'Question');
    await shell.send();
    expect(shell.activeSendError).toBe(SHELL_SEND_ERROR);
    expect(shell.activeSendError).not.toContain('token');
    expect(shell.activeSendError).not.toContain('/home');
  });

  test('retries a retained failure with the captured model selection after selection changes', async () => {
    const source = new ReplySource();
    source.hold = true;
    const shell = new ShellModel(source);
    shell.updateModelCatalog([MODEL_A, MODEL_B]);
    const session = shell.newSession();
    shell.selectModel(session, { modelId: MODEL_A.id });
    shell.setDraft(session, 'First question');
    const pending = shell.send();
    shell.setDraft(session, 'Next draft');
    source.rejectNext(new WorkspaceSendError('provider', WORKSPACE_PROVIDER_REASON));
    await pending;
    expect(shell.retryTargetFor(session)).toBe('previous');
    shell.selectModel(session, { modelId: MODEL_B.id });

    source.hold = false;
    await shell.retry(session);

    expect(source.sent).toHaveLength(2);
    expect(source.sent[1]?.selection).toEqual({ modelId: MODEL_A.id });
    expect(source.sent[1]?.text).toBe('First question');
    expect(shell.draftFor(session)).toBe('Next draft');
    expect(shell.messagesFor(session).map((message) => [message.role, message.text])).toEqual([
      ['learner', 'First question'],
      ['assistant', 'Assistant reply'],
    ]);
  });

  test('appends learner attachments with the successful turn', async () => {
    const source = new ReplySource();
    const shell = new ShellModel(source);
    shell.updateModelCatalog([MODEL_A]);
    const session = shell.newSession();
    shell.setDraft(session, 'With file');
    shell.setAttachments(session, [ATTACHMENT]);
    await shell.send();

    const messages = shell.messagesFor(session);
    expect(messages[0]?.role).toBe('learner');
    expect(messages[0]?.attachments).toEqual([ATTACHMENT]);
    expect(shell.attachmentsFor(session)).toEqual([]);
  });

  test('streams first content before completion, batches frames and replaces text on success', async () => {
    const source = new ReplySource();
    source.hold = true;
    const frames = manualFrames();
    const shell = new ShellModel(source, { scheduleFrame: frames.schedule });
    shell.updateModelCatalog([MODEL_A]);
    const session = shell.newSession();
    shell.setDraft(session, 'Explain spacing');

    const sending = shell.send();
    const observer = source.sent[0]?.observer;
    expect(observer).toBeDefined();
    observer?.onUpdate(turnUpdate({ seq: 1, text: 'Hel' }));
    expect(frames.pending).toBe(1);
    expect(shell.activeStreamingMessage).toBeNull();
    expect(shell.activeBusy).toBe(true);
    frames.flushAll();
    const first = shell.activeStreamingMessage;
    expect(first).toMatchObject({ role: 'assistant', text: 'Hel', status: 'streaming' });
    expect(first?.reasoning).toBeUndefined();
    expect(shell.activePendingMessage?.text).toBe('Explain spacing');

    observer?.onUpdate(turnUpdate({ seq: 2, text: 'Hello', reasoning: 'Plan' }));
    observer?.onUpdate(turnUpdate({ seq: 3, text: 'Hello!', reasoning: 'Plan more' }));
    expect(frames.pending).toBe(1);
    frames.flushAll();
    const second = shell.activeStreamingMessage;
    expect(second?.id).toBe(first?.id);
    expect(second).toMatchObject({
      text: 'Hello!',
      reasoning: 'Plan more',
      status: 'streaming',
    });
    expect(shell.isReasoningExpanded(second?.id ?? '')).toBe(true);

    observer?.onComplete?.(turnUpdate({ seq: 4, text: 'Authoritative', reasoning: 'Plan final' }));
    source.resolveNext('Authoritative');
    await sending;

    expect(shell.activeStreamingMessage).toBeNull();
    expect(shell.activePendingMessage).toBeNull();
    expect(shell.activeBusy).toBe(false);
    const messages = shell.messagesFor(session);
    expect(messages.map((message) => message.role)).toEqual(['learner', 'assistant']);
    expect(messages[1]).toMatchObject({
      id: first?.id,
      text: 'Authoritative',
      reasoning: 'Plan final',
      status: 'completed',
    });
    expect(messages[1]?.text).not.toContain('Plan');
  });

  test('ignores duplicate, late and out-of-order updates and resets on a new segment', async () => {
    const source = new ReplySource();
    source.hold = true;
    const frames = manualFrames();
    const shell = new ShellModel(source, { scheduleFrame: frames.schedule });
    shell.updateModelCatalog([MODEL_A]);
    const session = shell.newSession();
    shell.setDraft(session, 'Ordering');

    const sending = shell.send();
    const observer = source.sent[0]?.observer;
    observer?.onUpdate(turnUpdate({ seq: 2, text: 'B' }));
    frames.flushAll();
    const messageId = shell.activeStreamingMessage?.id;
    expect(shell.activeStreamingMessage?.text).toBe('B');

    observer?.onUpdate(turnUpdate({ seq: 2, text: 'duplicate' }));
    observer?.onUpdate(turnUpdate({ seq: 1, text: 'late' }));
    expect(frames.pending).toBe(0);
    expect(shell.activeStreamingMessage?.text).toBe('B');

    observer?.onUpdate(turnUpdate({ attempt: 1, segment: 2, seq: 3, text: 'Second' }));
    frames.flushAll();
    expect(shell.activeStreamingMessage).toMatchObject({
      id: messageId,
      text: 'Second',
      status: 'streaming',
    });
    expect(shell.activeStreamingMessage?.reasoning).toBeUndefined();

    observer?.onUpdate(turnUpdate({ attempt: 1, segment: 1, seq: 4, text: 'old segment' }));
    observer?.onUpdate(turnUpdate({ attempt: 0, segment: 0, seq: 9, text: 'old attempt' }));
    expect(frames.pending).toBe(0);

    source.resolveNext('Final');
    await sending;
    expect(shell.messagesFor(session)[1]).toMatchObject({
      id: messageId,
      text: 'Final',
      status: 'completed',
    });

    observer?.onUpdate(turnUpdate({ seq: 10, text: 'after completion' }));
    frames.flushAll();
    expect(shell.messagesFor(session)[1]?.text).toBe('Final');
    expect(shell.activeStreamingMessage).toBeNull();
  });

  test('keeps streaming assistant turns scoped to their session', async () => {
    const source = new ReplySource();
    source.hold = true;
    const frames = manualFrames();
    const shell = new ShellModel(source, { scheduleFrame: frames.schedule });
    shell.updateModelCatalog([MODEL_A]);
    const first = shell.newSession();
    shell.setDraft(first, 'First session');
    const sending = shell.send();
    const observer = source.sent[0]?.observer;
    observer?.onUpdate(turnUpdate({ seq: 1, text: 'Partial' }));
    frames.flushAll();
    expect(shell.activeStreamingMessage?.text).toBe('Partial');

    const second = shell.newSession();
    expect(shell.activeStreamingMessage).toBeNull();
    expect(shell.streamingMessageFor(second)).toBeNull();
    expect(shell.streamingMessageFor(first)?.text).toBe('Partial');

    await shell.selectSession(first);
    expect(shell.activeStreamingMessage?.text).toBe('Partial');
    const third = shell.newSession();
    observer?.onUpdate(turnUpdate({ seq: 2, text: 'Partial more' }));
    frames.flushAll();
    expect(shell.streamingMessageFor(third)).toBeNull();
    expect(shell.streamingMessageFor(first)?.text).toBe('Partial more');

    source.resolveNext('Final');
    await sending;
    expect(shell.messagesFor(first).map((message) => message.text)).toEqual([
      'First session',
      'Final',
    ]);
    expect(shell.messagesFor(second)).toEqual([]);
    expect(shell.messagesFor(third)).toEqual([]);
  });

  test('Stop keeps the shown partial marked stopped and excludes it from later history', async () => {
    const source = new ReplySource();
    source.hold = true;
    const frames = manualFrames();
    const shell = new ShellModel(source, { scheduleFrame: frames.schedule });
    shell.updateModelCatalog([MODEL_A]);
    const session = shell.newSession();
    shell.setDraft(session, 'Stop me');
    const sending = shell.send();
    const observer = source.sent[0]?.observer;
    observer?.onUpdate(turnUpdate({ seq: 1, text: 'Partial', reasoning: 'Why' }));
    frames.flushAll();
    expect(shell.activeStreamingMessage).toMatchObject({
      text: 'Partial',
      reasoning: 'Why',
      status: 'streaming',
    });

    shell.setDraft(session, 'Next draft');
    shell.stop(session);
    expect(shell.activeStreamingMessage).toBeNull();
    expect(shell.activeBusy).toBe(false);
    expect(shell.draftFor(session)).toBe('Next draft');
    const stoppedMessages = shell.messagesFor(session);
    expect(stoppedMessages.map((message) => [message.role, message.text, message.status])).toEqual([
      ['learner', 'Stop me', undefined],
      ['assistant', 'Partial', 'stopped'],
    ]);
    expect(stoppedMessages[1]?.reasoning).toBe('Why');

    observer?.onUpdate(turnUpdate({ seq: 2, text: 'Late' }));
    frames.flushAll();
    expect(shell.messagesFor(session)).toEqual(stoppedMessages);
    source.resolveNext('Late reply');
    await sending;
    expect(shell.messagesFor(session)).toEqual(stoppedMessages);

    shell.setDraft(session, 'Next question');
    source.reply = 'Completed answer';
    source.hold = false;
    await shell.send();
    expect(source.sent).toHaveLength(2);
    expect(source.sent[1]?.history).toEqual([
      { id: stoppedMessages[0]?.id, role: 'learner', text: 'Stop me' },
    ]);
    expect(shell.messagesFor(session).map((message) => [message.role, message.text])).toEqual([
      ['learner', 'Stop me'],
      ['assistant', 'Partial'],
      ['learner', 'Next question'],
      ['assistant', 'Completed answer'],
    ]);
  });

  test('Stop before any content appends no assistant reply and ignores late updates', async () => {
    const source = new ReplySource();
    source.hold = true;
    const frames = manualFrames();
    const shell = new ShellModel(source, { scheduleFrame: frames.schedule });
    shell.updateModelCatalog([MODEL_A]);
    const session = shell.newSession();
    shell.setDraft(session, 'Stop early');
    const sending = shell.send();
    const observer = source.sent[0]?.observer;
    shell.stop(session);
    observer?.onUpdate(turnUpdate({ seq: 1, text: 'Late' }));
    frames.flushAll();
    expect(shell.messagesFor(session)).toEqual([]);
    expect(shell.activeStreamingMessage).toBeNull();
    source.resolveNext('Late reply');
    await sending;
    expect(shell.messagesFor(session)).toEqual([]);
    expect(shell.activeSendError).toBeNull();
    expect(shell.draftFor(session)).toBe('');
  });

  test('stopping a retained retry after partial content settles the turn without offering retry', async () => {
    const source = new ReplySource();
    source.hold = true;
    const frames = manualFrames();
    const shell = new ShellModel(source, { scheduleFrame: frames.schedule });
    shell.updateModelCatalog([MODEL_A]);
    const session = shell.newSession();
    shell.setDraft(session, 'Original question');
    const first = shell.send();
    shell.setDraft(session, 'Next draft');
    source.rejectNext(new WorkspaceSendError('provider', WORKSPACE_PROVIDER_REASON));
    await first;
    expect(shell.retryTargetFor(session)).toBe('previous');
    expect(shell.draftFor(session)).toBe('Next draft');

    const retrying = shell.retry(session);
    const observer = source.sent[1]?.observer;
    observer?.onUpdate(turnUpdate({ seq: 1, text: 'Retry partial', reasoning: 'Retry thought' }));
    frames.flushAll();
    shell.stop(session);
    source.resolveNext('Late retry reply');
    await retrying;

    expect(shell.activeStreamingMessage).toBeNull();
    expect(shell.activeBusy).toBe(false);
    expect(shell.retryTargetFor(session)).toBeNull();
    expect(shell.activeSendError).toBeNull();
    expect(shell.draftFor(session)).toBe('Next draft');
    const stopped = shell.messagesFor(session);
    expect(stopped.map((message) => [message.role, message.text, message.status])).toEqual([
      ['learner', 'Original question', undefined],
      ['assistant', 'Retry partial', 'stopped'],
    ]);
    expect(stopped.filter((message) => message.role === 'learner')).toHaveLength(1);

    source.hold = false;
    source.reply = 'Fresh answer';
    shell.setDraft(session, 'Fresh question');
    await shell.send();
    expect(shell.messagesFor(session).map((message) => [message.role, message.text])).toEqual([
      ['learner', 'Original question'],
      ['assistant', 'Retry partial'],
      ['learner', 'Fresh question'],
      ['assistant', 'Fresh answer'],
    ]);
    expect(source.sent[2]?.history).toEqual([
      { id: stopped[0]?.id, role: 'learner', text: 'Original question' },
    ]);
    expect(
      shell.messagesFor(session).filter((message) => message.text === 'Original question'),
    ).toHaveLength(1);
  });

  test('failure removes the streaming partial, restores the draft and retries cleanly', async () => {
    const source = new ReplySource();
    source.hold = true;
    const frames = manualFrames();
    const shell = new ShellModel(source, { scheduleFrame: frames.schedule });
    shell.updateModelCatalog([MODEL_A]);
    const session = shell.newSession();
    shell.setDraft(session, 'Fail me');
    const failing = shell.send();
    const observer = source.sent[0]?.observer;
    observer?.onUpdate(turnUpdate({ seq: 1, text: 'Partial', reasoning: 'Why' }));
    frames.flushAll();
    expect(shell.activeStreamingMessage).not.toBeNull();

    source.rejectNext(new WorkspaceSendError('provider', WORKSPACE_PROVIDER_REASON));
    await failing;
    expect(shell.activeStreamingMessage).toBeNull();
    expect(shell.messagesFor(session)).toEqual([]);
    expect(shell.activeSendError).toBe(WORKSPACE_PROVIDER_REASON);
    expect(shell.draftFor(session)).toBe('Fail me');

    observer?.onUpdate(turnUpdate({ seq: 2, text: 'Late' }));
    frames.flushAll();
    expect(shell.activeStreamingMessage).toBeNull();

    source.reply = 'Recovered';
    source.hold = false;
    await shell.retry(session);
    expect(shell.messagesFor(session).map((message) => [message.role, message.text])).toEqual([
      ['learner', 'Fail me'],
      ['assistant', 'Recovered'],
    ]);
  });

  test('retains completed reasoning separately, strips it from history and tracks expansion', async () => {
    const source = new ReplySource();
    source.hold = true;
    const frames = manualFrames();
    const shell = new ShellModel(source, { scheduleFrame: frames.schedule });
    shell.updateModelCatalog([MODEL_A]);
    const session = shell.newSession();
    shell.setDraft(session, 'First');
    const sending = shell.send();
    const observer = source.sent[0]?.observer;
    observer?.onUpdate(turnUpdate({ seq: 1, text: '', reasoning: 'Thought' }));
    frames.flushAll();
    const messageId = shell.activeStreamingMessage?.id ?? '';
    expect(messageId.length).toBeGreaterThan(0);
    expect(shell.isReasoningExpanded(messageId)).toBe(true);
    shell.toggleReasoningExpanded(messageId);
    expect(shell.isReasoningExpanded(messageId)).toBe(false);
    shell.toggleReasoningExpanded(messageId);
    expect(shell.isReasoningExpanded(messageId)).toBe(true);

    source.resolveNext('Answer');
    await sending;
    const assistant = shell.messagesFor(session)[1];
    expect(assistant).toMatchObject({
      id: messageId,
      text: 'Answer',
      reasoning: 'Thought',
      status: 'completed',
    });
    expect(shell.isReasoningExpanded(messageId)).toBe(true);

    shell.setDraft(session, 'Second');
    source.reply = 'Second answer';
    const secondSending = shell.send();
    const secondObserver = source.sent[1]?.observer;
    secondObserver?.onUpdate(turnUpdate({ seq: 1, text: 'Working' }));
    frames.flushAll();
    const secondId = shell.activeStreamingMessage?.id ?? '';
    expect(shell.isReasoningExpanded(secondId)).toBe(true);
    source.resolveNext('Second answer');
    await secondSending;
    expect(shell.isReasoningExpanded(secondId)).toBe(false);

    shell.setDraft(session, 'Third');
    source.reply = 'Third answer';
    source.hold = false;
    await shell.send();
    const history = source.sent[2]?.history ?? [];
    expect(history.some((message) => 'reasoning' in message)).toBe(false);
    expect(
      history.filter((message) => message.role === 'assistant').map((message) => message.text),
    ).toEqual(['Answer', 'Second answer']);
  });

  test('keeps reasoning activity monotonic across answer text and interleaved updates', async () => {
    const source = new ReplySource();
    source.hold = true;
    const frames = manualFrames();
    const shell = new ShellModel(source, { scheduleFrame: frames.schedule });
    shell.updateModelCatalog([MODEL_A]);
    const session = shell.newSession();
    shell.setDraft(session, 'Reasoning order');
    const sending = shell.send();
    const observer = source.sent[0]?.observer;

    observer?.onUpdate(turnUpdate({ seq: 1, text: '', reasoning: 'Thought' }));
    frames.flushAll();
    const messageId = shell.activeStreamingMessage?.id ?? '';
    expect(shell.activeStreamingMessage?.reasoningActive).toBe(true);
    expect(shell.isReasoningExpanded(messageId)).toBe(true);

    observer?.onUpdate(turnUpdate({ seq: 2, text: 'Answer starts', reasoning: 'Thought' }));
    frames.flushAll();
    expect(shell.activeStreamingMessage?.reasoningActive).toBeUndefined();
    expect(shell.isReasoningExpanded(messageId)).toBe(true);

    observer?.onUpdate(turnUpdate({ seq: 3, text: '', reasoning: 'Thought later' }));
    frames.flushAll();
    expect(shell.activeStreamingMessage?.reasoningActive).toBeUndefined();
    expect(shell.activeStreamingMessage?.reasoning).toBe('Thought later');

    source.resolveNext('Final answer');
    await sending;
    expect(shell.isReasoningExpanded(messageId)).toBe(false);
    expect(shell.messagesFor(session)[1]).toMatchObject({
      id: messageId,
      text: 'Final answer',
      reasoning: 'Thought later',
      status: 'completed',
    });
    expect(shell.messagesFor(session)[1]?.reasoningActive).toBeUndefined();
  });

  test('preserves transcripts and drafts across session switches without persistence', async () => {
    const source = new ReplySource();
    const shell = new ShellModel(source);
    shell.updateModelCatalog([MODEL_A]);
    const first = shell.newSession();
    shell.setDraft(first, 'First session');
    await shell.send();
    const second = shell.newSession();
    shell.setDraft(second, 'Second draft');

    shell.selectSession(first);
    expect(shell.messagesFor(first).map((message) => message.text)).toEqual([
      'First session',
      'Assistant reply',
    ]);
    expect(shell.draftFor(first)).toBe('');
    shell.selectSession(second);
    expect(shell.draftFor(second)).toBe('Second draft');
    expect(shell.messagesFor(second)).toEqual([]);

    const reloaded = new ShellModel(source);
    await reloaded.loadSessions();
    expect(reloaded.sessions).toEqual([]);
    expect(reloaded.messagesFor(first)).toEqual([]);
  });
});
