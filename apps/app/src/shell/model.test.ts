// New file (not derived from Paseo): tests for the app-local shell model and workspace source.

import { describe, expect, test, vi } from 'vitest';
import type {
  ComposerAttachment,
  ModelOption,
  ModelSelection,
  ShellDestination,
  ShellSessionSummary,
} from '@ophinion/ui';
import {
  SHELL_EMPTY_DRAFT_REASON,
  SHELL_MODEL_NOT_CONFIGURED_REASON,
  SHELL_MODEL_UNAVAILABLE_REASON,
  SHELL_NO_MODEL_REASON,
  SHELL_NO_USABLE_MODEL_REASON,
  SHELL_SEND_ERROR,
  SHELL_SESSIONS_ERROR,
  ShellModel,
} from './model.js';
import {
  UNAVAILABLE_WORKSPACE_REASON,
  UnavailableWorkspaceSource,
  type WorkspaceSession,
  type WorkspaceSource,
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
}

class FakeSource implements WorkspaceSource {
  sessions: readonly ShellSessionSummary[] = [];
  session: WorkspaceSession = { id: 'remote-1', title: 'Remote', messages: [] };
  sent: Submission[] = [];
  failSessions = false;
  failSession = false;
  failSend = false;
  holdSend = false;
  failureText = 'ECONNREFUSED /home/secret token=abc';
  private readonly pendingRejects: ((error: Error) => void)[] = [];

  rejectPending(): void {
    const rejects = this.pendingRejects.splice(0);
    for (const reject of rejects) reject(new Error(this.failureText));
  }

  listSessions(): Promise<readonly ShellSessionSummary[]> {
    if (this.failSessions) return Promise.reject(new Error(this.failureText));
    return Promise.resolve(this.sessions);
  }

  loadSession(id: string): Promise<WorkspaceSession> {
    if (this.failSession) return Promise.reject(new Error(this.failureText));
    return Promise.resolve({ ...this.session, id });
  }

  sendMessage(
    id: string,
    text: string,
    selection: ModelSelection,
    signal: AbortSignal,
    attachments?: readonly ComposerAttachment[],
  ): Promise<void> {
    this.sent.push({ id, text, selection, signal, attachments });
    if (this.failSend) return Promise.reject(new Error(this.failureText));
    if (!this.holdSend) return Promise.resolve();
    return new Promise((_resolve, reject) => {
      this.pendingRejects.push(reject);
      signal.addEventListener('abort', () => reject(new Error('aborted')));
    });
  }
}

class ManualSource implements WorkspaceSource {
  readonly sent: Submission[] = [];
  readonly pending: {
    readonly resolve: () => void;
    readonly reject: (error: Error) => void;
    readonly signal: AbortSignal;
  }[] = [];

  listSessions(): Promise<readonly ShellSessionSummary[]> {
    return Promise.resolve([]);
  }

  loadSession(id: string): Promise<WorkspaceSession> {
    return Promise.resolve({ id, title: 'Manual', messages: [] });
  }

  sendMessage(
    id: string,
    text: string,
    selection: ModelSelection,
    signal: AbortSignal,
    attachments?: readonly ComposerAttachment[],
  ): Promise<void> {
    this.sent.push({ id, text, selection, signal, attachments });
    return new Promise((resolve, reject) => {
      this.pending.push({
        resolve: () => resolve(),
        reject: (error) => reject(error),
        signal,
      });
    });
  }
}

const READY_MODEL: ModelOption = {
  id: 'model-a',
  label: 'Model A',
  status: 'ready',
  reasoningLevels: ['low', 'high'],
};
const SECOND_MODEL: ModelOption = { id: 'model-b', label: 'Model B', status: 'ready' };
const UNAVAILABLE_MODEL: ModelOption = {
  id: 'model-off',
  label: 'Model Off',
  status: 'unavailable',
  unavailableReason: 'unreachable',
};
const FIRST_ATTACHMENT: ComposerAttachment = {
  id: 'att-1',
  name: 'notes.txt',
  uri: 'file:///notes.txt',
  mimeType: 'text/plain',
  size: 512,
};
const SECOND_ATTACHMENT: ComposerAttachment = {
  id: 'att-2',
  name: 'diagram.png',
  uri: 'file:///diagram.png',
  mimeType: 'image/png',
  size: 2048,
};

function destination(id: string): ShellDestination {
  return { id, label: id, screen: id };
}

