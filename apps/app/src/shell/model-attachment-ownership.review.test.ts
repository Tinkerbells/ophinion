import { autorun } from 'mobx';
import { describe, expect, test, vi } from 'vitest';
import type { ComposerAttachment, ModelOption, ShellSessionSummary } from '@ophinion/ui';
import { ShellModel } from './model.js';
import type { WorkspaceSession, WorkspaceSource } from './workspace-source.js';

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

const READY_MODEL: ModelOption = { id: 'model-a', label: 'Model A', status: 'ready' };

const BLOB: ComposerAttachment = {
  id: 'blob-post-send',
  name: 'notes.txt',
  uri: 'blob:post-send',
  mimeType: 'text/plain',
};

class DeferredSource implements WorkspaceSource {
  private readonly pending: Array<() => void> = [];

  listSessions(): Promise<readonly ShellSessionSummary[]> {
    return Promise.resolve([]);
  }

  loadSession(id: string): Promise<WorkspaceSession> {
    return Promise.resolve({ id, title: 'Deferred', messages: [] });
  }

  sendMessage(): Promise<void> {
    return new Promise((resolve) => {
      this.pending.push(resolve);
    });
  }

  resolveNext(): void {
    this.pending.shift()?.();
  }
}

describe('composer attachment ownership across reactive completion', () => {
  test('releases accepted attachment URLs when disposed by a busy-state reaction', async () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    try {
      const source = new DeferredSource();
      const shell = new ShellModel(source);
      shell.updateModelCatalog([READY_MODEL]);
      const session = shell.newSession();
      shell.setDraft(session, 'Question with file');
      shell.setAttachments(session, [BLOB]);
      const sending = shell.send();

      const stop = autorun(() => {
        if (!shell.isBusy(session)) {
          shell.dispose();
          stop();
        }
      });

      source.resolveNext();
      await sending;

      expect(revoke).toHaveBeenCalledTimes(1);
      expect(revoke).toHaveBeenCalledWith(BLOB.uri);
    } finally {
      revoke.mockRestore();
    }
  });
});
