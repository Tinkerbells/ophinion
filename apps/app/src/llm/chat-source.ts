// New file (not derived from Paseo): daemon-backed chat workspace source with one active turn
// per session, bounded deadlines, explicit route selection and safe public failures.

import {
  LLM_MESSAGES_MAX_COUNT,
  LLM_MESSAGE_MAX_LENGTH,
  LLM_TASK_MAX_WALL_MS,
  type ChatSessionFork,
  type ChatSessionSummary,
  type ChatSessionUpdate,
  type ChatSessionsSnapshot,
  type ChatTranscriptSnapshot,
  type ExerciseAction,
  type ExerciseResult,
  type StudyAction,
  type StudyResult,
  type SetTutorAccessArgs,
  type TaskCancelResponse,
  type TutorAccess,
  type TutorProgramAction,
  type TutorProgramReview,
  type TaskMessage,
  type TaskRoute,
  type TaskSubmitRequest,
  type TaskSubmitResponse,
} from '@ophinion/protocol/llm';
import {
  LlmSettingsError,
  PROGRAM_GENERATION_RUN_MAX_WALL_MS,
  SyncRpcError,
  decodeLlmRouteId,
  encodeLlmRouteId,
  runLlmTask,
  runProgramGeneration,
  taskContentStateFromResult,
  type LlmTaskOutcome,
  type LlmTaskPollBackoff,
  type LlmTaskRunOptions,
  type LlmTaskSubmitClient,
  type ProgramGenerationPollBackoff,
  type TaskContentState,
  type TaskContentStream,
} from '@ophinion/client/llm';
import type { ProgramGenerationRecord, ProgramGenerationRequest } from '@ophinion/protocol/program';
import {
  parseSlashCommand,
  type ComposerAttachment,
  type ModelSelection,
  type ShellMessage,
  type ShellSessionSummary,
} from '@ophinion/ui';
import {
  WORKSPACE_BUDGET_REASON,
  WORKSPACE_BUSY_REASON,
  WORKSPACE_CANCELLED_REASON,
  WORKSPACE_GRANT_REASON,
  WORKSPACE_PROVIDER_REASON,
  WORKSPACE_ROUTE_REASON,
  WORKSPACE_TIMEOUT_REASON,
  WORKSPACE_TUTOR_REASON,
  WorkspaceSendError,
  type WorkspaceReply,
  type WorkspaceSendTurn,
  type WorkspaceSession,
  type WorkspaceSource,
  type WorkspaceTurnObserver,
  type WorkspaceTurnUpdate,
} from '../shell/workspace-source';
import { chatId } from '../shell/session-history';
import { HistoryBinding, historyFailure, workspaceSession } from './chat-history';
import type { ChatHistoryConnection } from './connection';
import {
  PROGRAM_GOAL_REQUIRED_REASON,
  formatNoActiveProgramGeneration,
  formatNoReadyProgramGeneration,
  formatProgramCommandError,
  formatProgramGeneration,
  formatProgramGenerationList,
  formatProgramNotFound,
  parseProgramCommandArgs,
  type ProgramCommand,
} from './program-generation-commands';

export const CHAT_TASK_PURPOSE = 'chat';
export const CHAT_TASK_MAX_WALL_MS = 120_000;

export interface ChatTaskRuntime {
  readonly taskClient: LlmTaskSubmitClient | null;
  readonly chatHistory?: ChatHistoryConnection | null;
  subscribeChatConnection?(listener: () => void): () => void;
  reportChatUnauthorized(): void;
  /** Opens the ephemeral live content stream for an accepted task; null when unavailable. */
  openTaskContent?(taskId: string): TaskContentStream | null;
}