describe('ShellModel', () => {
  test('isolates drafts per session across selection', () => {
    const shell = new ShellModel();
    const first = shell.newSession();
    shell.setDraft(first, 'First draft');
    const second = shell.newSession();
    shell.setDraft(second, 'Second draft');

    shell.selectSession(first);
    expect(shell.activeDraft).toBe('First draft');
    shell.selectSession(second);
    expect(shell.activeDraft).toBe('Second draft');
    shell.setDraft(second, '');
    shell.selectSession(first);
    expect(shell.activeDraft).toBe('First draft');
    expect(shell.draftFor(second)).toBe('');
  });

  test('isolates per-session model selections from other sessions and defaults', () => {
    const shell = new ShellModel();
    shell.updateModelCatalog([READY_MODEL, SECOND_MODEL]);
    const first = shell.newSession();
    const second = shell.newSession();
    expect(shell.defaultModelSelection).toEqual({ modelId: 'model-a' });

    shell.selectModel(first, { modelId: 'model-b', reasoningLevel: 'high' });
    shell.selectModel(second, { modelId: 'model-a', reasoningLevel: 'low' });

    expect(shell.modelSelectionFor(first)).toEqual({ modelId: 'model-b' });
    expect(shell.modelSelectionFor(second)).toEqual({
      modelId: 'model-a',
      reasoningLevel: 'low',
    });
    expect(shell.defaultModelSelection).toEqual({ modelId: 'model-a' });
    shell.selectSession(first);
    expect(shell.usableModel?.id).toBe('model-b');
    shell.selectSession(second);
    expect(shell.usableModel?.id).toBe('model-a');
  });

  test('falls back through destination removal and clears context requests', () => {
    const shell = new ShellModel();
    shell.registerDestination(destination('a'));
    shell.registerDestination(destination('b'));
    shell.registerDestination(destination('c'));
    shell.selectDestination('b');
    shell.selectDestination('c');
    shell.requestContext();
    expect(shell.contextRequested).toBe(true);

    shell.removeDestination('c');
    expect(shell.selectedDestinationId).toBe('b');
    expect(shell.contextRequested).toBe(false);
    shell.removeDestination('b');
    expect(shell.selectedDestinationId).toBe('a');
    shell.removeDestination('a');
    expect(shell.selectedDestinationId).toBeNull();
    expect(shell.selectedDestination).toBeNull();
  });

  test('blocks sending with safe reasons for missing or unavailable models', async () => {
    const source = new FakeSource();
    const shell = new ShellModel(source);
    const session = shell.newSession();
    shell.setDraft(session, 'Hello');
    expect(shell.canSend).toBe(false);
    expect(shell.sendDisabledReason).toBe(SHELL_NO_MODEL_REASON);
    expect(shell.usableModel).toBeNull();

    shell.updateModelCatalog([UNAVAILABLE_MODEL]);
    shell.selectModel(session, { modelId: UNAVAILABLE_MODEL.id });
    expect(shell.canSend).toBe(false);
    expect(shell.sendDisabledReason).toBe('Provider is unreachable.');
    expect(shell.usableModel).toBeNull();

    shell.updateModelCatalog([
      { id: 'model-off-2', label: 'Off', status: 'unavailable' },
      READY_MODEL,
    ]);
    shell.selectModel(session, { modelId: 'model-off-2' });
    expect(shell.sendDisabledReason).toBe(SHELL_MODEL_UNAVAILABLE_REASON);
    shell.selectModel(session, { modelId: READY_MODEL.id });
    expect(shell.canSend).toBe(true);
    expect(shell.sendDisabledReason).toBeNull();
    expect(shell.usableModel?.id).toBe(READY_MODEL.id);

    shell.updateModelCatalog([
      {
        id: 'model-secret',
        label: 'Secret',
        status: 'unavailable',
        unavailableReason: 'Offline token=abc /home/secret',
      },
    ]);
    shell.selectModel(session, { modelId: 'model-secret' });
    const secretReason = shell.sendDisabledReason ?? '';
    expect(secretReason).not.toContain('token=abc');
    expect(secretReason).not.toContain('/home');
    expect(secretReason).toBe(SHELL_MODEL_UNAVAILABLE_REASON);
    await shell.send();
    expect(source.sent).toEqual([]);
    expect(shell.activeDraft).toBe('Hello');
  });

  test('dispatches once while busy, aborts on stop, and preserves the next draft', async () => {
    const source = new FakeSource();
    source.holdSend = true;
    const shell = new ShellModel(source);
    shell.updateModelCatalog([READY_MODEL]);
    const session = shell.newSession();
    shell.setDraft(session, 'First message');

    const first = shell.send();
    const duplicate = shell.send();
    expect(source.sent).toHaveLength(1);
    expect(shell.activeBusy).toBe(true);
    expect(shell.sidebarSessions[0]?.busy).toBe(true);
    expect(source.sent[0]?.selection).toEqual({ modelId: 'model-a', reasoningLevel: 'low' });
    expect(shell.sendDisabledReason).not.toBeNull();
    expect(shell.draftFor(session)).toBe('');

    shell.setDraft(session, 'Next draft');
    shell.stop();
    await Promise.all([first, duplicate]);

    expect(shell.activeBusy).toBe(false);
    expect(shell.draftFor(session)).toBe('Next draft');
    expect(source.sent[0]?.signal?.aborted).toBe(true);
    expect(shell.activeSendError).toBeNull();
  });

  test('stores safe failure copy without exposing source exception text', async () => {
    const source = new FakeSource();
    source.failSessions = true;
    source.failSession = true;
    source.failSend = true;
    const shell = new ShellModel(source);
    shell.updateModelCatalog([READY_MODEL]);
    await shell.loadSessions();
    expect(shell.sessionsError).toBe(SHELL_SESSIONS_ERROR);
    expect(shell.sessionsError).not.toContain('ECONNREFUSED');

    const session = shell.newSession();
    await shell.loadSession(session);
    expect(shell.activeSessionError).not.toBeNull();
    expect(shell.activeSessionError).not.toContain('/home/secret');

    shell.setDraft(session, 'Hello');
    await shell.send();
    expect(shell.activeSendError).toBe(SHELL_SEND_ERROR);
    expect(shell.activeSendError).not.toContain('token');
    expect(shell.draftFor(session)).toBe('Hello');
    source.failSend = false;
    shell.selectModel(session, { modelId: READY_MODEL.id, reasoningLevel: 'high' });
    await shell.send();
    expect(source.sent[1]).toMatchObject({
      id: session,
      text: 'Hello',
      selection: { modelId: 'model-a', reasoningLevel: 'high' },
    });
    expect(shell.activeSendError).toBeNull();
    expect(shell.activeDraft).toBe('');
  });

  test('starts goal-sourced /program from home and requires a goal for an empty command', async () => {
    const source = new FakeSource();
    const shell = new ShellModel(source);
    shell.updateModelCatalog([READY_MODEL, SECOND_MODEL]);
    shell.setHomeDraft('/program');
    await shell.send();
    expect(shell.sessions).toEqual([]);
    expect(shell.activeSessionId).toBeNull();
    expect(source.sent).toEqual([]);
    expect(shell.homeDraft).toBe('/program');
    expect(shell.homeCommandError).toContain('Describe the learning goal');

    shell.setHomeDraft('/program focus on interview fundamentals');
    expect(shell.homeCommandError).toBeNull();
    await shell.send();
    expect(shell.homeCommandError).toBeNull();
    expect(source.sent).toHaveLength(1);
    expect(source.sent[0]?.text).toBe('/program focus on interview fundamentals');
    expect(shell.activeSessionId).toBe('local-session-1');
    expect(shell.homeDraft).toBe('');

    const secondSource = new FakeSource();
    const secondShell = new ShellModel(secondSource);
    secondShell.updateModelCatalog([READY_MODEL, SECOND_MODEL]);
    secondShell.setHomeDraft('/program');
    await secondShell.send();
    expect(secondShell.homeCommandError).not.toBeNull();
    secondShell.selectHomeModel({ modelId: SECOND_MODEL.id });
    expect(secondShell.homeCommandError).toBeNull();
    secondShell.setHomeDraft('/program');
    await secondShell.send();
    expect(secondShell.homeCommandError).not.toBeNull();
    secondShell.setHomeDraft('/unknown topic');
    expect(secondShell.homeCommandError).toBeNull();
    await secondShell.send();
    expect(secondSource.sent).toHaveLength(1);
    expect(secondSource.sent[0]?.text).toBe('/unknown topic');
    expect(secondShell.homeCommandError).toBeNull();
  });

  test('keeps home draft and selection transient until a valid submit', async () => {
    const source = new FakeSource();
    const shell = new ShellModel(source);
    shell.updateModelCatalog([READY_MODEL, SECOND_MODEL]);
    shell.setHomeDraft('First question');
    shell.selectHomeModel({ modelId: SECOND_MODEL.id, reasoningLevel: 'ignored' });

    expect(shell.activeSessionId).toBeNull();
    expect(shell.sessions).toEqual([]);
    expect(source.sent).toEqual([]);
    expect(shell.activeDraft).toBe('First question');
    expect(shell.activeModelSelection).toEqual({ modelId: SECOND_MODEL.id });
    expect(shell.defaultModelSelection).toEqual({ modelId: READY_MODEL.id });
    expect(shell.usableModel?.id).toBe(SECOND_MODEL.id);
    expect(shell.canSend).toBe(true);

    shell.updateDraft('Edited via active draft');
    expect(shell.homeDraft).toBe('Edited via active draft');
    expect(shell.activeDraft).toBe('Edited via active draft');
  });

  test('blocks blank home input and unavailable models without creating history', async () => {
    const source = new FakeSource();
    const shell = new ShellModel(source);
    shell.updateModelCatalog([READY_MODEL]);

    expect(shell.sendDisabledReason).toBe(SHELL_EMPTY_DRAFT_REASON);
    await shell.send();
    expect(shell.sessions).toEqual([]);
    expect(shell.activeSessionId).toBeNull();

    shell.setHomeDraft('Question');
    shell.updateModelCatalog([UNAVAILABLE_MODEL]);
    expect(shell.sendDisabledReason).toBe(SHELL_NO_USABLE_MODEL_REASON);
    await shell.send();
    expect(shell.sessions).toEqual([]);
    expect(source.sent).toEqual([]);
    expect(shell.homeDraft).toBe('Question');

    shell.selectHomeModel({ modelId: UNAVAILABLE_MODEL.id });
    expect(shell.sendDisabledReason).toBe('Provider is unreachable.');
    await shell.send();
    expect(shell.sessions).toEqual([]);
    expect(source.sent).toEqual([]);

    shell.selectHomeModel({ modelId: 'missing-model' });
    expect(shell.sendDisabledReason).toBe(SHELL_MODEL_NOT_CONFIGURED_REASON);
    await shell.send();
    expect(shell.sessions).toEqual([]);
    expect(shell.homeDraft).toBe('Question');
  });

  test('transfers a valid first question and selection into one active session', async () => {
    const source = new FakeSource();
    const shell = new ShellModel(source);
    shell.updateModelCatalog([READY_MODEL, SECOND_MODEL]);
    shell.selectHomeModel({ modelId: READY_MODEL.id, reasoningLevel: 'high' });
    shell.setHomeDraft('Explain spaced repetition');

    await shell.send();

    expect(source.sent).toHaveLength(1);
    expect(source.sent[0]).toMatchObject({
      id: 'local-session-1',
      text: 'Explain spaced repetition',
      selection: { modelId: READY_MODEL.id, reasoningLevel: 'high' },
    });
    expect(shell.activeSessionId).toBe('local-session-1');
    expect(shell.sessions).toHaveLength(1);
    expect(shell.homeDraft).toBe('');
    expect(shell.homeSelection).toEqual({});
    expect(shell.activeSessionTitle).toBe('New session');
    expect(shell.draftFor('local-session-1')).toBe('');
    expect(shell.activeSendError).toBeNull();
  });

  test('guards duplicate home submits and stops without losing a new draft', async () => {
    const source = new FakeSource();
    source.holdSend = true;
    const shell = new ShellModel(source);
    shell.updateModelCatalog([READY_MODEL]);
    shell.setHomeDraft('First question');

    const first = shell.send();
    const second = shell.send();
    const third = shell.send();
    expect(source.sent).toHaveLength(1);
    expect(shell.sessions).toHaveLength(1);
    const id = shell.activeSessionId;
    expect(id).toBe('local-session-1');
    expect(shell.activeBusy).toBe(true);

    shell.setDraft(id ?? '', 'Next question');
    shell.stop();
    await Promise.all([first, second, third]);

    expect(shell.activeBusy).toBe(false);
    expect(shell.draftFor(id ?? '')).toBe('Next question');
    expect(shell.activeSendError).toBeNull();
  });

  test('retries a failed first question in place and retains failed text separately', async () => {
    const source = new FakeSource();
    source.failSend = true;
    const shell = new ShellModel(source);
    shell.updateModelCatalog([READY_MODEL]);
    shell.selectHomeModel({ modelId: READY_MODEL.id, reasoningLevel: 'high' });
    shell.setHomeDraft('First question');

    await shell.send();
    const id = shell.activeSessionId;
    expect(id).toBe('local-session-1');
    expect(shell.sessions).toHaveLength(1);
    expect(shell.activeSendError).toBe(SHELL_SEND_ERROR);
    expect(shell.draftFor(id ?? '')).toBe('First question');

    source.failSend = false;
    await shell.retry(id ?? undefined);
    expect(source.sent).toHaveLength(2);
    expect(source.sent[1]).toMatchObject({
      id,
      text: 'First question',
      selection: { modelId: READY_MODEL.id, reasoningLevel: 'high' },
    });
    expect(shell.sessions).toHaveLength(1);
    expect(shell.activeSendError).toBeNull();
    expect(shell.draftFor(id ?? '')).toBe('');

    source.holdSend = true;
    shell.setDraft(id ?? '', 'Retry me');
    const pending = shell.send();
    shell.setDraft(id ?? '', 'Another draft');
    source.rejectPending();
    await pending;
    expect(shell.activeSendError).toBe(SHELL_SEND_ERROR);
    expect(shell.draftFor(id ?? '')).toBe('Another draft');

    source.holdSend = false;
    await shell.retry(id ?? undefined);
    expect(source.sent.map((item) => item.text)).toEqual([
      'First question',
      'First question',
      'Retry me',
      'Retry me',
    ]);
    expect(shell.sessions).toHaveLength(1);
    expect(shell.draftFor(id ?? '')).toBe('Another draft');
    expect(shell.activeSendError).toBeNull();
  });

  test('keeps home draft and selection independent from explicit sessions', async () => {
    const shell = new ShellModel();
    shell.updateModelCatalog([READY_MODEL, SECOND_MODEL]);
    shell.setHomeDraft('Home draft');
    shell.selectHomeModel({ modelId: SECOND_MODEL.id });
    shell.updateDraft('Home draft edited');

    const explicit = shell.newSession();
    expect(shell.activeSessionId).toBe(explicit);
    expect(shell.draftFor(explicit)).toBe('');
    expect(shell.modelSelectionFor(explicit)).toEqual({ modelId: READY_MODEL.id });
    expect(shell.activeDraft).toBe('');
    expect(shell.homeDraft).toBe('Home draft edited');
    expect(shell.homeSelection).toEqual({ modelId: SECOND_MODEL.id });

    shell.updateDraft('Session draft');
    expect(shell.draftFor(explicit)).toBe('Session draft');
    expect(shell.homeDraft).toBe('Home draft edited');
    expect(shell.homeSelection).toEqual({ modelId: SECOND_MODEL.id });
  });

  test('keeps home and per-session attachments independent', () => {
    const shell = new ShellModel();
    shell.setHomeAttachments([FIRST_ATTACHMENT]);
    expect(shell.homeAttachments).toEqual([FIRST_ATTACHMENT]);
    expect(shell.activeAttachments).toEqual([FIRST_ATTACHMENT]);

    const explicit = shell.newSession();
    expect(shell.attachmentsFor(explicit)).toEqual([]);
    expect(shell.activeAttachments).toEqual([]);
    expect(shell.homeAttachments).toEqual([FIRST_ATTACHMENT]);

    shell.setAttachments(explicit, [SECOND_ATTACHMENT]);
    expect(shell.attachmentsFor(explicit)).toEqual([SECOND_ATTACHMENT]);
    expect(shell.activeAttachments).toEqual([SECOND_ATTACHMENT]);
    expect(shell.homeAttachments).toEqual([FIRST_ATTACHMENT]);

    shell.setAttachments(explicit, []);
    expect(shell.attachmentsFor(explicit)).toEqual([]);
    shell.setHomeAttachments([]);
    expect(shell.homeAttachments).toEqual([]);
  });

  test('transfers home attachments on first submit and retains them after failure', async () => {
    const source = new FakeSource();
    source.failSend = true;
    const shell = new ShellModel(source);
    shell.updateModelCatalog([READY_MODEL]);
    shell.setHomeDraft('Home question');
    shell.setHomeAttachments([FIRST_ATTACHMENT, SECOND_ATTACHMENT]);

    await shell.send();
    const id = shell.activeSessionId;
    expect(id).toBe('local-session-1');
    expect(source.sent).toHaveLength(1);
    expect(source.sent[0]).toMatchObject({
      id,
      text: 'Home question',
      attachments: [FIRST_ATTACHMENT, SECOND_ATTACHMENT],
    });
    expect(shell.homeAttachments).toEqual([]);
    expect(shell.attachmentsFor(id ?? '')).toEqual([FIRST_ATTACHMENT, SECOND_ATTACHMENT]);
    expect(shell.draftFor(id ?? '')).toBe('Home question');
    expect(shell.activeSendError).toBe(SHELL_SEND_ERROR);

    source.failSend = false;
    await shell.retry(id ?? undefined);
    expect(source.sent).toHaveLength(2);
    expect(source.sent[1]).toMatchObject({
      id,
      text: 'Home question',
      attachments: [FIRST_ATTACHMENT, SECOND_ATTACHMENT],
    });
    expect(shell.sessions).toHaveLength(1);
    expect(shell.activeSendError).toBeNull();
    expect(shell.draftFor(id ?? '')).toBe('');
    expect(shell.attachmentsFor(id ?? '')).toEqual([]);
  });

  test('requires nonblank text with attachments and sends session attachments once', async () => {
    const source = new FakeSource();
    const shell = new ShellModel(source);
    shell.updateModelCatalog([READY_MODEL]);
    shell.setHomeDraft('   ');
    shell.setHomeAttachments([FIRST_ATTACHMENT]);
    expect(shell.canSend).toBe(false);
    expect(shell.sendDisabledReason).toBe(SHELL_EMPTY_DRAFT_REASON);
    await shell.send();
    expect(source.sent).toEqual([]);
    expect(shell.sessions).toEqual([]);
    expect(shell.homeAttachments).toEqual([FIRST_ATTACHMENT]);

    const session = shell.newSession();
    shell.setDraft(session, '   ');
    shell.setAttachments(session, [SECOND_ATTACHMENT]);
    await shell.send();
    expect(source.sent).toEqual([]);
    expect(shell.attachmentsFor(session)).toEqual([SECOND_ATTACHMENT]);

    shell.setDraft(session, 'With attachment');
    await shell.send();
    expect(source.sent).toHaveLength(1);
    expect(source.sent[0]).toMatchObject({
      id: session,
      text: 'With attachment',
      attachments: [SECOND_ATTACHMENT],
    });
    expect(shell.draftFor(session)).toBe('');
    expect(shell.attachmentsFor(session)).toEqual([]);
  });

  test('retains failed attachments separately when new attachments arrive during a pending send', async () => {
    const source = new FakeSource();
    source.holdSend = true;
    const shell = new ShellModel(source);
    shell.updateModelCatalog([READY_MODEL]);
    const session = shell.newSession();
    shell.setDraft(session, 'First question');
    shell.setAttachments(session, [FIRST_ATTACHMENT]);
    const pending = shell.send();
    expect(shell.attachmentsFor(session)).toEqual([]);

    shell.setDraft(session, 'Next draft');
    shell.setAttachments(session, [SECOND_ATTACHMENT]);
    source.rejectPending();
    await pending;

    expect(shell.activeSendError).toBe(SHELL_SEND_ERROR);
    expect(shell.draftFor(session)).toBe('Next draft');
    expect(shell.attachmentsFor(session)).toEqual([SECOND_ATTACHMENT]);

    source.holdSend = false;
    await shell.retry(session);
    expect(source.sent).toHaveLength(2);
    expect(source.sent[1]).toMatchObject({
      id: session,
      text: 'First question',
      attachments: [FIRST_ATTACHMENT],
    });
    expect(shell.draftFor(session)).toBe('Next draft');
    expect(shell.attachmentsFor(session)).toEqual([SECOND_ATTACHMENT]);

    source.holdSend = true;
    shell.setAttachments(session, []);
    shell.setDraft(session, 'Text only');
    const textOnly = shell.send();
    shell.setAttachments(session, [SECOND_ATTACHMENT]);
    source.rejectPending();
    await textOnly;

    expect(shell.attachmentsFor(session)).toEqual([SECOND_ATTACHMENT]);
    source.holdSend = false;
    await shell.retry(session);
    expect(source.sent).toHaveLength(4);
    expect(source.sent[3]?.text).toBe('Text only');
    expect(source.sent[3]?.attachments).toBeUndefined();
    expect(shell.attachmentsFor(session)).toEqual([SECOND_ATTACHMENT]);
  });

  test('retry sends the edited restored draft without removed or replaced files', async () => {
    const source = new FakeSource();
    source.failSend = true;
    const shell = new ShellModel(source);
    shell.updateModelCatalog([READY_MODEL]);
    const session = shell.newSession();
    shell.setDraft(session, 'Original question');
    shell.setAttachments(session, [FIRST_ATTACHMENT]);
    await shell.send();
    expect(shell.retryTargetFor(session)).toBe('draft');
    expect(shell.draftFor(session)).toBe('Original question');
    expect(shell.attachmentsFor(session)).toEqual([FIRST_ATTACHMENT]);

    shell.setDraft(session, 'Edited question');
    shell.setAttachments(session, []);
    source.failSend = false;
    await shell.retry(session);
    expect(source.sent).toHaveLength(2);
    expect(source.sent[1]).toMatchObject({ text: 'Edited question' });
    expect(source.sent[1]?.attachments).toBeUndefined();
    expect(shell.draftFor(session)).toBe('');
    expect(shell.attachmentsFor(session)).toEqual([]);
    expect(shell.retryTargetFor(session)).toBeNull();

    source.failSend = true;
    shell.setDraft(session, 'Replace attachment');
    shell.setAttachments(session, [FIRST_ATTACHMENT]);
    await shell.send();
    expect(shell.retryTargetFor(session)).toBe('draft');
    shell.setDraft(session, 'Edited replacement');
    shell.setAttachments(session, [SECOND_ATTACHMENT]);
    source.failSend = false;
    await shell.retry(session);
    expect(source.sent).toHaveLength(4);
    expect(source.sent[3]).toMatchObject({
      text: 'Edited replacement',
      attachments: [SECOND_ATTACHMENT],
    });
    expect(source.sent[3]?.attachments).not.toContain(FIRST_ATTACHMENT);
  });

  test('keeps only-text and only-file edits separate from the failed submission', async () => {
    const source = new FakeSource();
    source.holdSend = true;
    const shell = new ShellModel(source);
    shell.updateModelCatalog([READY_MODEL]);
    const session = shell.newSession();
    shell.setDraft(session, 'Original text');
    shell.setAttachments(session, [FIRST_ATTACHMENT]);
    const textEditPending = shell.send();
    shell.setDraft(session, 'Next text');
    source.rejectPending();
    await textEditPending;
    expect(shell.retryTargetFor(session)).toBe('previous');
    expect(shell.draftFor(session)).toBe('Next text');
    expect(shell.attachmentsFor(session)).toEqual([]);

    source.holdSend = false;
    await shell.retry(session);
    expect(source.sent[1]).toMatchObject({
      text: 'Original text',
      attachments: [FIRST_ATTACHMENT],
    });
    expect(shell.draftFor(session)).toBe('Next text');
    expect(shell.attachmentsFor(session)).toEqual([]);

    source.holdSend = true;
    shell.setDraft(session, 'File-only edit');
    shell.setAttachments(session, [FIRST_ATTACHMENT]);
    const fileEditPending = shell.send();
    shell.setAttachments(session, [SECOND_ATTACHMENT]);
    source.rejectPending();
    await fileEditPending;
    expect(shell.retryTargetFor(session)).toBe('previous');
    expect(shell.draftFor(session)).toBe('');
    expect(shell.attachmentsFor(session)).toEqual([SECOND_ATTACHMENT]);

    source.holdSend = false;
    await shell.retry(session);
    expect(source.sent[3]).toMatchObject({
      text: 'File-only edit',
      attachments: [FIRST_ATTACHMENT],
    });
    expect(shell.draftFor(session)).toBe('');
    expect(shell.attachmentsFor(session)).toEqual([SECOND_ATTACHMENT]);
    expect(shell.retryTargetFor(session)).toBeNull();
  });

  test('treats identical next drafts as independent after failure', async () => {
    const source = new FakeSource();
    source.holdSend = true;
    const shell = new ShellModel(source);
    shell.updateModelCatalog([READY_MODEL]);
    const session = shell.newSession();
    shell.setDraft(session, 'Same text');
    shell.setAttachments(session, [FIRST_ATTACHMENT]);
    const pending = shell.send();
    shell.setDraft(session, 'Same text');
    shell.setAttachments(session, [FIRST_ATTACHMENT]);
    source.rejectPending();
    await pending;

    expect(shell.retryTargetFor(session)).toBe('previous');
    expect(shell.draftFor(session)).toBe('Same text');
    expect(shell.attachmentsFor(session)).toEqual([FIRST_ATTACHMENT]);

    source.holdSend = false;
    await shell.retry(session);
    expect(source.sent).toHaveLength(2);
    expect(source.sent[1]).toMatchObject({
      text: 'Same text',
      attachments: [FIRST_ATTACHMENT],
    });
    expect(shell.draftFor(session)).toBe('Same text');
    expect(shell.attachmentsFor(session)).toEqual([FIRST_ATTACHMENT]);
  });

  test('restores or retains the whole payload across repeated failures', async () => {
    const source = new FakeSource();
    source.failSend = true;
    const shell = new ShellModel(source);
    shell.updateModelCatalog([READY_MODEL]);
    const session = shell.newSession();
    shell.setDraft(session, 'Original');
    shell.setAttachments(session, [FIRST_ATTACHMENT]);
    await shell.send();
    await shell.retry(session);
    expect(source.sent).toHaveLength(2);
    expect(source.sent[1]).toMatchObject({ text: 'Original', attachments: [FIRST_ATTACHMENT] });
    expect(shell.retryTargetFor(session)).toBe('draft');
    expect(shell.draftFor(session)).toBe('Original');
    expect(shell.attachmentsFor(session)).toEqual([FIRST_ATTACHMENT]);

    shell.setDraft(session, 'Draft during retry');
    source.failSend = false;
    source.holdSend = true;
    const editedRetry = shell.retry(session);
    shell.setDraft(session, 'Typed while retrying');
    source.rejectPending();
    await editedRetry;
    expect(source.sent).toHaveLength(3);
    expect(source.sent[2]).toMatchObject({
      text: 'Draft during retry',
      attachments: [FIRST_ATTACHMENT],
    });
    expect(shell.retryTargetFor(session)).toBe('previous');
    expect(shell.draftFor(session)).toBe('Typed while retrying');
    expect(shell.attachmentsFor(session)).toEqual([]);

    source.holdSend = false;
    source.failSend = true;
    await shell.retry(session);
    expect(source.sent).toHaveLength(4);
    expect(source.sent[3]).toMatchObject({
      text: 'Draft during retry',
      attachments: [FIRST_ATTACHMENT],
    });
    expect(shell.retryTargetFor(session)).toBe('previous');
    expect(shell.draftFor(session)).toBe('Typed while retrying');

    source.failSend = false;
    await shell.retry(session);
    expect(source.sent).toHaveLength(5);
    expect(source.sent[4]).toMatchObject({
      text: 'Draft during retry',
      attachments: [FIRST_ATTACHMENT],
    });
    expect(shell.retryTargetFor(session)).toBeNull();
    expect(shell.draftFor(session)).toBe('Typed while retrying');
  });

  test('stop releases pending work and ignores stale completion after a new send', async () => {
    const source = new ManualSource();
    const shell = new ShellModel(source);
    shell.updateModelCatalog([READY_MODEL]);
    const session = shell.newSession();
    shell.setDraft(session, 'Aborted text');
    shell.setAttachments(session, [FIRST_ATTACHMENT]);
    const first = shell.send();
    expect(source.sent[0]).toMatchObject({
      id: session,
      text: 'Aborted text',
      attachments: [FIRST_ATTACHMENT],
    });
    shell.setDraft(session, 'Next draft');
    shell.setAttachments(session, [SECOND_ATTACHMENT]);
    shell.stop(session);
    expect(shell.isBusy(session)).toBe(false);
    expect(shell.draftFor(session)).toBe('Next draft');
    expect(shell.attachmentsFor(session)).toEqual([SECOND_ATTACHMENT]);
    expect(shell.retryTargetFor(session)).toBeNull();
    expect(source.pending[0]?.signal.aborted).toBe(true);

    const second = shell.send();
    expect(source.sent[1]).toMatchObject({
      id: session,
      text: 'Next draft',
      attachments: [SECOND_ATTACHMENT],
    });
    expect(shell.isBusy(session)).toBe(true);
    source.pending[0]?.resolve();
    await first;
    expect(shell.isBusy(session)).toBe(true);
    expect(shell.draftFor(session)).toBe('');
    expect(shell.activeSendError).toBeNull();
    source.pending[1]?.reject(new Error('failed'));
    await second;
    expect(shell.isBusy(session)).toBe(false);
    expect(shell.retryTargetFor(session)).toBe('draft');
    expect(shell.draftFor(session)).toBe('Next draft');
    expect(shell.attachmentsFor(session)).toEqual([SECOND_ATTACHMENT]);
  });

  test('stop during a retained retry restores the failure notice and payload', async () => {
    const source = new FakeSource();
    source.holdSend = true;
    const shell = new ShellModel(source);
    shell.updateModelCatalog([READY_MODEL]);
    const session = shell.newSession();
    shell.setDraft(session, 'Original question');
    shell.setAttachments(session, [FIRST_ATTACHMENT]);
    const pending = shell.send();
    shell.setDraft(session, 'Next draft');
    source.rejectPending();
    await pending;
    expect(shell.retryTargetFor(session)).toBe('previous');

    const retrying = shell.retry(session);
    expect(shell.retryTargetFor(session)).toBeNull();
    shell.stop(session);
    await retrying;
    expect(shell.isBusy(session)).toBe(false);
    expect(shell.retryTargetFor(session)).toBe('previous');
    expect(shell.activeSendError).toBe(SHELL_SEND_ERROR);
    expect(shell.draftFor(session)).toBe('Next draft');
    expect(shell.attachmentsFor(session)).toEqual([]);

    source.holdSend = false;
    await shell.retry(session);
    expect(source.sent).toHaveLength(3);
    expect(source.sent[2]).toMatchObject({
      id: session,
      text: 'Original question',
      attachments: [FIRST_ATTACHMENT],
    });
    expect(shell.retryTargetFor(session)).toBeNull();
    expect(shell.draftFor(session)).toBe('Next draft');
  });

  test('reports safe retry-disabled reasons for blank drafts and unavailable models', async () => {
    const source = new FakeSource();
    source.failSend = true;
    const shell = new ShellModel(source);
    shell.updateModelCatalog([READY_MODEL]);
    const session = shell.newSession();
    shell.selectModel(session, { modelId: READY_MODEL.id, reasoningLevel: 'high' });
    shell.setDraft(session, 'Question');
    await shell.send();
    expect(shell.retryDisabledReasonFor(session)).toBeNull();

    shell.setDraft(session, '');
    expect(shell.retryDisabledReasonFor(session)).toBe(SHELL_EMPTY_DRAFT_REASON);
    expect(shell.activeRetryDisabledReason).toBe(SHELL_EMPTY_DRAFT_REASON);
    await shell.retry(session);
    expect(source.sent).toHaveLength(1);

    shell.setDraft(session, 'Question');
    shell.updateModelCatalog([
      { ...READY_MODEL, status: 'unavailable', unavailableReason: 'unreachable' },
    ]);
    expect(shell.retryDisabledReasonFor(session)).toBe('Provider is unreachable.');
    await shell.retry(session);
    expect(source.sent).toHaveLength(1);

    shell.updateModelCatalog([READY_MODEL]);
    source.failSend = false;
    source.holdSend = true;
    shell.setDraft(session, 'Retained question');
    const pending = shell.send();
    shell.setDraft(session, '');
    source.rejectPending();
    await pending;
    expect(shell.retryTargetFor(session)).toBe('previous');
    expect(shell.retryDisabledReasonFor(session)).toBeNull();
  });

  test('keeps pending failures isolated across session navigation', async () => {
    const source = new FakeSource();
    source.holdSend = true;
    const shell = new ShellModel(source);
    shell.updateModelCatalog([READY_MODEL]);
    const first = shell.newSession();
    shell.setDraft(first, 'First question');
    shell.setAttachments(first, [FIRST_ATTACHMENT]);
    const pending = shell.send();
    const second = shell.newSession();
    shell.setDraft(second, 'Second draft');
    shell.setDraft(first, 'Edited in background');
    source.rejectPending();
    await pending;

    expect(shell.activeSessionId).toBe(second);
    expect(shell.activeSendError).toBeNull();
    expect(shell.activeRetryTarget).toBeNull();
    expect(shell.retryTargetFor(first)).toBe('previous');
    expect(shell.draftFor(first)).toBe('Edited in background');
    expect(shell.attachmentsFor(first)).toEqual([]);
    expect(shell.draftFor(second)).toBe('Second draft');

    source.holdSend = false;
    await shell.retry(first);
    expect(source.sent[1]).toMatchObject({
      id: first,
      text: 'First question',
      attachments: [FIRST_ATTACHMENT],
    });
    expect(shell.activeSessionId).toBe(second);
    expect(shell.draftFor(first)).toBe('Edited in background');
    expect(shell.draftFor(second)).toBe('Second draft');
    expect(shell.retryTargetFor(first)).toBeNull();
  });

  test('releases attachment URLs only after the last owner lets go', async () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const blobFirst: ComposerAttachment = {
      ...FIRST_ATTACHMENT,
      id: 'blob-first',
      uri: 'blob:first',
    };
    const blobSecond: ComposerAttachment = {
      ...SECOND_ATTACHMENT,
      id: 'blob-second',
      uri: 'blob:second',
    };
    const blobThird: ComposerAttachment = {
      ...FIRST_ATTACHMENT,
      id: 'blob-third',
      uri: 'blob:third',
    };
    try {
      const source = new FakeSource();
      source.holdSend = true;
      const shell = new ShellModel(source);
      shell.updateModelCatalog([READY_MODEL]);
      const session = shell.newSession();
      shell.setDraft(session, 'Ownership');
      shell.setAttachments(session, [blobFirst]);
      const pending = shell.send();
      expect(revoke).not.toHaveBeenCalled();
      shell.setDraft(session, 'Next draft');
      shell.setAttachments(session, [blobFirst]);
      shell.setAttachments(session, []);
      expect(revoke).not.toHaveBeenCalled();
      source.rejectPending();
      await pending;
      expect(revoke).not.toHaveBeenCalled();
      expect(shell.retryTargetFor(session)).toBe('previous');

      shell.setAttachments(session, [blobSecond]);
      shell.setAttachments(session, []);
      expect(revoke).toHaveBeenCalledTimes(1);
      expect(revoke).toHaveBeenCalledWith('blob:second');

      source.holdSend = true;
      const retrying = shell.retry(session);
      shell.stop(session);
      await retrying;
      expect(shell.retryTargetFor(session)).toBe('previous');
      expect(revoke).not.toHaveBeenCalledWith('blob:first');
      expect(shell.draftFor(session)).toBe('Next draft');

      source.holdSend = false;
      await shell.retry(session);
      expect(source.sent[2]).toMatchObject({
        id: session,
        text: 'Ownership',
        attachments: [blobFirst],
      });
      expect(revoke).not.toHaveBeenCalledWith('blob:first');

      revoke.mockClear();
      source.failSend = true;
      shell.setDraft(session, 'Restored');
      shell.setAttachments(session, [blobSecond]);
      await shell.send();
      expect(revoke).not.toHaveBeenCalled();
      shell.setAttachments(session, []);
      expect(revoke).toHaveBeenCalledTimes(1);
      expect(revoke).toHaveBeenCalledWith('blob:second');

      revoke.mockClear();
      source.failSend = false;
      source.holdSend = true;
      shell.setDraft(session, 'Stopped');
      shell.setAttachments(session, [blobThird]);
      const stopped = shell.send();
      shell.stop(session);
      await stopped;
      expect(revoke).toHaveBeenCalledTimes(1);
      expect(revoke).toHaveBeenCalledWith('blob:third');

      revoke.mockClear();
      shell.setDraft(session, 'Disposed');
      shell.setAttachments(session, [blobFirst]);
      shell.dispose();
      expect(revoke).toHaveBeenCalledTimes(1);
      expect(revoke).toHaveBeenCalledWith('blob:first');
    } finally {
      revoke.mockRestore();
    }
  });

  test('releases accepted attachment URLs when the owning transcript is replaced', async () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const blob: ComposerAttachment = {
      ...FIRST_ATTACHMENT,
      id: 'blob-transcript',
      uri: 'blob:transcript',
    };
    try {
      const source = new FakeSource();
      const shell = new ShellModel(source);
      shell.updateModelCatalog([READY_MODEL]);
      const session = shell.newSession();
      shell.setDraft(session, 'Accepted question');
      shell.setAttachments(session, [blob]);
      await shell.send();
      expect(revoke).not.toHaveBeenCalled();

      source.session = {
        id: session,
        title: 'With attachment',
        messages: [
          {
            id: 'm1',
            role: 'learner',
            text: 'Accepted question',
            attachments: [blob],
          },
        ],
      };
      await shell.loadSession(session);
      expect(revoke).not.toHaveBeenCalled();

      source.session = { id: session, title: 'Replaced transcript', messages: [] };
      await shell.loadSession(session);
      expect(revoke).toHaveBeenCalledTimes(1);
      expect(revoke).toHaveBeenCalledWith('blob:transcript');
    } finally {
      revoke.mockRestore();
    }
  });

  test('forks a transcript through the selected message without sending', async () => {
    const source = new FakeSource();
    source.sessions = [{ id: 'remote-1', title: 'Remote', goal: 'Algebra' }];
    const messages = [
      { id: 'm1', role: 'learner' as const, text: 'First question' },
      { id: 'm2', role: 'assistant' as const, text: 'First explanation' },
      { id: 'm3', role: 'learner' as const, text: 'Follow-up question' },
    ];
    source.session = { id: 'remote-1', title: 'Remote', messages };
    const shell = new ShellModel(source);
    shell.updateModelCatalog([READY_MODEL, SECOND_MODEL]);
    await shell.loadSessions();
    await shell.selectSession('remote-1');
    shell.setDraft('remote-1', 'Source draft');
    shell.setAttachments('remote-1', [FIRST_ATTACHMENT]);
    shell.selectModel('remote-1', { modelId: SECOND_MODEL.id });

    const forkId = await shell.forkSession('remote-1', 'm2');

    expect(forkId).toBe('local-session-1');
    expect(shell.activeSessionId).toBe(forkId);
    expect(shell.activeSessionMessages).toEqual([messages[0], messages[1]]);
    expect(shell.messagesFor(forkId ?? '')).not.toBe(shell.messagesFor('remote-1'));
    expect(shell.activeDraft).toBe('');
    expect(shell.activeAttachments).toEqual([]);
    expect(shell.activeModelSelection).toEqual({ modelId: SECOND_MODEL.id });
    expect(shell.activeSessionStatus).toBe('ready');
    expect(shell.activeBusy).toBe(false);
    expect(shell.sessions.map((session) => session.id)).toEqual(['local-session-1', 'remote-1']);
    expect(shell.sessions[0]).toMatchObject({
      title: 'Branch of Remote',
      goal: 'Algebra',
      busy: false,
    });
    expect(shell.sessions[1]).toMatchObject({ title: 'Remote', goal: 'Algebra' });
    expect(shell.messagesFor('remote-1')).toEqual(messages);
    expect(shell.draftFor('remote-1')).toBe('Source draft');
    expect(shell.attachmentsFor('remote-1')).toEqual([FIRST_ATTACHMENT]);
    expect(shell.modelSelectionFor('remote-1')).toEqual({ modelId: SECOND_MODEL.id });
    expect(source.sent).toEqual([]);

    await shell.loadSessions();
    expect(shell.sessions.map((session) => session.id)).toEqual(['local-session-1', 'remote-1']);
    expect(shell.messagesFor(forkId ?? '')).toEqual([messages[0], messages[1]]);
  });

  test('wires reported context usage per session without copying it into forks', async () => {
    const source = new FakeSource();
    const messages = [{ id: 'm1', role: 'assistant' as const, text: 'Explanation' }];
    source.sessions = [{ id: 'remote-1', title: 'Algebra foundations' }];
    source.session = {
      id: 'remote-1',
      title: 'Algebra foundations',
      messages,
      contextUsedTokens: 12000,
    };
    const shell = new ShellModel(source);
    expect(shell.activeContextUsedTokens).toBeUndefined();
    await shell.loadSessions();
    await shell.selectSession('remote-1');
    expect(shell.activeContextUsedTokens).toBe(12000);
    expect(shell.contextUsedTokensFor('remote-1')).toBe(12000);

    const forkId = await shell.forkSession('remote-1', 'm1');
    expect(forkId).toBe('local-session-1');
    expect(shell.activeSessionTitle).toBe('Branch of Algebra foundations');
    expect(shell.sessions[1]?.title).toBe('Algebra foundations');
    expect(shell.activeContextUsedTokens).toBeUndefined();
    expect(shell.contextUsedTokensFor(forkId ?? '')).toBeUndefined();
    expect(shell.contextUsedTokensFor('remote-1')).toBe(12000);

    source.session = {
      id: forkId ?? '',
      title: 'Branch of Algebra foundations',
      messages,
      contextUsedTokens: 3000,
    };
    await shell.loadSession(forkId ?? '');
    expect(shell.contextUsedTokensFor(forkId ?? '')).toBe(3000);
    expect(shell.activeContextUsedTokens).toBe(3000);
  });

  test('returns null without changing state when the fork message or source is missing', async () => {
    const source = new FakeSource();
    const messages = [{ id: 'm1', role: 'assistant' as const, text: 'Only message' }];
    source.sessions = [{ id: 'remote-1', title: 'Remote' }];
    source.session = { id: 'remote-1', title: 'Remote', messages };
    const shell = new ShellModel(source);
    await shell.loadSessions();
    await shell.selectSession('remote-1');

    expect(await shell.forkSession('remote-1', 'missing-message')).toBeNull();
    expect(await shell.forkSession('missing-source', 'm1')).toBeNull();
    expect(shell.activeSessionId).toBe('remote-1');
    expect(shell.sessions.map((session) => session.id)).toEqual(['remote-1']);
    expect(shell.messagesFor('remote-1')).toEqual(messages);
  });

  test('keeps forked drafts, model selection and busy state independent from the source', async () => {
    const source = new FakeSource();
    const messages = [
      { id: 'm1', role: 'learner' as const, text: 'Question' },
      { id: 'm2', role: 'assistant' as const, text: 'Explanation' },
    ];
    source.sessions = [{ id: 'remote-1', title: 'Remote' }];
    source.session = { id: 'remote-1', title: 'Remote', messages };
    const shell = new ShellModel(source);
    shell.updateModelCatalog([READY_MODEL, SECOND_MODEL]);
    await shell.loadSessions();
    await shell.selectSession('remote-1');
    shell.selectModel('remote-1', { modelId: SECOND_MODEL.id });
    source.holdSend = true;
    shell.setDraft('remote-1', 'Pending question');
    const sending = shell.send();
    expect(shell.isBusy('remote-1')).toBe(true);

    const forkId = await shell.forkSession('remote-1', 'm2');
    expect(forkId).toBe('local-session-1');
    expect(shell.activeSessionId).toBe(forkId);
    expect(shell.activeBusy).toBe(false);
    expect(shell.isBusy('remote-1')).toBe(true);
    expect(shell.draftFor(forkId ?? '')).toBe('');

    shell.setDraft(forkId ?? '', 'Branch draft');
    shell.selectModel(forkId ?? '', { modelId: READY_MODEL.id, reasoningLevel: 'high' });
    shell.setDraft('remote-1', 'Source replacement');
    expect(shell.draftFor(forkId ?? '')).toBe('Branch draft');
    expect(shell.draftFor('remote-1')).toBe('Source replacement');
    expect(shell.modelSelectionFor(forkId ?? '')).toEqual({
      modelId: READY_MODEL.id,
      reasoningLevel: 'high',
    });
    expect(shell.modelSelectionFor('remote-1')).toEqual({ modelId: SECOND_MODEL.id });
    expect(shell.messagesFor(forkId ?? '')).toEqual(messages);
    expect(shell.messagesFor('remote-1')).toEqual(messages);
    expect(source.sent).toHaveLength(1);

    shell.stop('remote-1');
    await sending;
    expect(shell.isBusy('remote-1')).toBe(false);
    expect(shell.activeSessionId).toBe(forkId);
  });

  test('default source is honest and local sessions stay session-only', async () => {
    const source: WorkspaceSource = new UnavailableWorkspaceSource();
    expect(await source.listSessions()).toEqual([]);
    await expect(
      source.sendMessage('x', 'hello', { modelId: 'model-a' }, new AbortController().signal),
    ).rejects.toThrow(UNAVAILABLE_WORKSPACE_REASON);

    const shell = new ShellModel();
    await shell.loadSessions();
    expect(shell.sessionsStatus).toBe('ready');
    expect(shell.sessions).toEqual([]);
    const id = shell.newSession();
    expect(shell.activeSessionId).toBe(id);
    expect(shell.activeSessionMessages).toEqual([]);
    expect(shell.activeSessionStatus).toBe('ready');
  });

  test('loads remote sessions, retries after failure, and aborts sends on dispose', async () => {
    const source = new FakeSource();
    source.failSessions = true;
    const shell = new ShellModel(source);
    await shell.loadSessions();
    expect(shell.sessionsStatus).toBe('error');

    source.failSessions = false;
    source.sessions = [{ id: 'remote-1', title: 'Remote' }];
    source.session = {
      id: 'remote-1',
      title: 'Remote',
      messages: [{ id: 'm1', role: 'assistant', text: 'Welcome' }],
    };
    await shell.loadSessions();
    await shell.selectSession('remote-1');
    expect(shell.sessionsStatus).toBe('ready');
    expect(shell.activeSessionMessages).toHaveLength(1);

    source.holdSend = true;
    shell.updateModelCatalog([READY_MODEL]);
    shell.setDraft('remote-1', 'Hello');
    const sending = shell.send();
    const signal = source.sent[0]?.signal;
    shell.dispose();
    await sending;
    expect(signal?.aborted).toBe(true);
    expect(shell.activeBusy).toBe(false);
  });
});
