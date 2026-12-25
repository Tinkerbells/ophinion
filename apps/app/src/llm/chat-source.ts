// New file (not derived from Paseo): daemon-backed chat workspace source with one active turn
// per session, bounded deadlines, explicit route selection and safe public failures.

import {
  LLM_MESSAGES_MAX_COUNT,
  LLM_MESSAGE_MAX_LENGTH,
  LLM_TASK_MAX_WALL_MS,
  type TaskMessage,
  type TaskRoute,
  type TaskSubmitRequest,
} from '@ophinion/protocol/llm';
import {
  LlmSettingsError,
  SyncRpcError,
  decodeLlmRouteId,
  runLlmTask,
  taskContentStateFromResult,
  type LlmTaskOutcome,
  type LlmTaskPollBackoff,
  type LlmTaskSubmitClient,
  type TaskContentState,
  type TaskContentStream,
} from '@ophinion/client/llm';
import type {
  ComposerAttachment,
  ModelSelection,
  ShellMessage,
  ShellSessionSummary,
} from '@ophinion/ui';
import {
  WORKSPACE_BUDGET_REASON,
  WORKSPACE_BUSY_REASON,
  WORKSPACE_CANCELLED_REASON,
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
} from '../shell/workspace-source';

export const CHAT_TASK_PURPOSE = 'chat';
export const CHAT_TASK_MAX_WALL_MS = 120_000;
export const CHAT_SESSION_NOT_STORED_REASON = 'Chat sessions are kept in this window only.';

export interface ChatTaskRuntime {
  readonly taskClient: LlmTaskSubmitClient | null;
  reportChatUnauthorized(): void;
  /** Opens the ephemeral live content stream for an accepted task; null when unavailable. */
  openTaskContent?(taskId: string): TaskContentStream | null;
}

export interface DaemonChatWorkspaceOptions {
  readonly now?: () => number;
  readonly maxWallMs?: number;
  readonly pollBackoff?: LlmTaskPollBackoff;
}