export interface DaemonChatWorkspaceOptions {
  readonly now?: () => number;
  readonly maxWallMs?: number;
  readonly pollBackoff?: LlmTaskPollBackoff;
  readonly programPollBackoff?: ProgramGenerationPollBackoff;
  readonly programMaxWallMs?: number;
  readonly programSleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

interface ActiveTurn {
  readonly signal: AbortSignal;
  binding: TaskContentStream | null;
  unsubscribeContent: (() => void) | null;
  lastUpdate: WorkspaceTurnUpdate | null;
  stopped: boolean;
  released: boolean;
  abort?: () => void;
  stop(notifyObserver: boolean): void;
}

interface PendingAttempt {
  readonly idempotencyKey: string;
  readonly deadlineMs: number;
}

function clipMessage(text: string): string {
  const bounded =
    text.length > LLM_MESSAGE_MAX_LENGTH ? text.slice(0, LLM_MESSAGE_MAX_LENGTH) : text;
  return bounded;
}

function taskRole(role: ShellMessage['role']): TaskMessage['role'] | null {
  switch (role) {
    case 'learner':
      return 'user';
    case 'assistant':
      return 'assistant';
    case 'system':
      return 'system';
    case 'study':
      return null;
  }
}

function buildTaskMessages(history: readonly ShellMessage[], text: string): TaskMessage[] {
  const limit = Math.max(1, LLM_MESSAGES_MAX_COUNT - 1);
  const prior = history.slice(-limit);
  const messages: TaskMessage[] = [];
  for (const message of prior) {
    if (message.role === 'assistant' && message.status === 'stopped') continue;
    const role = taskRole(message.role);
    if (role === null) continue;
    const content = clipMessage(message.text);
    if (content.trim().length === 0) continue;
    messages.push({ role, content });
  }
  const boundedPrior = messages.slice(-(LLM_MESSAGES_MAX_COUNT - 1));
  boundedPrior.push({ role: 'user', content: clipMessage(text) });
  return boundedPrior;
}

function fnv1a(text: string, seed: number): number {
  let hash = seed >>> 0;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function taskRouteForSelection(selection: ModelSelection): TaskRoute {
  if (!selection.modelId) throw new WorkspaceSendError('route', WORKSPACE_ROUTE_REASON);
  try {
    const route = decodeLlmRouteId(selection.modelId);
    if (selection.reasoningLevel !== undefined) route.reasoningLevel = selection.reasoningLevel;
    return route;
  } catch {
    throw new WorkspaceSendError('route', WORKSPACE_ROUTE_REASON);
  }
}

/** Conversation-scoped idempotency key: stable across retries, distinct across sessions/turns. */
export function chatIdempotencyKey(
  sessionId: string,
  route: TaskRoute,
  messages: readonly TaskMessage[],
): string {
  const payload = JSON.stringify({
    sessionId,
    configId: route.configId,
    model: route.model,
    reasoningLevel: route.reasoningLevel,
    messages: messages.map((message) => [message.role, message.content]),
  });
  const first = fnv1a(payload, 0x811c9dc5);
  const second = fnv1a(payload, 0x9e3779b9 ^ payload.length);
  return `chat-${first.toString(36)}-${second.toString(36)}-${payload.length.toString(36)}`;
}

/** runLlmTask cancels on every abort and does not await cancellation. Persisted turns instead
 * survive teardown, and explicit Stop holds the session until even a late submit is cancelled. */
async function runChatTask(
  client: LlmTaskSubmitClient,
  request: TaskSubmitRequest,
  options: LlmTaskRunOptions,
): Promise<LlmTaskOutcome> {
  if (!request.chat) return runLlmTask(client, request, options);
  let submission: Promise<TaskSubmitResponse> | undefined;
  let cancellation: Promise<TaskCancelResponse> | undefined;
  const scoped: LlmTaskSubmitClient = {
    submitTask: (input) => {
      submission = client.submitTask(input);
      return submission;
    },
    getTask: (id) => client.getTask(id),
    cancelTask: async (id) => {
      if (options.signal?.reason !== 'stop')
        throw new WorkspaceSendError('cancelled', WORKSPACE_CANCELLED_REASON);
      cancellation ??= client.cancelTask(id, true);
      return cancellation;
    },
  };
  try {
    return await runLlmTask(scoped, request, options);
  } catch (error) {
    if (options.signal?.reason === 'stop' && submission) {
      const accepted = await submission;
      await scoped.cancelTask(accepted.taskId);
    }
    throw error;
  }
}

function committedReply(outcome: LlmTaskOutcome): WorkspaceReply {
  const { chat } = outcome.task.request;
  const { text, usage } = outcome.result;
  if (!chat) return { text };
  const tokens = usage.totalTokens ?? usage.inputTokens;
  return {
    text,
    learnerMessageId: chat.learnerMessageId,
    assistantMessageId: chat.assistantMessageId,
    ...(tokens !== null ? { contextUsedTokens: tokens } : {}),
  };
}

function toTurnUpdate(state: TaskContentState): WorkspaceTurnUpdate {
  return {
    attempt: state.attempt,
    segment: state.segment,
    seq: state.seq,
    text: state.text,
    reasoning: state.reasoning,
    truncated: state.truncated,
  };
}

function taskContentStateFromTurnUpdate(
  update: WorkspaceTurnUpdate | null,
): TaskContentState | null {
  if (update === null) return null;
  return {
    attempt: update.attempt,
    segment: update.segment,
    seq: update.seq,
    text: update.text,
    reasoning: update.reasoning,
    status: 'running',
    truncated: update.truncated,
  };
}

function sameTurnUpdate(left: WorkspaceTurnUpdate, right: WorkspaceTurnUpdate): boolean {
  return (
    left.attempt === right.attempt &&
    left.segment === right.segment &&
    left.seq === right.seq &&
    left.text === right.text &&
    left.reasoning === right.reasoning &&
    left.truncated === right.truncated
  );
}

function hasVisibleContent(update: WorkspaceTurnUpdate | null): update is WorkspaceTurnUpdate {
  return update !== null && (update.text.length > 0 || update.reasoning.length > 0);
}

function safeObserverCall(callback: (() => void) | undefined): void {
  if (callback === undefined) return;
  try {
    callback();
  } catch {
    // Observer failures must not change task cancellation or failure mapping.
  }
}

function shouldRetireIdempotencyKey(error: unknown): boolean {
  // Daemon replay returns terminal failed/cancelled tasks, so a user retry needs a new key.
  // Transport failures keep the key so an uncertain submission is deduplicated on retry.
  return error instanceof LlmSettingsError;
}

function errorCode(error: unknown): string | undefined {
  if (error instanceof LlmSettingsError || error instanceof SyncRpcError) {
    return error.envelope.code;
  }
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = error.code;
    if (typeof code === 'string' && code.length > 0) return code;
  }
  return undefined;
}

function programProgressText(record: ProgramGenerationRecord): string {
  if (record.status === 'queued') return 'Generating program... queued';
  if (record.status === 'running') {
    return `Generating program... attempt ${Math.max(1, record.attempts)}/${record.maxAttempts}`;
  }
  return '';
}

function mapChatFailure(
  error: unknown,
  runtime: ChatTaskRuntime,
  tutor = false,
): WorkspaceSendError {
  if (error instanceof WorkspaceSendError) return error;
  if (error instanceof LlmSettingsError) {
    return mapCode(error.envelope.code, runtime, error, tutor);
  }
  if (error instanceof SyncRpcError) {
    return mapCode(error.envelope.code, runtime, error, tutor);
  }
  return new WorkspaceSendError('provider', WORKSPACE_PROVIDER_REASON, { cause: error });
}

function mapCode(
  code: string,
  runtime: ChatTaskRuntime,
  cause: unknown,
  tutor: boolean,
): WorkspaceSendError {
  if (tutor && (code === 'unauthorized' || code === 'permission_denied' || code === 'forbidden')) {
    return new WorkspaceSendError('tutor', WORKSPACE_TUTOR_REASON, { cause });
  }
  if (code === 'unauthorized' || code === 'permission_denied') {
    runtime.reportChatUnauthorized();
    return new WorkspaceSendError('grant', WORKSPACE_GRANT_REASON, { cause });
  }
  if (code === 'conflict') {
    return new WorkspaceSendError('busy', WORKSPACE_BUSY_REASON, { cause });
  }
  if (code === 'llm_timeout') {
    return new WorkspaceSendError('timeout', WORKSPACE_TIMEOUT_REASON, { cause });
  }
  if (code === 'llm_budget_exhausted') {
    return new WorkspaceSendError('budget', WORKSPACE_BUDGET_REASON, { cause });
  }
  if (code === 'llm_cancelled') {
    return new WorkspaceSendError('cancelled', WORKSPACE_CANCELLED_REASON, { cause });
  }
  if (
    code === 'invalid_request' ||
    code === 'not_found' ||
    code === 'provider_not_configured' ||
    code === 'no_compatible_provider'
  ) {
    return new WorkspaceSendError('route', WORKSPACE_ROUTE_REASON, { cause });
  }
  return new WorkspaceSendError('provider', WORKSPACE_PROVIDER_REASON, { cause });
}

/** Chat tasks and transient views of daemon-owned history over the shared LLM connection. */
export class DaemonChatWorkspaceSource implements WorkspaceSource {
  private readonly runtime: ChatTaskRuntime;
  private readonly sessions = new HistoryBinding<ChatSessionsSnapshot>((connection) =>
    connection.openSessions(),
  );
  private readonly transcripts = new Map<string, HistoryBinding<ChatTranscriptSnapshot>>();
  private unobservedTranscript?: string;
  private connection: ChatHistoryConnection | null = null;
  private lastIdentity?: string;
  private unsubscribeConnection?: () => void;
  private readonly now: () => number;
  private readonly maxWallMs: number;
  private readonly pollBackoff: LlmTaskPollBackoff | undefined;
  private readonly programPollBackoff: ProgramGenerationPollBackoff | undefined;
  private readonly programMaxWallMs: number;
  private readonly programSleep: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  private programIdempotencyCounter = 0;
  private readonly activeTurns = new Map<string, ActiveTurn>();
  /** Terminal attempts retire their idempotency key so a new send is not replayed as failed. */
  private readonly retiredKeys = new Map<string, number>();
  /** Keeps the exact deadline for retries of an uncertain (transport-failed) submission. */
  private readonly pendingAttempts = new Map<string, PendingAttempt>();
  private readonly savedRequests = new Map<string, TaskSubmitRequest>();
  private disposed = false;

