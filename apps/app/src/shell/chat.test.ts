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
} from './workspace-source.js';

// The UI barrel pulls React Native surfaces; pure shell helpers are enough here.
vi.mock('@ophinion/ui', async () => {
  const registry = await import('../../../../packages/ui/src/components/ui/shell/registry');
  const safeReason = await import('../../../../packages/ui/src/components/ui/shell/safe-reason');
  const attachmentUri =
    await import('../../../../packages/ui/src/components/ui/shell/composer-attachment-uri');
  return { ...registry, ...safeReason, ...attachmentUri };
});

interface Submission {
  readonly id: string;
  readonly text: string;
  readonly selection: ModelSelection;
  readonly signal: AbortSignal;
  readonly attachments?: readonly ComposerAttachment[];
  readonly history?: readonly ShellMessage[];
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
  ): Promise<WorkspaceReply | void> {
    this.sent.push({
      id,
      text,
      selection,
      signal,
      ...(attachments !== undefined ? { attachments } : {}),
      ...(history !== undefined ? { history } : {}),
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