interface ActiveTurn {
  readonly token: number;
  readonly signal: AbortSignal;
  binding: TaskContentStream | null;
  unsubscribeContent: (() => void) | null;
  lastUpdate: WorkspaceTurnUpdate | null;
  stopped: boolean;
  released: boolean;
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

function taskRole(role: ShellMessage['role']): TaskMessage['role'] {
  switch (role) {
    case 'learner':
      return 'user';
    case 'assistant':
      return 'assistant';
    case 'system':
      return 'system';
  }
}

function buildTaskMessages(history: readonly ShellMessage[], text: string): TaskMessage[] {
  const limit = Math.max(1, LLM_MESSAGES_MAX_COUNT - 1);
  const prior = history.slice(-limit);
  const messages: TaskMessage[] = [];
  for (const message of prior) {
    if (message.role === 'assistant' && message.status === 'stopped') continue;
    const content = clipMessage(message.text);
    if (content.trim().length === 0) continue;
    messages.push({ role: taskRole(message.role), content });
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
    messages: messages.map((message) => [message.role, message.content]),
  });
  const first = fnv1a(payload, 0x811c9dc5);
  const second = fnv1a(payload, 0x9e3779b9 ^ payload.length);
  return `chat-${first.toString(36)}-${second.toString(36)}-${payload.length.toString(36)}`;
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

function mapChatFailure(error: unknown, runtime: ChatTaskRuntime): WorkspaceSendError {
  if (error instanceof WorkspaceSendError) return error;
  if (error instanceof LlmSettingsError) {
    return mapCode(error.envelope.code, runtime, error);
  }
  if (error instanceof SyncRpcError) {
    return mapCode(error.envelope.code, runtime, error);
  }
  return new WorkspaceSendError('provider', WORKSPACE_PROVIDER_REASON, { cause: error });
}

function mapCode(code: string, runtime: ChatTaskRuntime, cause: unknown): WorkspaceSendError {
  if (code === 'unauthorized' || code === 'permission_denied') {
    runtime.reportChatUnauthorized();
    return new WorkspaceSendError('grant', WORKSPACE_GRANT_REASON, { cause });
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

/**
 * Chat workspace source over the shared LLM connection. Transcripts stay in `ShellModel`;
 * this source only submits conversations to daemon-configured providers and returns replies.
 */
export class DaemonChatWorkspaceSource implements WorkspaceSource {
  private readonly runtime: ChatTaskRuntime;
  private readonly now: () => number;
  private readonly maxWallMs: number;
  private readonly pollBackoff: LlmTaskPollBackoff | undefined;
  private readonly activeTurns = new Map<string, ActiveTurn>();
  /** Terminal attempts retire their idempotency key so a new send is not replayed as failed. */
  private readonly retiredKeys = new Map<string, number>();
  /** Keeps the exact deadline for retries of an uncertain (transport-failed) submission. */
  private readonly pendingAttempts = new Map<string, PendingAttempt>();
  private turnCounter = 0;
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
  }

  listSessions(): Promise<readonly ShellSessionSummary[]> {
    return Promise.resolve([]);
  }

  loadSession(): Promise<WorkspaceSession> {
    return Promise.reject(new Error(CHAT_SESSION_NOT_STORED_REASON));
  }

  async sendMessage(
    id: string,
    text: string,
    selection: ModelSelection,
    signal: AbortSignal,
    _attachments?: readonly ComposerAttachment[],
    history: readonly ShellMessage[] = [],
    observer?: WorkspaceTurnObserver,
  ): Promise<WorkspaceReply> {
    const existing = this.activeTurns.get(id);
    if (existing !== undefined && !existing.signal.aborted) {
      throw new WorkspaceSendError('busy', WORKSPACE_BUSY_REASON);
    }
    if (existing !== undefined) {
      existing.stop(false);
      this.activeTurns.delete(id);
    }
    if (this.disposed || signal.aborted) {
      throw new WorkspaceSendError('cancelled', WORKSPACE_CANCELLED_REASON);
    }
    const client = this.runtime.taskClient;
    if (client === null) {
      throw new WorkspaceSendError('provider', WORKSPACE_PROVIDER_REASON);
    }
    if (selection.modelId === undefined || selection.modelId.length === 0) {
      throw new WorkspaceSendError('route', WORKSPACE_ROUTE_REASON);
    }
    let route: TaskRoute;
    try {
      route = decodeLlmRouteId(selection.modelId);
    } catch {
      throw new WorkspaceSendError('route', WORKSPACE_ROUTE_REASON);
    }
    const messages = buildTaskMessages(history, text);
    const baseKey = chatIdempotencyKey(id, route, messages);
    const { attemptKey, idempotencyKey, deadlineMs } = this.prepareAttempt(id, baseKey);
    const deadlineAt = new Date(deadlineMs).toISOString();
    const request: TaskSubmitRequest = {
      purpose: CHAT_TASK_PURPOSE,
      messages,
      route,
      idempotencyKey,
      budget: { maxWallMs: this.maxWallMs },
      deadlineAt,
    };
    let finished = false;
    let retired = false;
    const retire = (): void => {
      if (finished || retired) return;
      retired = true;
      this.retiredKeys.set(attemptKey, (this.retiredKeys.get(attemptKey) ?? 0) + 1);
      this.pendingAttempts.delete(attemptKey);
    };
    const turn: ActiveTurn = {
      token: ++this.turnCounter,
      signal,
      binding: null,
      unsubscribeContent: null,
      lastUpdate: null,
      stopped: false,
      released: false,
      stop: (notifyObserver) => this.stopActiveTurn(turn, observer, notifyObserver),
    };
    const onAbort = (): void => {
      retire();
      turn.stop(true);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    this.activeTurns.set(id, turn);
    try {
      const outcome = await runLlmTask(client, request, {
        signal,
        deadlineAt,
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
      this.pendingAttempts.delete(attemptKey);
      this.completeTurnStream(turn, outcome, observer);
      return { text: outcome.result.text };
    } catch (error) {
      if (!this.isTurnActive(id, turn)) {
        retire();
        throw new WorkspaceSendError('cancelled', WORKSPACE_CANCELLED_REASON, { cause: error });
      }
      if (shouldRetireIdempotencyKey(error)) retire();
      throw mapChatFailure(error, this.runtime);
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

  private prepareAttempt(
    sessionId: string,
    baseKey: string,
  ): { readonly attemptKey: string; readonly idempotencyKey: string; readonly deadlineMs: number } {
    const attemptKey = `${sessionId}\u0000${baseKey}`;
    const now = this.now();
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
    return { attemptKey, idempotencyKey, deadlineMs };
  }
}