  constructor(runtime: ChatTaskRuntime, options: DaemonChatWorkspaceOptions = {}) {
    this.runtime = runtime;
    this.now = options.now ?? Date.now;
    const requested = options.maxWallMs ?? CHAT_TASK_MAX_WALL_MS;
    this.maxWallMs =
      Number.isFinite(requested) && requested > 0
        ? Math.min(requested, LLM_TASK_MAX_WALL_MS)
        : CHAT_TASK_MAX_WALL_MS;
    this.pollBackoff = options.pollBackoff;
    const requestedProgram = options.programMaxWallMs ?? PROGRAM_GENERATION_RUN_MAX_WALL_MS;
    this.programMaxWallMs =
      Number.isFinite(requestedProgram) && requestedProgram > 0
        ? Math.min(requestedProgram, PROGRAM_GENERATION_RUN_MAX_WALL_MS)
        : PROGRAM_GENERATION_RUN_MAX_WALL_MS;
    this.programPollBackoff = options.programPollBackoff;
    this.programSleep = options.programSleep;
  }

  get historyIdentity(): string | undefined {
    return this.runtime.chatHistory?.identity ?? this.lastIdentity;
  }

  get studyConnected(): boolean {
    return this.runtime.chatHistory?.settings.studyAction !== undefined;
  }

  get exerciseConnected(): boolean {
    return this.runtime.chatHistory?.settings.exerciseAction !== undefined;
  }

  get tutorConnected(): boolean {
    const settings = this.runtime.chatHistory?.settings;
    return (
      settings?.tutorProgramAction !== undefined &&
      settings.getTutorAccess !== undefined &&
      settings.setTutorAccess !== undefined
    );
  }

  async studyAction(args: StudyAction): Promise<StudyResult> {
    return this.settingsCommand((settings) => settings.studyAction(args));
  }

  async exerciseAction(args: ExerciseAction): Promise<ExerciseResult> {
    return this.settingsCommand((settings) => settings.exerciseAction(args));
  }

  async getActiveStudyStep(args: { sessionId?: string }): Promise<StudyResult> {
    return this.settingsCommand((settings) => settings.getActiveStudyStep(args));
  }

  async getTutorAccess(args: { modelId: string }): Promise<TutorAccess> {
    return this.settingsCommand((settings) => settings.getTutorAccess(args));
  }

