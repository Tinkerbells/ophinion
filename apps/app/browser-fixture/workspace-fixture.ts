// Playwright-only deterministic workspace source. Never imported by the production bundle.

import type { ModelOption, ModelSelection, ShellMessage, ShellSessionSummary } from '@ophinion/ui';

import type { WorkspaceSession, WorkspaceSource } from '../src/shell/workspace-source';

export const FIXTURE_HISTORY_ID = 'fixture-history';
export const FIXTURE_HISTORY_TITLE = 'Vertex refresher';
export const FIXTURE_HISTORY_MESSAGES: readonly ShellMessage[] = [
  {
    id: 'fixture-history-learner',
    role: 'learner',
    text: 'Why does a quadratic graph have a vertex?',
  },
  {
    id: 'fixture-history-assistant',
    role: 'assistant',
    text: 'A vertex is where the curve changes direction. Completing the square makes that turning point visible.',
  },
];

export const FIXTURE_MODELS: readonly ModelOption[] = [
  {
    id: 'fixture-tutor',
    label: 'Tutor model',
    providerLabel: 'Local fixture',
    status: 'ready',
    reasoningLevels: ['low', 'medium', 'high'],
    contextWindow: 128000,
  },
  {
    id: 'fixture-coach',
    label: 'Writing coach',
    providerLabel: 'Local fixture',
    status: 'ready',
    reasoningLevels: ['medium', 'high'],
  },
  {
    id: 'fixture-off',
    label: 'Research model',
    providerLabel: 'Local fixture',
    status: 'unavailable',
    unavailableReason: 'unreachable',
  },
];

const REPLY_DELAY_MS = 500;
const HOLD_PREFIX = 'Wait:';
const FAIL_ONCE_PREFIX = 'Fail:';

function abortError(): Error {
  const error = new Error('Fixture request cancelled.');
  error.name = 'AbortError';
  return error;
}

/**
 * Deterministic send behavior keyed by message text:
 * - `Wait:...` stays pending until stopped, so Stop/Send state transitions are observable.
 * - `Fail:...` rejects the first attempt and succeeds on retry.
 * - Everything else resolves after a short fixed delay.
 */
export class FixtureWorkspaceSource implements WorkspaceSource {
  private readonly failedOnce = new Set<string>();

  listSessions(): Promise<readonly ShellSessionSummary[]> {
    return Promise.resolve([{ id: FIXTURE_HISTORY_ID, title: FIXTURE_HISTORY_TITLE }]);
  }

  loadSession(id: string): Promise<WorkspaceSession> {
    if (id === FIXTURE_HISTORY_ID) {
      return Promise.resolve({
        id,
        title: FIXTURE_HISTORY_TITLE,
        messages: FIXTURE_HISTORY_MESSAGES,
      });
    }
    return Promise.resolve({ id, title: 'New session', messages: [] });
  }

  sendMessage(
    id: string,
    text: string,
    _selection: ModelSelection,
    signal: AbortSignal,
  ): Promise<void> {
    const command = text.trimStart();
    if (command.startsWith(HOLD_PREFIX)) return this.hold(signal);
    if (command.startsWith(FAIL_ONCE_PREFIX)) {
      const key = `${id}\u0000${text}`;
      if (!this.failedOnce.has(key)) {
        this.failedOnce.add(key);
        return Promise.reject(new Error('Fixture send failed.'));
      }
    }
    return this.replyAfterDelay(signal);
  }

  private hold(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(abortError());
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(abortError()), { once: true });
    });
  }

  private replyAfterDelay(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(abortError());
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, REPLY_DELAY_MS);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}
