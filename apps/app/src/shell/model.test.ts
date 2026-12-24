// New file (not derived from Paseo): tests for the app-local shell model and workspace source.

import { describe, expect, test, vi } from 'vitest';
import type {
  ModelOption,
  ModelSelection,
  ShellDestination,
  ShellSessionSummary,
} from '@ophinion/ui';
import {
  SHELL_MODEL_UNAVAILABLE_REASON,
  SHELL_NO_MODEL_REASON,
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
  return { ...registry, ...safeReason };
});

class FakeSource implements WorkspaceSource {
  sessions: readonly ShellSessionSummary[] = [];
  session: WorkspaceSession = { id: 'remote-1', title: 'Remote', messages: [] };
  sent: { id: string; text: string; selection: ModelSelection; signal: AbortSignal }[] = [];
  failSessions = false;
  failSession = false;
  failSend = false;
  holdSend = false;
  failureText = 'ECONNREFUSED /home/secret token=abc';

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
  ): Promise<void> {
    this.sent.push({ id, text, selection, signal });
    if (this.failSend) return Promise.reject(new Error(this.failureText));
    if (!this.holdSend) return Promise.resolve();
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')));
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