  async setTutorAccess(args: SetTutorAccessArgs): Promise<TutorAccess> {
    return this.settingsCommand((settings) => settings.setTutorAccess(args));
  }

  async tutorProgramAction(args: TutorProgramAction): Promise<TutorProgramReview> {
    return this.settingsCommand((settings) => settings.tutorProgramAction(args));
  }

  private async settingsCommand<T>(
    execute: (settings: ChatHistoryConnection['settings']) => Promise<T>,
  ): Promise<T> {
    const connection = this.runtime.chatHistory ?? null;
    const settings = connection?.settings;
    if (connection === null || settings === undefined) {
      throw new SyncRpcError({
        code: 'unavailable',
        message: 'Not connected to the daemon',
        retryable: true,
      });
    }
    const result = await execute(settings);
    if (this.runtime.chatHistory !== connection) {
      throw new SyncRpcError({
        code: 'unavailable',
        message: 'Connection changed before the result arrived',
        retryable: true,
      });
    }
    return result;
  }

  async listSessions(): Promise<readonly ShellSessionSummary[]> {
    return (await this.listSessionPage()).sessions;
  }

  listSessionPage(): Promise<ChatSessionsSnapshot> {
    return this.sessions.read(this.historyConnection(), false);
  }

  loadOlderSessions(): Promise<ChatSessionsSnapshot> {
    return this.sessions.read(this.historyConnection(), true);
  }

  subscribeSessions(
    listener: (state: ChatSessionsSnapshot | null, error?: unknown) => void,
  ): () => void {
    return this.sessions.subscribe(this.historyConnection(), listener);
  }

  async loadSession(id: string): Promise<WorkspaceSession> {
    const connection = this.historyConnection();
    return workspaceSession(await this.transcript(id, true).read(connection, false));
  }

  async loadOlderMessages(id: string): Promise<WorkspaceSession> {
    const connection = this.historyConnection();
    return workspaceSession(await this.transcript(id, true).read(connection, true));
  }

  subscribeSession(
    id: string,
    listener: (state: WorkspaceSession | null, error?: unknown) => void,
  ): () => void {
    const connection = this.historyConnection();
    const binding = this.transcript(id);
    const unsubscribe = binding.subscribe(connection, (state, error) => {
      listener(state === null ? null : workspaceSession(state), error);
    });
    return () => {
      unsubscribe();
      if (!binding.observed && this.transcripts.get(id) === binding) this.transcripts.delete(id);
    };
  }

  updateSession(args: ChatSessionUpdate): Promise<ChatSessionSummary> {
    return this.command((settings) => settings.updateChatSession(args));
  }

  forkSession(args: ChatSessionFork): Promise<ChatSessionSummary> {
    return this.command((settings) => settings.forkChatSession(args));
  }

  async deleteSession(id: string): Promise<void> {
    await this.command((settings) => settings.deleteChatSession({ sessionId: id }));
    const binding = this.transcripts.get(id);
    if (binding && !binding.observed) {
      binding.close();
      this.transcripts.delete(id);
    }
  }

  private async command<T>(
    execute: (settings: ChatHistoryConnection['settings']) => Promise<T>,
  ): Promise<T> {
    const connection = this.historyConnection();
    if (!connection) throw historyFailure();
    try {
      const result = await execute(connection.settings);
      if (connection !== this.connection) throw historyFailure();
      return result;
    } catch (error) {
      throw historyFailure(error);
    }
  }

  private transcript(id: string, reading = false): HistoryBinding<ChatTranscriptSnapshot> {
    let binding = this.transcripts.get(id);
    // Standalone reads keep one page cursor. The shell's subscriptions own all other cursors.
    if (reading && !binding?.observed) {
      const previous = this.unobservedTranscript;
      if (previous !== undefined && previous !== id) {
        const stale = this.transcripts.get(previous);
        if (stale && !stale.observed) {
          stale.close();
          this.transcripts.delete(previous);
        }
      }
      this.unobservedTranscript = id;
    }
    if (!binding) {
      binding = new HistoryBinding((connection) => connection.openTranscript(id));
      this.transcripts.set(id, binding);
    }
    return binding;
  }

  private historyConnection(): ChatHistoryConnection | null {
    if (this.disposed) return null;
    this.unsubscribeConnection ??= this.runtime.subscribeChatConnection?.(() =>
      this.rebindHistory(),
    );
    this.rebindHistory();
    return this.connection;
  }

  private rebindHistory(): void {
    const next = this.runtime.chatHistory ?? null;
    if (this.disposed || this.connection === next) return;
    this.connection = next;
    if (next) {
      const changed = this.lastIdentity !== undefined && next.identity !== this.lastIdentity;
      this.lastIdentity = next.identity;
      if (changed) {
        this.pendingAttempts.clear();
        this.savedRequests.clear();
        this.retiredKeys.clear();
        this.sessions.rebind(null);
      }
    }
    this.sessions.rebind(next);
    for (const [id, binding] of this.transcripts) {
      binding.rebind(next);
      if (!binding.observed) this.transcripts.delete(id);
    }
  }

  private claimActiveTurn(id: string, signal: AbortSignal): void {
    const existing = this.activeTurns.get(id);
    if (existing !== undefined && (!existing.signal.aborted || existing.signal.reason === 'stop')) {
      throw new WorkspaceSendError('busy', WORKSPACE_BUSY_REASON);
    }
    if (existing !== undefined) {
      existing.stop(false);
      this.activeTurns.delete(id);
    }
    if (this.disposed || signal.aborted) {
      throw new WorkspaceSendError('cancelled', WORKSPACE_CANCELLED_REASON);
    }
  }

