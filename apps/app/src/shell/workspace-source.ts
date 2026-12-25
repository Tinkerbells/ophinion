// New file (not derived from Paseo): workspace data seam for the app-local shell model.

import type { TaskContentSnapshot } from '@ophinion/protocol/llm';
import type {
  ComposerAttachment,
  ModelSelection,
  ShellMessage,
  ShellSessionSummary,
} from '@ophinion/ui';

/** Accumulated live assistant content for one active turn. */
export type WorkspaceTurnUpdate = Pick<
  TaskContentSnapshot,
  'attempt' | 'segment' | 'seq' | 'text' | 'reasoning' | 'truncated'
>;

/** Optional observer for a streamed turn; completion still resolves through `WorkspaceReply`. */
export interface WorkspaceTurnObserver {
  /** Live accumulated content in arrival order. */
  onUpdate(update: WorkspaceTurnUpdate): void;
  /** Authoritative terminal reply before the send promise resolves. */
  onComplete?(update: WorkspaceTurnUpdate): void;
  /** Stop left already-shown partial content visible. */
  onStopped?(update: WorkspaceTurnUpdate): void;
}

export interface WorkspaceSession {
  readonly id: string;
  readonly title: string;
  readonly messages: readonly ShellMessage[];
  readonly contextUsedTokens?: number;
}

/** Assistant reply returned by a source that completes a turn; omitted by sources that do not. */
export interface WorkspaceReply {
  readonly text: string;
}

export type WorkspaceSendFailureKind =
  'provider' | 'grant' | 'route' | 'timeout' | 'budget' | 'busy' | 'cancelled';

export const WORKSPACE_PROVIDER_REASON =
  'The provider could not complete the reply. Check it in Models and try again.';
export const WORKSPACE_GRANT_REASON =
  'Chat access is not granted yet. Open Models and choose Allow chat, then try again.';
export const WORKSPACE_ROUTE_REASON =
  'The selected model is not available. Choose another model and try again.';
export const WORKSPACE_TIMEOUT_REASON = 'The reply took too long. Try again.';
export const WORKSPACE_BUDGET_REASON =
  'The chat budget has been reached. Check the budget and try again.';
export const WORKSPACE_BUSY_REASON =
  'Wait for the current response to finish or stop it before sending.';
export const WORKSPACE_CANCELLED_REASON = 'The reply was stopped.';

const SAFE_SEND_KINDS: ReadonlySet<WorkspaceSendFailureKind> = new Set([
  'provider',
  'grant',
  'route',
  'timeout',
  'budget',
  'busy',
  'cancelled',
]);

const SAFE_REASON_BY_KIND: Readonly<Record<WorkspaceSendFailureKind, string>> = {
  provider: WORKSPACE_PROVIDER_REASON,
  grant: WORKSPACE_GRANT_REASON,
  route: WORKSPACE_ROUTE_REASON,
  timeout: WORKSPACE_TIMEOUT_REASON,
  budget: WORKSPACE_BUDGET_REASON,
  busy: WORKSPACE_BUSY_REASON,
  cancelled: WORKSPACE_CANCELLED_REASON,
};

/**
 * Safe bounded chat failure. The shell only shows the message carried by this error class;
 * unknown source errors fall back to a generic safe reason.
 */
export class WorkspaceSendError extends Error {
  readonly kind: WorkspaceSendFailureKind;

  constructor(kind: WorkspaceSendFailureKind, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'WorkspaceSendError';
    this.kind = kind;
  }
}

export function isWorkspaceSendFailureKind(value: unknown): value is WorkspaceSendFailureKind {
  return typeof value === 'string' && SAFE_SEND_KINDS.has(value as WorkspaceSendFailureKind);
}

/** Returns the canonical bounded reason for a trusted workspace send error, otherwise fallback. */
export function workspaceSendReason(error: unknown, fallback: string): string {
  if (!(error instanceof WorkspaceSendError)) return fallback;
  if (!isWorkspaceSendFailureKind(error.kind)) return fallback;
  return SAFE_REASON_BY_KIND[error.kind];
}

export interface WorkspaceSource {
  listSessions(): Promise<readonly ShellSessionSummary[]>;
  loadSession(id: string): Promise<WorkspaceSession>;
  /**
   * Sends one learner turn. `history` is the session transcript before this turn. Returning a
   * `WorkspaceReply` appends the learner turn and the assistant reply to the transcript; sources
   * that return nothing keep transcript ownership on the source side. When provided, `observer`
   * receives live accumulated content and terminal/stop notifications.
   */
  sendMessage(
    id: string,
    text: string,
    selection: ModelSelection,
    signal: AbortSignal,
    attachments?: readonly ComposerAttachment[],
    history?: readonly ShellMessage[],
    observer?: WorkspaceTurnObserver,
  ): Promise<WorkspaceReply | void>;
  /** Releases source-owned live resources when the shell model is disposed. */
  dispose?(): void;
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
