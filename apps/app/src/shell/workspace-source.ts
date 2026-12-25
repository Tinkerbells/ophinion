// New file (not derived from Paseo): workspace data seam for the app-local shell model.

import type {
  ComposerAttachment,
  ModelSelection,
  ShellMessage,
  ShellSessionSummary,
} from '@ophinion/ui';

export interface WorkspaceSession {
  readonly id: string;
  readonly title: string;
  readonly messages: readonly ShellMessage[];
  readonly contextUsedTokens?: number;
}

export interface WorkspaceSource {
  listSessions(): Promise<readonly ShellSessionSummary[]>;
  loadSession(id: string): Promise<WorkspaceSession>;
  sendMessage(
    id: string,
    text: string,
    selection: ModelSelection,
    signal: AbortSignal,
    attachments?: readonly ComposerAttachment[],
  ): Promise<void>;
}

/** Stable public reason used while no daemon or sync source is connected. */
export const UNAVAILABLE_WORKSPACE_REASON = 'No workspace source is connected yet.';

/**
 * Honest default source: no session history, no fake acknowledgements. Sending and loading
 * reject with a stable safe reason until a real workspace source replaces this instance.
 */
export class UnavailableWorkspaceSource implements WorkspaceSource {
  listSessions(): Promise<readonly ShellSessionSummary[]> {
    return Promise.resolve([]);
  }

  loadSession(): Promise<WorkspaceSession> {
    return Promise.reject(new Error(UNAVAILABLE_WORKSPACE_REASON));
  }

  sendMessage(): Promise<void> {
    return Promise.reject(new Error(UNAVAILABLE_WORKSPACE_REASON));
  }
}