  private availableClient(id: string, signal: AbortSignal): LlmTaskSubmitClient {
    this.claimActiveTurn(id, signal);
    const client = this.runtime.taskClient;
    if (client === null) {
      throw new WorkspaceSendError('provider', WORKSPACE_PROVIDER_REASON);
    }
    return client;
  }

  async sendMessage(
    id: string,
    text: string,
    selection: ModelSelection,
    signal: AbortSignal,
    _attachments?: readonly ComposerAttachment[],
    history: readonly ShellMessage[] = [],
    observer?: WorkspaceTurnObserver,
    metadata?: WorkspaceSendTurn,
  ): Promise<WorkspaceReply> {
    const parsed = parseSlashCommand(text);
    if (parsed !== null && parsed.command.name === 'program') {
      return this.sendProgramCommand(id, parsed.args, selection, signal, observer, metadata);
    }
    const client = this.availableClient(id, signal);
    const route = taskRouteForSelection(selection);
    const { attemptKey, request } = metadata
      ? this.prepareSavedRequest(id, metadata, route, text)
      : this.prepareRequest(id, route, buildTaskMessages(history, text));
    const attempts = metadata ? this.savedRequests : this.pendingAttempts;
    let finished = false;
    let retired = false;
    const retire = (): void => {
      if (finished || retired) return;
      retired = true;
      if (!metadata) this.retiredKeys.set(attemptKey, (this.retiredKeys.get(attemptKey) ?? 0) + 1);
      attempts.delete(attemptKey);
    };
    const turn: ActiveTurn = {
      signal,
      binding: null,
      unsubscribeContent: null,
      lastUpdate: null,
      stopped: false,
      released: false,
      stop: (notifyObserver) => this.stopActiveTurn(turn, observer, notifyObserver),
    };
    const onAbort = (): void => {
      const stopped = !metadata || signal.reason === 'stop';
      if (stopped || signal.reason === 'committed') retire();
      turn.stop(stopped && (!metadata || !!turn.lastUpdate?.text));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    this.activeTurns.set(id, turn);
    try {
      const outcome = await runChatTask(client, request, {
        signal,
        deadlineAt: request.deadlineAt,
        now: this.now,
        ...(this.pollBackoff ? { backoff: this.pollBackoff } : {}),
        onSubmitted: (submitted) => {
          this.attachTurnStream(id, turn, submitted.taskId, observer);
        },
      });
      if (!this.isTurnActive(id, turn)) {
        retire();
        throw new WorkspaceSendError('cancelled', WORKSPACE_CANCELLED_REASON);
      }
      attempts.delete(attemptKey);
      this.completeTurnStream(turn, outcome, observer);
      return committedReply(outcome);
    } catch (error) {
      if (metadata && signal.reason === 'stop' && !this.disposed)
        throw mapChatFailure(error, this.runtime, request.chat?.tutor !== undefined);
      if (!this.isTurnActive(id, turn)) {
        throw new WorkspaceSendError('cancelled', WORKSPACE_CANCELLED_REASON, { cause: error });
      }
      if (shouldRetireIdempotencyKey(error)) retire();
      throw mapChatFailure(error, this.runtime, request.chat?.tutor !== undefined);
    } finally {
      finished = true;
      signal.removeEventListener('abort', onAbort);
      this.releaseTurnStream(turn);
      if (this.activeTurns.get(id) === turn) this.activeTurns.delete(id);
    }
  }

  /** Releases all live task-content streams and ignores late results after shell teardown. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeConnection?.();
    this.connection = null;
    this.sessions.close();
    for (const binding of this.transcripts.values()) binding.close();
    this.transcripts.clear();
    this.pendingAttempts.clear();
    this.savedRequests.clear();
    this.retiredKeys.clear();
    const turns = Array.from(this.activeTurns.values());
    this.activeTurns.clear();
    for (const turn of turns) turn.stop(false);
  }

  private isTurnActive(id: string, turn: ActiveTurn): boolean {
    return (
      !this.disposed && !turn.signal.aborted && !turn.stopped && this.activeTurns.get(id) === turn
    );
  }

  private releaseTurnStream(turn: ActiveTurn): void {
    if (turn.released) return;
    turn.released = true;
    const unsubscribe = turn.unsubscribeContent;
    turn.unsubscribeContent = null;
    if (unsubscribe !== null) {
      try {
        unsubscribe();
      } catch {
        // The stream may already be torn down.
      }
    }
    const binding = turn.binding;
    turn.binding = null;
    if (binding !== null) this.closeTurnBinding(binding);
  }

  private closeTurnBinding(binding: TaskContentStream): void {
    try {
      binding.close();
    } catch {
      // The binding may already be closed.
    }
  }

  private stopActiveTurn(
    turn: ActiveTurn,
    observer: WorkspaceTurnObserver | undefined,
    notifyObserver: boolean,
  ): void {
    if (turn.stopped) return;
    turn.stopped = true;
    try {
      turn.abort?.();
    } catch {
      // The program run may already be settling.
    }
    const partial = hasVisibleContent(turn.lastUpdate) ? turn.lastUpdate : null;
    this.releaseTurnStream(turn);
    if (notifyObserver && partial !== null && observer?.onStopped) {
      const stoppedObserver = observer.onStopped;
      safeObserverCall(() => stoppedObserver(partial));
    }
  }

  private receiveTurnContent(
    id: string,
    turn: ActiveTurn,
    observer: WorkspaceTurnObserver | undefined,
    state: TaskContentState,
  ): void {
    if (!this.isTurnActive(id, turn)) return;
    const update = toTurnUpdate(state);
    if (update.text.length === 0 && update.reasoning.length === 0 && turn.lastUpdate === null) {
      return;
    }
    if (turn.lastUpdate !== null && sameTurnUpdate(turn.lastUpdate, update)) return;
    turn.lastUpdate = update;
    if (observer !== undefined) safeObserverCall(() => observer.onUpdate(update));
  }

  private attachTurnStream(
    id: string,
    turn: ActiveTurn,
    taskId: string,
    observer: WorkspaceTurnObserver | undefined,
  ): void {
    if (!this.isTurnActive(id, turn)) return;
    const opener = this.runtime.openTaskContent;
    if (opener === undefined) return;
    let binding: TaskContentStream | null;
    try {
      binding = opener.call(this.runtime, taskId);
    } catch {
      binding = null;
    }
    if (binding === null) return;
    if (!this.isTurnActive(id, turn)) {
      this.closeTurnBinding(binding);
      return;
    }
    turn.binding = binding;
    let unsubscribe: () => void;
    try {
      unsubscribe = binding.subscribe((state) => {
        this.receiveTurnContent(id, turn, observer, state);
      });
    } catch {
      turn.binding = null;
      this.closeTurnBinding(binding);
      return;
    }
    if (!this.isTurnActive(id, turn)) {
      try {
        unsubscribe();
      } catch {
        // The stream may already be torn down.
      }
      this.releaseTurnStream(turn);
      return;
    }
    turn.unsubscribeContent = unsubscribe;
  }

  private completeTurnStream(
    turn: ActiveTurn,
    outcome: LlmTaskOutcome,
    observer: WorkspaceTurnObserver | undefined,
  ): void {
    let finalUpdate: WorkspaceTurnUpdate;
    if (turn.binding !== null) {
      const unsubscribe = turn.unsubscribeContent;
      turn.unsubscribeContent = null;
      if (unsubscribe !== null) {
        try {
          unsubscribe();
        } catch {
          // The stream may already be torn down.
        }
      }
      const binding = turn.binding;
      turn.binding = null;
      try {
        finalUpdate = toTurnUpdate(binding.completeWithTask(outcome.task));
      } catch {
        finalUpdate = toTurnUpdate(
          taskContentStateFromResult(outcome.task, taskContentStateFromTurnUpdate(turn.lastUpdate)),
        );
        this.closeTurnBinding(binding);
      }
    } else {
      finalUpdate = toTurnUpdate(taskContentStateFromResult(outcome.task));
    }
    turn.lastUpdate = finalUpdate;
    if (observer?.onComplete) {
      const completeObserver = observer.onComplete;
      safeObserverCall(() => completeObserver(finalUpdate));
    }
  }

  private nextProgramIdempotencyKey(): string {
    this.programIdempotencyCounter += 1;
    const stamp = Math.max(0, Math.trunc(this.now())).toString(36);
    const key = `program-${stamp}-${this.programIdempotencyCounter.toString(36)}`;
    return key.length <= 128 ? key : key.slice(0, 128);
  }

  private programFailureMessage(error: unknown): string {
    if (error instanceof WorkspaceSendError) throw error;
    const code = errorCode(error);
    if (code === 'unauthorized' || code === 'permission_denied') {
      this.runtime.reportChatUnauthorized();
      return WORKSPACE_GRANT_REASON;
    }
    if (code === 'llm_timeout') return WORKSPACE_TIMEOUT_REASON;
    if (code === 'llm_budget_exhausted') return WORKSPACE_BUDGET_REASON;
    if (code === 'llm_cancelled') return WORKSPACE_CANCELLED_REASON;
    if (code === 'conflict') {
      return 'That action is not available for this program generation status.';
    }
    if (code === 'not_found') {
      return 'The requested chat session or program generation was not found.';
    }
    if (code === 'invalid_request') return 'The program request is not valid.';
    const mapped = mapChatFailure(error, this.runtime);
    return mapped.message;
  }

  private unavailableProgramReply(error?: unknown): WorkspaceReply {
    const reason = error === undefined ? historyFailure() : historyFailure(error);
    return { text: formatProgramCommandError(reason.message), persisted: false };
  }

  private async sendProgramCommand(
    id: string,
    args: string,
    selection: ModelSelection,
    signal: AbortSignal,
    observer: WorkspaceTurnObserver | undefined,
    metadata: WorkspaceSendTurn | undefined,
  ): Promise<WorkspaceReply> {
    this.claimActiveTurn(id, signal);
    const parsed = parseProgramCommandArgs(args);
    if (!parsed.ok) return { text: parsed.message, persisted: false };
    const savedChat = metadata !== undefined && metadata.create !== true;
    if (
      parsed.command.kind === 'generate' &&
      !savedChat &&
      parsed.command.instruction === undefined
    ) {
      return { text: PROGRAM_GOAL_REQUIRED_REASON, persisted: false };
    }

    const connection = this.historyConnection();
    const settings = connection?.settings;
    if (!connection || !settings) {
      return this.unavailableProgramReply();
    }

    const route = parsed.command.kind === 'generate' ? taskRouteForSelection(selection) : undefined;
    const controller = new AbortController();
    const turn: ActiveTurn = {
      signal,
      binding: null,
      unsubscribeContent: null,
      lastUpdate: null,
      stopped: false,
      released: false,
      abort: () => {
        if (!controller.signal.aborted) controller.abort('stop');
      },
      stop: (notifyObserver) => this.stopActiveTurn(turn, observer, notifyObserver),
    };
    let seq = 0;
    let lastProgressText = '';
    const progress = (text: string, attempt: number): void => {
      if (!this.isTurnActive(id, turn)) return;
      const bounded = text.length > 200 ? text.slice(0, 200) : text;
      if (bounded.length === 0 || bounded === lastProgressText) return;
      lastProgressText = bounded;
      seq += 1;
      const update: WorkspaceTurnUpdate = {
        attempt,
        segment: 0,
        seq,
        text: bounded,
        reasoning: '',
        truncated: false,
      };
      turn.lastUpdate = update;
      if (observer !== undefined) safeObserverCall(() => observer.onUpdate(update));
    };
    const progressFromRecord = (record: ProgramGenerationRecord): void => {
      const text = programProgressText(record);
      if (text.length === 0) return;
      progress(text, record.status === 'running' ? 1 : 0);
    };
    const onAbort = (): void => {
      turn.stop(signal.reason === 'stop' && hasVisibleContent(turn.lastUpdate));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    this.activeTurns.set(id, turn);
    try {
      if (connection !== this.connection) return this.unavailableProgramReply();
      const reply = await this.executeProgramCommand(
        savedChat ? id : undefined,
        parsed.command,
        settings,
        route,
        controller.signal,
        progress,
        progressFromRecord,
      );
      if (!this.isTurnActive(id, turn)) {
        throw new WorkspaceSendError('cancelled', WORKSPACE_CANCELLED_REASON);
      }
      return { ...reply, persisted: false };
    } catch (error) {
      if (error instanceof WorkspaceSendError) throw error;
      if (signal.aborted || this.disposed || !this.isTurnActive(id, turn)) {
        throw new WorkspaceSendError('cancelled', WORKSPACE_CANCELLED_REASON, { cause: error });
      }
      return {
        text: formatProgramCommandError(this.programFailureMessage(error)),
        persisted: false,
      };
    } finally {
      signal.removeEventListener('abort', onAbort);
      this.releaseTurnStream(turn);
      if (this.activeTurns.get(id) === turn) this.activeTurns.delete(id);
    }
  }

  private async executeProgramCommand(
    savedSessionId: string | undefined,
    command: ProgramCommand,
    settings: ChatHistoryConnection['settings'],
    route: TaskRoute | undefined,
    signal: AbortSignal,
    progress: (text: string, attempt: number) => void,
    progressFromRecord: (record: ProgramGenerationRecord) => void,
  ): Promise<WorkspaceReply> {
    switch (command.kind) {
      case 'generate':
        return this.generateProgramCommand(
          savedSessionId,
          command.instruction,
          settings,
          route,
          signal,
          progress,
          progressFromRecord,
        );
      case 'show':
      case 'status':
        return this.showProgramCommand(command.id, settings);
      case 'list':
        return this.listProgramCommand(command.limit, settings);
      case 'apply':
        return this.applyProgramCommand(command.id, settings);
      case 'reject':
        return this.rejectProgramCommand(command.id, settings);
      case 'cancel':
        return this.cancelProgramCommand(command.id, settings);
    }
  }

  private async generateProgramCommand(
    savedSessionId: string | undefined,
    instruction: string | undefined,
    settings: ChatHistoryConnection['settings'],
    route: TaskRoute | undefined,
    signal: AbortSignal,
    progress: (text: string, attempt: number) => void,
    progressFromRecord: (record: ProgramGenerationRecord) => void,
  ): Promise<WorkspaceReply> {
    if (route === undefined) throw new WorkspaceSendError('route', WORKSPACE_ROUTE_REASON);
    const deadlineMs = this.now() + this.programMaxWallMs;
    const source =
      savedSessionId === undefined
        ? { kind: 'goal' as const, text: instruction ?? '' }
        : { kind: 'chat' as const, sessionId: savedSessionId };
    const request: ProgramGenerationRequest = {
      source,
      ...(savedSessionId !== undefined && instruction !== undefined ? { instruction } : {}),
      route,
      idempotencyKey: this.nextProgramIdempotencyKey(),
      budget: { maxWallMs: this.programMaxWallMs },
      deadlineAt: new Date(deadlineMs).toISOString(),
    };
    progress('Generating program...', 0);
    const record = await runProgramGeneration(settings, request, {
      signal,
      deadlineAt: request.deadlineAt,
      now: this.now,
      ...(this.programSleep === undefined ? {} : { sleep: this.programSleep }),
      ...(this.programPollBackoff === undefined ? {} : { backoff: this.programPollBackoff }),
      onSubmitted: progressFromRecord,
      onStatus: progressFromRecord,
    });
    return { text: formatProgramGeneration(record) };
  }

  private async showProgramCommand(
    generationId: string | undefined,
    settings: ChatHistoryConnection['settings'],
  ): Promise<WorkspaceReply> {
    if (generationId !== undefined) {
      return this.runProgramAction(() => settings.getProgramGeneration(generationId), generationId);
    }
    const { generations } = await settings.listProgramGenerations(1);
    const latest = generations[0];
    if (latest === undefined) return { text: 'No program generations yet.' };
    return { text: formatProgramGeneration(latest) };
  }

  private async listProgramCommand(
    limit: number,
    settings: ChatHistoryConnection['settings'],
  ): Promise<WorkspaceReply> {
    const { generations } = await settings.listProgramGenerations(limit);
    return { text: formatProgramGenerationList(generations) };
  }

  private async latestProgramId(
    settings: ChatHistoryConnection['settings'],
    matches: (record: ProgramGenerationRecord) => boolean,
  ): Promise<string | undefined> {
    const { generations } = await settings.listProgramGenerations(50);
    return generations.find(matches)?.id;
  }

  private async runProgramAction(
    action: () => Promise<ProgramGenerationRecord>,
    generationId: string,
  ): Promise<WorkspaceReply> {
    try {
      const record = await action();
      return { text: formatProgramGeneration(record) };
    } catch (error) {
      if (errorCode(error) === 'not_found') {
        return { text: formatProgramNotFound(generationId) };
      }
      throw error;
    }
  }

  private async applyProgramCommand(
    generationId: string | undefined,
    settings: ChatHistoryConnection['settings'],
  ): Promise<WorkspaceReply> {
    const target =
      generationId ?? (await this.latestProgramId(settings, (record) => record.status === 'ready'));
    if (target === undefined) return { text: formatNoReadyProgramGeneration('apply') };
    try {
      const record = await settings.applyProgramGeneration(target);
      return {
        text: formatProgramGeneration(record),
        ...(record.status === 'applied' ? { programApplied: true } : {}),
      };
    } catch (error) {
      if (errorCode(error) === 'not_found') {
        return { text: formatProgramNotFound(target) };
      }
      throw error;
    }
  }

  private async rejectProgramCommand(
    generationId: string | undefined,
    settings: ChatHistoryConnection['settings'],
  ): Promise<WorkspaceReply> {
    const target =
      generationId ?? (await this.latestProgramId(settings, (record) => record.status === 'ready'));
    if (target === undefined) return { text: formatNoReadyProgramGeneration('reject') };
    return this.runProgramAction(() => settings.rejectProgramGeneration(target), target);
  }

  private async cancelProgramCommand(
    generationId: string | undefined,
    settings: ChatHistoryConnection['settings'],
  ): Promise<WorkspaceReply> {
    const target =
      generationId ??
      (await this.latestProgramId(
        settings,
        (record) => record.status === 'queued' || record.status === 'running',
      ));
    if (target === undefined) return { text: formatNoActiveProgramGeneration() };
    return this.runProgramAction(() => settings.cancelProgramGeneration(target), target);
  }

  private prepareSavedRequest(
    sessionId: string,
    metadata: WorkspaceSendTurn,
    route: TaskRoute,
    text: string,
  ) {
    const now = this.now();
    for (const [key, pending] of this.savedRequests) {
      if (Date.parse(pending.deadlineAt) <= now) this.savedRequests.delete(key);
    }
    // Only an unchanged shell retry has the same message ids. Replay the exact wire request,
    // even if the live model selection or creation state changed after a lost response.
    const { learnerMessageId, assistantMessageId, create, goal, tutor } = metadata;
    const attemptKey = JSON.stringify([sessionId, learnerMessageId, assistantMessageId]);
    const prior = this.savedRequests.get(attemptKey);
    if (prior) return { attemptKey, request: prior };
    const turnId = chatId('turn');
    const request: TaskSubmitRequest = {
      purpose: CHAT_TASK_PURPOSE,
      messages: [{ role: 'user', content: clipMessage(text) }],
      route,
      chat: {
        sessionId,
        turnId,
        learnerMessageId,
        assistantMessageId,
        create,
        modelId: encodeLlmRouteId(route.configId, route.model),
        ...(goal === undefined ? {} : { goal }),
        ...(tutor === undefined
          ? {}
          : {
              tutor: {
                intent: tutor.intent,
                ...(tutor.stepId === undefined ? {} : { stepId: tutor.stepId }),
                ...(tutor.revision === undefined ? {} : { revision: tutor.revision }),
                ...(tutor.operationId === undefined ? {} : { operationId: tutor.operationId }),
                ...(tutor.widgets === undefined ? {} : { widgets: [...tutor.widgets] }),
              },
            }),
      },
      idempotencyKey: turnId,
      budget: { maxWallMs: this.maxWallMs },
      deadlineAt: new Date(now + this.maxWallMs).toISOString(),
    };
    this.savedRequests.set(attemptKey, request);
    return { attemptKey, request };
  }

  private prepareRequest(sessionId: string, route: TaskRoute, messages: TaskMessage[]) {
    const baseKey = chatIdempotencyKey(sessionId, route, messages);
    const now = this.now();
    const attemptKey = `${sessionId}\u0000${baseKey}`;
    let attemptCount = this.retiredKeys.get(attemptKey) ?? 0;
    let idempotencyKey = attemptCount === 0 ? baseKey : `${baseKey}-c${attemptCount}`;
    let deadlineMs = now + this.maxWallMs;
    const prior = this.pendingAttempts.get(attemptKey);
    if (prior !== undefined && prior.idempotencyKey === idempotencyKey) {
      if (prior.deadlineMs > now) {
        deadlineMs = prior.deadlineMs;
      } else {
        attemptCount += 1;
        this.retiredKeys.set(attemptKey, attemptCount);
        idempotencyKey = `${baseKey}-c${attemptCount}`;
      }
    }
    this.pendingAttempts.set(attemptKey, { idempotencyKey, deadlineMs });
    const request: TaskSubmitRequest = {
      purpose: CHAT_TASK_PURPOSE,
      messages,
      route,
      idempotencyKey,
      budget: { maxWallMs: this.maxWallMs },
      deadlineAt: new Date(deadlineMs).toISOString(),
    };
    return { attemptKey, request };
  }
}
