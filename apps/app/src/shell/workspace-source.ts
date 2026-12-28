// New file (not derived from Paseo): workspace data seam for the app-local shell model.

import type {
  ChatSessionFork,
  ChatSessionSummary,
  ChatSessionUpdate,
  ChatSessionsSnapshot,
  ChatTurnTutor,
  ExerciseAction,
  ExerciseResult,
  SetTutorAccessArgs,
  StudyAction,
  StudyResult,
  StudyStep,
  TaskContentSnapshot,
  TutorAccess,
  TutorProgram,
  TutorProgramAction,
  TutorProgramReview,
} from '@ophinion/protocol/llm';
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

export type WorkspaceTutorTurn = Readonly<ChatTurnTutor>;

export interface WorkspaceSession {
  readonly id: string;
  readonly title: string;
  readonly messages: readonly ShellMessage[];
  readonly contextUsedTokens?: number;
  readonly summary?: ChatSessionSummary;
  /** Authoritative unfinished study step projected with the transcript snapshot. */
  readonly activeStep?: StudyStep;
  /** Latest program generation linked to a committed tutor offer. */
  readonly program?: TutorProgram;
  readonly hasOlder?: boolean;
}

/** Stable shell identities for a turn that the daemon will commit. */
export interface WorkspaceSendTurn {
  readonly create: boolean;
  readonly learnerMessageId: string;
  readonly assistantMessageId: string;
  readonly goal?: string;
  readonly tutor?: WorkspaceTutorTurn;
}

/** Assistant reply returned by a source that completes a turn; omitted by sources that do not. */
export interface WorkspaceReply {
  readonly text: string;
  readonly learnerMessageId?: string;
  readonly assistantMessageId?: string;
  readonly contextUsedTokens?: number;
  readonly stopped?: boolean;
  /** False when the reply was produced without creating or updating a daemon chat session. */
  readonly persisted?: boolean;
  /** True when `/program apply` confirmed a program; the workspace refreshes learning data. */
  readonly programApplied?: boolean;
}

export type WorkspaceSendFailureKind =
  'provider' | 'grant' | 'route' | 'timeout' | 'budget' | 'busy' | 'cancelled' | 'tutor';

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
export const WORKSPACE_TUTOR_REASON =
  'Tutor access is not available for this model. Check Models or continue manually.';

const SAFE_SEND_KINDS: ReadonlySet<WorkspaceSendFailureKind> = new Set([
  'provider',
  'grant',
  'route',
  'timeout',
  'budget',
  'busy',
  'cancelled',
  'tutor',
]);

const SAFE_REASON_BY_KIND: Readonly<Record<WorkspaceSendFailureKind, string>> = {
  provider: WORKSPACE_PROVIDER_REASON,
  grant: WORKSPACE_GRANT_REASON,
  route: WORKSPACE_ROUTE_REASON,
  timeout: WORKSPACE_TIMEOUT_REASON,
  budget: WORKSPACE_BUDGET_REASON,
  busy: WORKSPACE_BUSY_REASON,
  cancelled: WORKSPACE_CANCELLED_REASON,
  tutor: WORKSPACE_TUTOR_REASON,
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
  /** Last active daemon identity; retained through a transient disconnect. */
  readonly historyIdentity?: string | undefined;
  listSessions(): Promise<readonly ShellSessionSummary[]>;
  loadSession(id: string): Promise<WorkspaceSession>;
  /** Saved history only. Older reads and live snapshots include all currently loaded pages. */
  listSessionPage?(): Promise<ChatSessionsSnapshot>;
  loadOlderSessions?(): Promise<ChatSessionsSnapshot>;
  loadOlderMessages?(id: string): Promise<WorkspaceSession>;
  subscribeSessions?(
    listener: (state: ChatSessionsSnapshot | null, error?: unknown) => void,
  ): () => void;
  subscribeSession?(
    id: string,
    listener: (state: WorkspaceSession | null, error?: unknown) => void,
  ): () => void;
  updateSession?(args: ChatSessionUpdate): Promise<ChatSessionSummary>;
  forkSession?(args: ChatSessionFork): Promise<ChatSessionSummary>;
  deleteSession?(id: string): Promise<void>;
  /** Study actions are available while the daemon settings client is connected. */
  readonly studyConnected?: boolean;
  studyAction?(args: StudyAction): Promise<StudyResult>;
  getActiveStudyStep?(args: { sessionId?: string }): Promise<StudyResult>;
  /** Exercise actions are available while the daemon settings client is connected. */
  readonly exerciseConnected?: boolean;
  exerciseAction?(args: ExerciseAction): Promise<ExerciseResult>;
  /** Tutor access and program actions are available while the daemon is connected. */
  readonly tutorConnected?: boolean;
  getTutorAccess?(args: { modelId: string }): Promise<TutorAccess>;
  setTutorAccess?(args: SetTutorAccessArgs): Promise<TutorAccess>;
  tutorProgramAction?(args: TutorProgramAction): Promise<TutorProgramReview>;
  /**
   * Sends one learner turn. `history` is the session transcript before this turn. Returning a
   * `WorkspaceReply` appends the learner turn and the assistant reply to the transcript; sources
   * that return nothing keep transcript ownership on the source side. When provided, `observer`
   * receives live accumulated content and terminal/stop notifications. With `turn`, the daemon
   * supplies committed history and only abort reason `stop` requests explicit learner Stop.
   */
  sendMessage(
    id: string,
    text: string,
    selection: ModelSelection,
    signal: AbortSignal,
    attachments?: readonly ComposerAttachment[],
    history?: readonly ShellMessage[],
    observer?: WorkspaceTurnObserver,
    turn?: WorkspaceSendTurn,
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
