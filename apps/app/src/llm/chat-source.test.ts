// New file (not derived from Paseo): tests for the daemon chat workspace source.

import { describe, expect, test, vi } from 'vitest';
import type {
  ChatTranscriptSnapshot,
  ExerciseAction,
  ExerciseActivity,
  ExerciseItem,
  ExerciseResult,
  LlmErrorEnvelope,
  StudyAction,
  StudyResult,
  StudyStep,
  TaskCancelResponse,
  TaskRecord,
  TaskStatus,
  TaskSubmitRequest,
  TaskSubmitResponse,
  TutorAccess,
  TutorProgramAction,
  TutorProgramReview,
} from '@ophinion/protocol/llm';
import type {
  ProgramGenerationListResult,
  ProgramGenerationRecord,
  ProgramGenerationRequest,
} from '@ophinion/protocol/program';
import {
  LLM_MESSAGES_MAX_COUNT,
  LLM_MESSAGE_MAX_LENGTH,
  TUTOR_RESPONSE_TEXT,
} from '@ophinion/protocol/llm';
import {
  LLM_ROUTE_ID_MAX_LENGTH,
  LlmSettingsError,
  SyncRpcError,
  encodeLlmRouteId,
  type LlmTaskSubmitClient,
  type ProgramGenerationPollBackoff,
  type TaskContentState,
  type TaskContentStream,
} from '@ophinion/client/llm';
import type { ShellMessage } from '@ophinion/ui';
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
  type WorkspaceTurnObserver,
  type WorkspaceTurnUpdate,
} from '../shell/workspace-source';
import { workspaceSession } from './chat-history';
import {
  CHAT_TASK_MAX_WALL_MS,
  CHAT_TASK_PURPOSE,
  DaemonChatWorkspaceSource,
  chatIdempotencyKey,
  type ChatTaskRuntime,
} from './chat-source';
import type { ChatHistoryConnection } from './connection';
import { PROGRAM_GOAL_REQUIRED_REASON } from './program-generation-commands';

vi.mock('@ophinion/ui', async () => {
  const slashCommands =
    await import('../../../../packages/ui/src/components/ui/shell/slash-commands');
  return { ...slashCommands };
});

const ROUTE_A = encodeLlmRouteId('provider-a', 'model-a');
const ROUTE_SLASH = encodeLlmRouteId('provider-a', 'org/model:latest');
const ROUTE_B = encodeLlmRouteId('provider-b', 'model-b');

const FAST_POLL = { initialMs: 1, maxMs: 2, factor: 1 };

function taskRecord(
  request: TaskSubmitRequest,
  id: string,
  status: TaskStatus,
  overrides: Partial<TaskRecord> = {},
): TaskRecord {
  const result =
    status === 'succeeded'
      ? {
          text: 'Assistant reply',
          usage: {
            inputTokens: null,
            outputTokens: null,
            totalTokens: null,
            costUsd: null,
            costKnown: false,
          },
        }
      : null;
  const error: LlmErrorEnvelope | null =
    status === 'failed'
      ? { code: 'llm_auth_failed', message: 'provider failed', retryable: false }
      : null;
  return {
    id,
    callerId: 'local',
    idempotencyKey: request.idempotencyKey,
    payloadHash: 'hash',
    purpose: request.purpose,
    request: {
      messages: request.messages,
      ...(request.chat ? { chat: request.chat } : {}),
      ...(request.route !== undefined ? { route: request.route } : {}),
      budget: request.budget,
      deadlineAt: request.deadlineAt,
    },
    routeSnapshot: {
      configId: request.route?.configId ?? 'provider-a',
      providerType: 'omp',
      model: request.route?.model ?? 'model-a',
      toolPolicy: { preapproved: [], unmatched: 'deny' },
      fallbacks: [],
    },
    budget: request.budget,
    deadlineAt: request.deadlineAt,
    status,
    attempts: 0,
    createdAt: '2026-12-25T00:00:00.000Z',
    result,
    error,
    usage: null,
    toolCalls: { total: 0, events: [] },
    permissionSummary: { requested: 0, allowed: 0, denied: 0, timedOut: 0 },
    workspaceId: null,
    schemaVersion: 1,
    ...overrides,
  };
}

interface SubmitScript {
  readonly response?: Promise<TaskSubmitResponse>;
  readonly error?: unknown;
}

interface TaskScript {
  readonly response?: Promise<{ task: TaskRecord }>;
  readonly error?: unknown;
}

class FakeTaskClient implements LlmTaskSubmitClient {
  readonly submissions: TaskSubmitRequest[] = [];
  readonly cancelled: string[] = [];
  readonly explicitStops: string[] = [];
  readonly queried: string[] = [];
  submitScript: ((request: TaskSubmitRequest) => SubmitScript) | null = null;
  taskScript: ((taskId: string, request: TaskSubmitRequest | undefined) => TaskScript) | null =
    null;
  private counter = 0;

  submitTask(request: TaskSubmitRequest): Promise<TaskSubmitResponse> {
    this.submissions.push(request);
    const script = this.submitScript?.(request);
    if (script?.error !== undefined) return Promise.reject(script.error);
    if (script?.response !== undefined) return script.response;
    this.counter += 1;
    return Promise.resolve({
      taskId: `task-${this.counter}`,
      status: 'running',
      deduplicated: false,
    });
  }

  getTask(taskId: string): Promise<{ task: TaskRecord }> {
    this.queried.push(taskId);
    const request = this.submissions.at(-1);
    const script = this.taskScript?.(taskId, request);
    if (script?.error !== undefined) return Promise.reject(script.error);
    if (script?.response !== undefined) return script.response;
    return Promise.resolve({
      task: taskRecord(request ?? emptyRequest(), taskId, 'succeeded'),
    });
  }

  cancelTask(taskId: string, chatStop?: boolean): Promise<TaskCancelResponse> {
    if (chatStop) this.explicitStops.push(taskId);
    this.cancelled.push(taskId);
    return Promise.resolve({ taskId, status: 'cancelled', cancelled: true });
  }
}

function emptyRequest(): TaskSubmitRequest {
  return {
    purpose: 'chat',
    messages: [{ role: 'user', content: 'hello' }],
    route: { configId: 'provider-a', model: 'model-a' },
    idempotencyKey: 'key',
    budget: { maxWallMs: 1000 },
    deadlineAt: new Date(Date.now() + 1000).toISOString(),
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (e: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = async (turns = 8): Promise<void> => {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
};

function contentState(overrides: Partial<TaskContentState> = {}): TaskContentState {
  return {
    attempt: 1,
    segment: 1,
    seq: 1,
    text: '',
    reasoning: '',
    status: 'running',
    truncated: false,
    ...overrides,
  };
}

function succeededTask(request: TaskSubmitRequest, id: string, text: string): TaskRecord {
  return taskRecord(request, id, 'succeeded', {
    result: {
      text,
      usage: {
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        costUsd: null,
        costKnown: false,
      },
    },
  });
}

class FakeTaskContentStream implements TaskContentStream {
  readonly taskId: string;
  closed = false;
  subscribeThrows = false;
  private readonly listeners = new Set<(state: TaskContentState) => void>();
  private state: TaskContentState | null = null;

  constructor(taskId: string) {
    this.taskId = taskId;
  }

  getState(): TaskContentState | null {
    return this.state;
  }

  subscribe(listener: (state: TaskContentState) => void): () => void {
    if (this.subscribeThrows) throw new Error('stream unavailable');
    this.listeners.add(listener);
    if (this.state !== null) listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(state: TaskContentState): void {
    if (this.closed) return;
    this.state = state;
    for (const listener of Array.from(this.listeners)) {
      if (!this.closed) listener(state);
    }
  }

  completeWithTask(task: TaskRecord): TaskContentState {
    const base = this.state;
    const next: TaskContentState = {
      attempt: base?.attempt ?? 0,
      segment: base?.segment ?? 0,
      seq: base?.seq ?? 0,
      text: task.status === 'succeeded' ? (task.result?.text ?? '') : (base?.text ?? ''),
      reasoning: base?.reasoning ?? '',
      status: task.status,
      truncated: base?.truncated ?? false,
    };
    this.state = next;
    this.closed = true;
    for (const listener of Array.from(this.listeners)) listener(next);
    this.listeners.clear();
    return next;
  }

  close(): void {
    this.closed = true;
    this.listeners.clear();
  }
}

class FakeRuntime implements ChatTaskRuntime {
  client: LlmTaskSubmitClient | null;
  chatHistory: ChatHistoryConnection | null = null;
  readonly unauthorizedCalls = vi.fn();
  readonly opened: string[] = [];
  opener: ((taskId: string) => TaskContentStream | null) | null = null;

  constructor(client: LlmTaskSubmitClient | null) {
    this.client = client;
  }

  get taskClient(): LlmTaskSubmitClient | null {
    return this.client;
  }

  reportChatUnauthorized(): void {
    this.unauthorizedCalls();
  }

  openTaskContent(taskId: string): TaskContentStream | null {
    this.opened.push(taskId);
    return this.opener?.(taskId) ?? null;
  }
}

function makeSource(
  client: FakeTaskClient | null,
  options: {
    maxWallMs?: number;
    openTaskContent?: (taskId: string) => TaskContentStream | null;
    chatHistory?: ChatHistoryConnection | null;
    programPollBackoff?: ProgramGenerationPollBackoff;
    programMaxWallMs?: number;
    programSleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  } = {},
): {
  readonly source: DaemonChatWorkspaceSource;
  readonly runtime: FakeRuntime;
} {
  const runtime = new FakeRuntime(client);
  runtime.chatHistory = options.chatHistory ?? null;
  if (options.openTaskContent !== undefined) runtime.opener = options.openTaskContent;
  const source = new DaemonChatWorkspaceSource(runtime, {
    pollBackoff: FAST_POLL,
    ...(options.maxWallMs !== undefined ? { maxWallMs: options.maxWallMs } : {}),
    ...(options.programPollBackoff !== undefined
      ? { programPollBackoff: options.programPollBackoff }
      : {}),
    ...(options.programMaxWallMs !== undefined
      ? { programMaxWallMs: options.programMaxWallMs }
      : {}),
    ...(options.programSleep !== undefined ? { programSleep: options.programSleep } : {}),
  });
  return { source, runtime };
}

const history: readonly ShellMessage[] = [
  { id: 'm1', role: 'learner', text: 'First question' },
  { id: 'm2', role: 'assistant', text: 'First answer' },
  { id: 'm3', role: 'system', text: 'Use short answers' },
];

const savedTurn = {
  create: false,
  learnerMessageId: 'learner-1',
  assistantMessageId: 'assistant-1',
};

function sendSaved(
  source: DaemonChatWorkspaceSource,
  signal: AbortSignal,
  observer?: WorkspaceTurnObserver,
) {
  return source.sendMessage(
    'session-1',
    'Hello',
    { modelId: ROUTE_A },
    signal,
    undefined,
    history,
    observer,
    savedTurn,
  );
}

describe('persisted daemon turns', () => {
  test('sends only the new learner text and adopts committed ids, authoritative text and context after streaming', async () => {
    const client = new FakeTaskClient();
    const poll = deferred<{ task: TaskRecord }>();
    client.taskScript = () => ({ response: poll.promise });
    const stream = new FakeTaskContentStream('task-1');
    const { source } = makeSource(client, { openTaskContent: () => stream });
    const onComplete = vi.fn();
    const metadata = { ...savedTurn, create: true, goal: 'Review algebra' };
    const reply = source.sendMessage(
      'session-1',
      'Hello',
      { modelId: ROUTE_SLASH, reasoningLevel: 'high' },
      new AbortController().signal,
      [{ id: 'private', name: 'draft', uri: 'file:///local' }],
      history,
      { onUpdate: vi.fn(), onComplete },
      metadata,
    );
    await flush();
    stream.emit(contentState({ text: 'Partial', reasoning: 'Private thought' }));
    const request = client.submissions[0]!;
    expect(request.messages).toEqual([{ role: 'user', content: 'Hello' }]);
    expect(request.chat).toEqual({
      ...metadata,
      sessionId: 'session-1',
      modelId: ROUTE_SLASH,
      turnId: expect.any(String),
    });
    expect(request.route).toEqual({
      configId: 'provider-a',
      model: 'org/model:latest',
      reasoningLevel: 'high',
    });
    expect(JSON.stringify(request)).not.toContain('file:///local');
    const task = succeededTask(request, 'task-1', 'Committed');
    task.result!.usage.totalTokens = 55;
    poll.resolve({ task });
    await expect(reply).resolves.toEqual({
      text: 'Committed',
      learnerMessageId: 'learner-1',
      assistantMessageId: 'assistant-1',
      contextUsedTokens: 55,
    });
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Committed', reasoning: 'Private thought' }),
    );
  });

  test('uncertain retry keeps the entire request, but identical new sends and reloads get distinct task keys', async () => {
    let now = Date.now();
    const client = new FakeTaskClient();
    const source = new DaemonChatWorkspaceSource(new FakeRuntime(client), { now: () => now });
    client.submitScript = () => ({
      error: new SyncRpcError({ code: 'unavailable', message: 'private', retryable: true }),
    });
    const signal = new AbortController().signal;
    await expect(sendSaved(source, signal)).rejects.toMatchObject({ kind: 'provider' });
    now += 500;
    client.submitScript = null;
    await sendSaved(source, signal);
    await sendSaved(source, signal);
    await sendSaved(makeSource(client).source, signal);
    const [first, retry, repeated, reloaded] = client.submissions;
    expect(retry).toEqual(first);
    expect(new Set([first, repeated, reloaded].map((r) => r?.chat?.turnId)).size).toBe(3);
    expect(new Set([first, repeated, reloaded].map((r) => r?.idempotencyKey)).size).toBe(3);
  });

  test('teardown leaves a late acceptance running, even before the first poll', async () => {
    const client = new FakeTaskClient();
    const submit = deferred<TaskSubmitResponse>();
    client.submitScript = () => ({ response: submit.promise });
    const { source } = makeSource(client);
    const controller = new AbortController();
    const pending = sendSaved(source, controller.signal);
    controller.abort();
    source.dispose();
    await expect(pending).rejects.toMatchObject({ kind: 'cancelled' });
    submit.resolve({ taskId: 'late', status: 'running', deduplicated: false });
    await flush();
    expect(client.cancelled).toEqual([]);
    expect(client.queried).toEqual([]);
  });

  test('cross-window conflict is reported as busy without the daemon diagnostic', async () => {
    const client = new FakeTaskClient();
    client.submitScript = () => ({
      error: new SyncRpcError({ code: 'conflict', message: 'private', retryable: false }),
    });
    await expect(
      sendSaved(makeSource(client).source, new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'busy', message: WORKSPACE_BUSY_REASON });
  });

  test.each(['pending', 'accepted'])(
    'Stop waits for the daemon cancellation of a %s submit',
    async (stage) => {
      const client = new FakeTaskClient();
      const submit = deferred<TaskSubmitResponse>();
      const cancel = deferred<TaskCancelResponse>();
      const submitResult: TaskSubmitResponse = {
        taskId: 'task-1',
        status: 'running',
        deduplicated: false,
      };
      if (stage === 'accepted') submit.resolve(submitResult);
      client.submitScript = () => ({ response: submit.promise });
      client.taskScript = () => ({ response: new Promise(() => {}) });
      const stop = vi.spyOn(client, 'cancelTask').mockReturnValue(cancel.promise);
      const { source } = makeSource(client);
      const controller = new AbortController();
      const settled = vi.fn();
      const pending = sendSaved(source, controller.signal).catch(settled);
      await flush();
      controller.abort('stop');
      await flush();
      if (stage === 'pending') submit.resolve(submitResult);
      await flush();
      expect(stop).toHaveBeenCalledExactlyOnceWith('task-1', true);
      expect(settled).not.toHaveBeenCalled();
      await expect(sendSaved(source, new AbortController().signal)).rejects.toMatchObject({
        kind: 'busy',
      });
      cancel.resolve({ taskId: 'task-1', status: 'cancelled', cancelled: true });
      await pending;
      expect(settled).toHaveBeenCalledWith(expect.objectContaining({ kind: 'cancelled' }));
    },
  );

  test.each([undefined, 'committed'])(
    'abort reason %s detaches polling without stopping accepted work',
    async (reason) => {
      const client = new FakeTaskClient();
      client.taskScript = () => ({ response: new Promise(() => {}) });
      const stream = new FakeTaskContentStream('task-1');
      const { source } = makeSource(client, { openTaskContent: () => stream });
      const controller = new AbortController();
      const onStopped = vi.fn();
      const pending = sendSaved(source, controller.signal, { onUpdate: vi.fn(), onStopped });
      await flush();
      stream.emit(contentState({ text: 'Partial' }));
      controller.abort(reason);
      source.dispose();
      await expect(pending).rejects.toMatchObject({ kind: 'cancelled' });
      expect(client.queried).toEqual(['task-1']);
      expect(client.cancelled).toEqual([]);
      expect(onStopped).not.toHaveBeenCalled();
      expect(stream.closed).toBe(true);
    },
  );

  test('Stop with reasoning alone does not fabricate a stopped assistant answer', async () => {
    const client = new FakeTaskClient();
    client.taskScript = () => ({ response: new Promise(() => {}) });
    const stream = new FakeTaskContentStream('task-1');
    const { source } = makeSource(client, { openTaskContent: () => stream });
    const controller = new AbortController();
    const onStopped = vi.fn();
    const pending = sendSaved(source, controller.signal, { onUpdate: vi.fn(), onStopped });
    await flush();
    stream.emit(contentState({ reasoning: 'Thinking' }));
    controller.abort('stop');
    await expect(pending).rejects.toMatchObject({ kind: 'cancelled' });
    expect(client.explicitStops).toEqual(['task-1']);
    expect(onStopped).not.toHaveBeenCalled();
  });
});

describe('DaemonChatWorkspaceSource', () => {
  test('submits a bounded first turn with the decoded explicit route and returns the reply', async () => {
    const client = new FakeTaskClient();
    const { source } = makeSource(client);
    const before = Date.now();
    const outcome = await source.sendMessage(
      'session-1',
      'Hello there',
      { modelId: ROUTE_A, reasoningLevel: 'xhigh' },
      new AbortController().signal,
    );

    expect(outcome).toEqual({ text: 'Assistant reply' });
    expect(client.submissions).toHaveLength(1);
    const request = client.submissions[0];
    expect(request).toMatchObject({
      purpose: CHAT_TASK_PURPOSE,
      messages: [{ role: 'user', content: 'Hello there' }],
      route: { configId: 'provider-a', model: 'model-a', reasoningLevel: 'xhigh' },
      budget: { maxWallMs: CHAT_TASK_MAX_WALL_MS },
    });
    expect(request?.idempotencyKey.length).toBeGreaterThan(0);
    expect(request?.idempotencyKey.length).toBeLessThanOrEqual(128);
    const deadline = Date.parse(request?.deadlineAt ?? '');
    expect(deadline).toBeGreaterThanOrEqual(before + CHAT_TASK_MAX_WALL_MS - 50);
    expect(deadline).toBeLessThanOrEqual(Date.now() + CHAT_TASK_MAX_WALL_MS + 50);
    expect(client.queried).toEqual(['task-1']);
  });

  test('decodes model ids containing slashes', async () => {
    const client = new FakeTaskClient();
    const { source } = makeSource(client);
    await source.sendMessage(
      'session-1',
      'Hello',
      { modelId: ROUTE_SLASH },
      new AbortController().signal,
    );
    expect(client.submissions[0]?.route).toEqual({
      configId: 'provider-a',
      model: 'org/model:latest',
    });
    expect(ROUTE_SLASH.length).toBeLessThanOrEqual(LLM_ROUTE_ID_MAX_LENGTH);
  });

  test('maps prior history, clips message bounds and preserves order before the new message', async () => {
    const client = new FakeTaskClient();
    const { source } = makeSource(client);
    await source.sendMessage(
      'session-1',
      'Follow-up',
      { modelId: ROUTE_A },
      new AbortController().signal,
      undefined,
      history,
    );
    expect(client.submissions[0]?.messages).toEqual([
      { role: 'user', content: 'First question' },
      { role: 'assistant', content: 'First answer' },
      { role: 'system', content: 'Use short answers' },
      { role: 'user', content: 'Follow-up' },
    ]);

    const many: ShellMessage[] = Array.from(
      { length: LLM_MESSAGES_MAX_COUNT + 20 },
      (_, index) => ({
        id: `m-${index}`,
        role: index % 2 === 0 ? 'learner' : 'assistant',
        text: `message ${index} ${'x'.repeat(LLM_MESSAGE_MAX_LENGTH + 20)}`,
      }),
    );
    await source.sendMessage(
      'session-1',
      'Newest',
      { modelId: ROUTE_A },
      new AbortController().signal,
      undefined,
      many,
    );
    const bounded = client.submissions[1]?.messages ?? [];
    expect(bounded).toHaveLength(LLM_MESSAGES_MAX_COUNT);
    expect(bounded.at(-1)).toEqual({ role: 'user', content: 'Newest' });
    expect(bounded[0]?.content.length).toBeLessThanOrEqual(LLM_MESSAGE_MAX_LENGTH);
  });

  test('uses per-session model routes and conversation-scoped idempotency keys', async () => {
    const client = new FakeTaskClient();
    const { source } = makeSource(client);
    await source.sendMessage(
      'session-a',
      'Same text',
      { modelId: ROUTE_A },
      new AbortController().signal,
    );
    await source.sendMessage(
      'session-b',
      'Same text',
      { modelId: ROUTE_B },
      new AbortController().signal,
    );
    await source.sendMessage(
      'session-a',
      'Same text',
      { modelId: ROUTE_A },
      new AbortController().signal,
    );
    await source.sendMessage(
      'session-a',
      'Same text',
      { modelId: ROUTE_A },
      new AbortController().signal,
      undefined,
      history,
    );

    expect(client.submissions[0]?.route).toEqual({ configId: 'provider-a', model: 'model-a' });
    expect(client.submissions[1]?.route).toEqual({ configId: 'provider-b', model: 'model-b' });
    expect(client.submissions[0]?.idempotencyKey).toBe(client.submissions[2]?.idempotencyKey);
    expect(client.submissions[0]?.idempotencyKey).not.toBe(client.submissions[1]?.idempotencyKey);
    expect(client.submissions[0]?.idempotencyKey).not.toBe(client.submissions[3]?.idempotencyKey);
    expect(
      chatIdempotencyKey('session-a', { configId: 'provider-a', model: 'model-a' }, [
        { role: 'user', content: 'Same text' },
      ]),
    ).toBe(client.submissions[0]?.idempotencyKey);
  });

  test('allows one active turn per session and rejects duplicate concurrent submit', async () => {
    const client = new FakeTaskClient();
    const firstSubmit = deferred<TaskSubmitResponse>();
    let first = true;
    client.submitScript = () => {
      if (first) {
        first = false;
        return { response: firstSubmit.promise };
      }
      return {};
    };
    const { source } = makeSource(client);
    const controller = new AbortController();
    const running = source.sendMessage(
      'session-1',
      'First',
      { modelId: ROUTE_A },
      controller.signal,
    );
    await expect(
      source.sendMessage('session-1', 'Duplicate', { modelId: ROUTE_A }, controller.signal),
    ).rejects.toMatchObject({ kind: 'busy', message: WORKSPACE_BUSY_REASON });
    expect(client.submissions).toHaveLength(1);

    const other = source.sendMessage(
      'session-2',
      'Other session',
      { modelId: ROUTE_B },
      new AbortController().signal,
    );
    expect(client.submissions).toHaveLength(2);
    firstSubmit.resolve({ taskId: 'task-1', status: 'running', deduplicated: false });
    await Promise.all([running, other]);
    expect(client.submissions).toHaveLength(2);
  });

  test('aborting cancels the daemon task and a late submit result is ignored', async () => {
    const client = new FakeTaskClient();
    const submit = deferred<TaskSubmitResponse>();
    client.submitScript = () => ({ response: submit.promise });
    const { source } = makeSource(client);
    const controller = new AbortController();
    const pending = source.sendMessage(
      'session-1',
      'Stop me',
      { modelId: ROUTE_A },
      controller.signal,
    );
    await flush();
    controller.abort();
    submit.resolve({ taskId: 'task-late', status: 'running', deduplicated: false });
    await expect(pending).rejects.toMatchObject({ kind: 'cancelled' });
    await flush();
    expect(client.cancelled).toContain('task-late');
  });

  test('retires cancelled and failed idempotency keys so a user retry starts a fresh task', async () => {
    const client = new FakeTaskClient();
    const firstSubmit = deferred<TaskSubmitResponse>();
    let calls = 0;
    client.submitScript = () => {
      calls += 1;
      if (calls === 1) return { response: firstSubmit.promise };
      if (calls === 2) {
        return {
          error: new LlmSettingsError({
            code: 'llm_auth_failed',
            message: 'Provider failed',
            retryable: false,
          }),
        };
      }
      return {};
    };
    const { source } = makeSource(client);
    const base = chatIdempotencyKey('session-1', { configId: 'provider-a', model: 'model-a' }, [
      { role: 'user', content: 'Hello' },
    ]);

    const controller = new AbortController();
    const first = source.sendMessage('session-1', 'Hello', { modelId: ROUTE_A }, controller.signal);
    await flush();
    controller.abort();
    firstSubmit.resolve({ taskId: 'task-late', status: 'running', deduplicated: false });
    await expect(first).rejects.toMatchObject({ kind: 'cancelled' });
    await flush();
    expect(client.submissions[0]?.idempotencyKey).toBe(base);

    await expect(
      source.sendMessage('session-1', 'Hello', { modelId: ROUTE_A }, new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'provider' });
    expect(client.submissions[1]?.idempotencyKey).toBe(`${base}-c1`);

    await source.sendMessage(
      'session-1',
      'Hello',
      { modelId: ROUTE_A },
      new AbortController().signal,
    );
    expect(client.submissions[2]?.idempotencyKey).toBe(`${base}-c2`);
    expect(client.submissions[2]?.idempotencyKey.length).toBeLessThanOrEqual(128);
  });

  test('reuses key and deadline for uncertain retries and renews them after expiry', async () => {
    let clock = 1_000_000;
    const client = new FakeTaskClient();
    let calls = 0;
    client.submitScript = () => {
      calls += 1;
      if (calls <= 2) {
        return {
          error: new SyncRpcError({
            code: 'unavailable',
            message: 'offline',
            retryable: true,
          }),
        };
      }
      return {};
    };
    const source = new DaemonChatWorkspaceSource(new FakeRuntime(client), {
      pollBackoff: FAST_POLL,
      now: () => clock,
      maxWallMs: 1000,
    });

    await expect(
      source.sendMessage('session-1', 'Hello', { modelId: ROUTE_A }, new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'provider' });
    const first = client.submissions[0];
    expect(first?.idempotencyKey).toBe(
      chatIdempotencyKey('session-1', { configId: 'provider-a', model: 'model-a' }, [
        { role: 'user', content: 'Hello' },
      ]),
    );

    clock += 400;
    await expect(
      source.sendMessage('session-1', 'Hello', { modelId: ROUTE_A }, new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'provider' });
    const second = client.submissions[1];
    expect(second?.idempotencyKey).toBe(first?.idempotencyKey);
    expect(second?.deadlineAt).toBe(first?.deadlineAt);

    clock += 1000;
    await source.sendMessage(
      'session-1',
      'Hello',
      { modelId: ROUTE_A },
      new AbortController().signal,
    );
    const third = client.submissions[2];
    expect(third?.idempotencyKey).toBe(`${first?.idempotencyKey ?? ''}-c1`);
    expect(Date.parse(third?.deadlineAt ?? '')).toBe(clock + 1000);
  });

  test('cancels a running task while polling and ignores its late terminal result', async () => {
    const client = new FakeTaskClient();
    const poll = deferred<{ task: TaskRecord }>();
    client.taskScript = () => ({ response: poll.promise });
    const { source } = makeSource(client);
    const controller = new AbortController();
    const pending = source.sendMessage(
      'session-1',
      'Poll me',
      { modelId: ROUTE_A },
      controller.signal,
    );
    await flush();
    controller.abort();
    poll.resolve({
      task: taskRecord(emptyRequest(), 'task-1', 'succeeded'),
    });
    await expect(pending).rejects.toMatchObject({ kind: 'cancelled' });
    await flush();
    expect(client.cancelled).toContain('task-1');
  });

  test('maps access, route, timeout, budget and provider failures to safe bounded reasons', async () => {
    const unauthorizedClient = new FakeTaskClient();
    unauthorizedClient.submitScript = () => ({
      error: new LlmSettingsError({
        code: 'unauthorized',
        message: 'Caller is not granted llm.generate secret=/home/secret',
        retryable: false,
      }),
    });
    const { source: unauthorizedSource, runtime } = makeSource(unauthorizedClient);
    await expect(
      unauthorizedSource.sendMessage(
        'session-1',
        'Hi',
        { modelId: ROUTE_A },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      kind: 'grant',
      message: WORKSPACE_GRANT_REASON,
    });
    expect(runtime.unauthorizedCalls).toHaveBeenCalledTimes(1);

    const routeClient = new FakeTaskClient();
    routeClient.submitScript = () => ({
      error: new LlmSettingsError({
        code: 'provider_not_configured',
        message: 'Provider configuration missing',
        retryable: false,
      }),
    });
    const { source: routeSource } = makeSource(routeClient);
    await expect(
      routeSource.sendMessage(
        'session-1',
        'Hi',
        { modelId: ROUTE_A },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ kind: 'route', message: WORKSPACE_ROUTE_REASON });

    const providerClient = new FakeTaskClient();
    providerClient.submitScript = () => ({
      error: new LlmSettingsError({
        code: 'llm_auth_failed',
        message: 'raw provider body token=abc /home/secret',
        retryable: false,
      }),
    });
    const { source: providerSource } = makeSource(providerClient);
    const providerError = await providerSource
      .sendMessage('session-1', 'Hi', { modelId: ROUTE_A }, new AbortController().signal)
      .catch((error: unknown) => error);
    expect(providerError).toBeInstanceOf(WorkspaceSendError);
    expect(providerError).toMatchObject({ kind: 'provider', message: WORKSPACE_PROVIDER_REASON });
    expect((providerError as Error).message).not.toContain('token');
    expect((providerError as Error).message).not.toContain('/home');

    const budgetClient = new FakeTaskClient();
    budgetClient.submitScript = () => ({
      error: new LlmSettingsError({
        code: 'llm_budget_exhausted',
        message: 'Budget exhausted',
        retryable: false,
      }),
    });
    const { source: budgetSource } = makeSource(budgetClient);
    await expect(
      budgetSource.sendMessage(
        'session-1',
        'Hi',
        { modelId: ROUTE_A },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ kind: 'budget', message: WORKSPACE_BUDGET_REASON });

    const transportClient = new FakeTaskClient();
    transportClient.submitScript = () => ({
      error: new SyncRpcError({
        code: 'unavailable',
        message: 'Not connected token=abc',
        retryable: true,
      }),
    });
    const { source: transportSource } = makeSource(transportClient);
    await expect(
      transportSource.sendMessage(
        'session-1',
        'Hi',
        { modelId: ROUTE_A },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ kind: 'provider', message: WORKSPACE_PROVIDER_REASON });
  });

  test('reports a bounded timeout when the task deadline passes', async () => {
    const client = new FakeTaskClient();
    client.taskScript = () => ({
      response: new Promise(() => {
        // The task never reaches a terminal state; the local deadline must end the wait.
      }),
    });
    const { source } = makeSource(client, { maxWallMs: 25 });
    await expect(
      source.sendMessage('session-1', 'Slow', { modelId: ROUTE_A }, new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'timeout', message: WORKSPACE_TIMEOUT_REASON });
  });

  test('rejects missing connection, missing model and malformed route ids safely', async () => {
    const { source: offline } = makeSource(null);
    await expect(
      offline.sendMessage('session-1', 'Hi', { modelId: ROUTE_A }, new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'provider', message: WORKSPACE_PROVIDER_REASON });

    const client = new FakeTaskClient();
    const { source } = makeSource(client);
    await expect(
      source.sendMessage('session-1', 'Hi', {}, new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'route', message: WORKSPACE_ROUTE_REASON });
    await expect(
      source.sendMessage(
        'session-1',
        'Hi',
        { modelId: 'not-a-route' },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ kind: 'route', message: WORKSPACE_ROUTE_REASON });
    expect(client.submissions).toEqual([]);
  });

  test('streams live text and reasoning and completes with the authoritative reply', async () => {
    const client = new FakeTaskClient();
    const poll = deferred<{ task: TaskRecord }>();
    client.taskScript = () => ({ response: poll.promise });
    const stream = new FakeTaskContentStream('task-1');
    const { source, runtime } = makeSource(client, {
      openTaskContent: (taskId) => (taskId === 'task-1' ? stream : null),
    });
    const updates: WorkspaceTurnUpdate[] = [];
    const completed: WorkspaceTurnUpdate[] = [];
    const observer: WorkspaceTurnObserver = {
      onUpdate: (update) => updates.push(update),
      onComplete: (update) => completed.push(update),
    };
    const pending = source.sendMessage(
      'session-1',
      'Hello',
      { modelId: ROUTE_A },
      new AbortController().signal,
      undefined,
      [],
      observer,
    );
    await flush();
    expect(runtime.opened).toEqual(['task-1']);
    stream.emit(contentState({ seq: 1, text: 'Hel' }));
    stream.emit(contentState({ seq: 2, text: 'Hello', reasoning: 'Plan' }));
    stream.emit(contentState({ seq: 2, text: 'Hello', reasoning: 'Plan' }));
    expect(updates).toHaveLength(2);
    expect(updates[1]).toMatchObject({
      attempt: 1,
      segment: 1,
      seq: 2,
      text: 'Hello',
      reasoning: 'Plan',
      truncated: false,
    });
    expect(completed).toEqual([]);

    poll.resolve({
      task: succeededTask(client.submissions[0] ?? emptyRequest(), 'task-1', 'Final reply'),
    });
    await expect(pending).resolves.toEqual({ text: 'Final reply' });
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      text: 'Final reply',
      reasoning: 'Plan',
      seq: 2,
    });
    expect(stream.closed).toBe(true);
    expect(runtime.opened).toEqual(['task-1']);
  });

  test('Stop cancels the task, reports the stopped partial and ignores late stream or terminal updates', async () => {
    const client = new FakeTaskClient();
    const poll = deferred<{ task: TaskRecord }>();
    client.taskScript = () => ({ response: poll.promise });
    const stream = new FakeTaskContentStream('task-1');
    const { source } = makeSource(client, { openTaskContent: () => stream });
    const updates: WorkspaceTurnUpdate[] = [];
    const stopped: WorkspaceTurnUpdate[] = [];
    const completed: WorkspaceTurnUpdate[] = [];
    const observer: WorkspaceTurnObserver = {
      onUpdate: (update) => updates.push(update),
      onComplete: (update) => completed.push(update),
      onStopped: (update) => stopped.push(update),
    };
    const controller = new AbortController();
    const pending = source.sendMessage(
      'session-1',
      'Stop me',
      { modelId: ROUTE_A },
      controller.signal,
      undefined,
      [],
      observer,
    );
    await flush();
    stream.emit(contentState({ seq: 1, text: 'Partial', reasoning: 'Thought' }));
    expect(updates).toHaveLength(1);
    controller.abort();
    expect(stopped).toHaveLength(1);
    expect(stopped[0]).toMatchObject({ text: 'Partial', reasoning: 'Thought' });
    expect(stream.closed).toBe(true);
    stream.emit(contentState({ seq: 2, text: 'Late' }));
    expect(updates).toHaveLength(1);
    poll.resolve({
      task: succeededTask(client.submissions[0] ?? emptyRequest(), 'task-1', 'Late result'),
    });
    await expect(pending).rejects.toMatchObject({ kind: 'cancelled' });
    await flush();
    expect(client.cancelled).toContain('task-1');
    expect(completed).toEqual([]);
    expect(updates).toHaveLength(1);
    expect(stopped).toHaveLength(1);
  });

  test('Stop before any content does not emit a stopped marker', async () => {
    const client = new FakeTaskClient();
    const poll = deferred<{ task: TaskRecord }>();
    client.taskScript = () => ({ response: poll.promise });
    const stream = new FakeTaskContentStream('task-1');
    const { source } = makeSource(client, { openTaskContent: () => stream });
    const stopped: WorkspaceTurnUpdate[] = [];
    const observer: WorkspaceTurnObserver = {
      onUpdate: () => {},
      onStopped: (update) => stopped.push(update),
    };
    const controller = new AbortController();
    const pending = source.sendMessage(
      'session-1',
      'Stop early',
      { modelId: ROUTE_A },
      controller.signal,
      undefined,
      [],
      observer,
    );
    await flush();
    stream.emit(contentState({ seq: 0, text: '', reasoning: '' }));
    controller.abort();
    expect(stopped).toEqual([]);
    expect(stream.closed).toBe(true);
    await expect(pending).rejects.toMatchObject({ kind: 'cancelled' });
    await flush();
    expect(client.cancelled).toContain('task-1');
  });

  test('falls back to polled final-only replies when streaming is unavailable or fails', async () => {
    const client = new FakeTaskClient();
    const observerUpdates: WorkspaceTurnUpdate[] = [];
    const observerComplete: WorkspaceTurnUpdate[] = [];
    const observer: WorkspaceTurnObserver = {
      onUpdate: (update) => observerUpdates.push(update),
      onComplete: (update) => observerComplete.push(update),
    };
    const { source } = makeSource(client, { openTaskContent: () => null });
    await expect(
      source.sendMessage(
        'session-1',
        'Hello',
        { modelId: ROUTE_A },
        new AbortController().signal,
        undefined,
        [],
        observer,
      ),
    ).resolves.toEqual({ text: 'Assistant reply' });
    expect(observerUpdates).toEqual([]);
    expect(observerComplete).toEqual([
      {
        attempt: 0,
        segment: 0,
        seq: 0,
        text: 'Assistant reply',
        reasoning: '',
        truncated: false,
      },
    ]);

    const brokenClient = new FakeTaskClient();
    const brokenStream = new FakeTaskContentStream('task-1');
    brokenStream.subscribeThrows = true;
    const broken = makeSource(brokenClient, { openTaskContent: () => brokenStream });
    const brokenUpdates: WorkspaceTurnUpdate[] = [];
    await expect(
      broken.source.sendMessage(
        'session-1',
        'Hello',
        { modelId: ROUTE_A },
        new AbortController().signal,
        undefined,
        [],
        {
          onUpdate: (update) => brokenUpdates.push(update),
        },
      ),
    ).resolves.toEqual({ text: 'Assistant reply' });
    expect(broken.runtime.opened).toEqual(['task-1']);
    expect(brokenStream.closed).toBe(true);
    expect(brokenUpdates).toEqual([]);
  });

  test('releases the stream on failure and keeps the safe failure mapping', async () => {
    const client = new FakeTaskClient();
    const poll = deferred<{ task: TaskRecord }>();
    client.taskScript = () => ({ response: poll.promise });
    const stream = new FakeTaskContentStream('task-1');
    const { source } = makeSource(client, { openTaskContent: () => stream });
    const updates: WorkspaceTurnUpdate[] = [];
    const pending = source.sendMessage(
      'session-1',
      'Fail me',
      { modelId: ROUTE_A },
      new AbortController().signal,
      undefined,
      [],
      {
        onUpdate: (update) => updates.push(update),
      },
    );
    await flush();
    stream.emit(contentState({ seq: 1, text: 'partial' }));
    poll.resolve({ task: taskRecord(client.submissions[0] ?? emptyRequest(), 'task-1', 'failed') });
    await expect(pending).rejects.toMatchObject({
      kind: 'provider',
      message: WORKSPACE_PROVIDER_REASON,
    });
    expect(stream.closed).toBe(true);
    expect(updates).toHaveLength(1);
  });

  test('dispose closes active streams and ignores late updates and results', async () => {
    const client = new FakeTaskClient();
    const poll = deferred<{ task: TaskRecord }>();
    client.taskScript = () => ({ response: poll.promise });
    const stream = new FakeTaskContentStream('task-1');
    const { source } = makeSource(client, { openTaskContent: () => stream });
    const updates: WorkspaceTurnUpdate[] = [];
    const completed: WorkspaceTurnUpdate[] = [];
    const pending = source.sendMessage(
      'session-1',
      'Dispose me',
      { modelId: ROUTE_A },
      new AbortController().signal,
      undefined,
      [],
      {
        onUpdate: (update) => updates.push(update),
        onComplete: (update) => completed.push(update),
      },
    );
    await flush();
    stream.emit(contentState({ seq: 1, text: 'partial' }));
    source.dispose();
    expect(stream.closed).toBe(true);
    stream.emit(contentState({ seq: 2, text: 'late' }));
    poll.resolve({
      task: succeededTask(client.submissions[0] ?? emptyRequest(), 'task-1', 'Late'),
    });
    await expect(pending).rejects.toMatchObject({ kind: 'cancelled' });
    expect(updates).toHaveLength(1);
    expect(completed).toEqual([]);
  });

  test('disconnected history cannot be mistaken for an empty session list', async () => {
    const { source } = makeSource(null);
    await expect(source.listSessions()).rejects.toThrow('Saved chat history is unavailable');
    await expect(source.loadSession('missing')).rejects.toThrow(
      'Saved chat history is unavailable',
    );
  });
});

const readyDocument = {
  schemaVersion: 1 as const,
  program: 'interview-prep',
  concepts: [{ id: 'scope', title: 'Scope', topic: 'javascript', prerequisites: [] }],
};

const readyDiff = {
  concepts: [
    {
      id: 'scope',
      status: 'created' as const,
      fields: {},
      prerequisites: { added: [], removed: [] },
    },
  ],
  created: ['scope'],
  updated: [],
  unchanged: [],
  prerequisitesChanged: [],
  summary: { created: 1, updated: 0, unchanged: 0, prerequisitesChanged: 0 },
};

function programState(
  status: ProgramGenerationRecord['status'],
  overrides: Partial<ProgramGenerationRecord> = {},
): ProgramGenerationRecord {
  return {
    id: 'generation-1',
    source: { kind: 'chat', chatSessionId: 'session-1' },
    status,
    attempts: status === 'queued' ? 0 : 1,
    maxAttempts: 2,
    createdAt: '2026-12-26T12:00:00.000Z',
    updatedAt: '2026-12-26T12:00:00.000Z',
    ...overrides,
  };
}

function programReady(overrides: Partial<ProgramGenerationRecord> = {}): ProgramGenerationRecord {
  return programState('ready', { document: readyDocument, diff: readyDiff, ...overrides });
}

class FakeProgramSettings {
  readonly submissions: ProgramGenerationRequest[] = [];
  readonly studyActions: StudyAction[] = [];
  readonly activeLookups: { sessionId?: string }[] = [];
  studyResult: StudyResult = {};
  activeResult: StudyResult = {};
  readonly exerciseActions: ExerciseAction[] = [];
  exerciseResult: ExerciseResult = {};
  readonly gets: string[] = [];
  readonly lists: number[] = [];
  readonly cancels: string[] = [];
  readonly applies: string[] = [];
  readonly rejects: string[] = [];
  submitResult: ProgramGenerationRecord = programReady();
  submitError: unknown;
  submitScript: ((request: ProgramGenerationRequest) => Promise<ProgramGenerationRecord>) | null =
    null;
  getScript: ((id: string) => Promise<ProgramGenerationRecord>) | null = null;
  listScript: ((limit?: number) => Promise<ProgramGenerationListResult>) | null = null;
  cancelScript: ((id: string) => Promise<ProgramGenerationRecord>) | null = null;
  applyScript: ((id: string) => Promise<ProgramGenerationRecord>) | null = null;
  rejectScript: ((id: string) => Promise<ProgramGenerationRecord>) | null = null;
  readonly tutorActions: TutorProgramAction[] = [];
  readonly accessLookups: { modelId: string }[] = [];
  readonly accessUpdates: {
    modelId: string;
    enabled: boolean;
    discoverWidgets?: boolean;
  }[] = [];
  access: TutorAccess = { enabled: false, available: true };
  tutorScript: ((action: TutorProgramAction) => Promise<TutorProgramReview>) | null = null;
  getTutorAccessScript: ((args: { modelId: string }) => Promise<TutorAccess>) | null = null;
  setTutorAccessScript:
    ((args: { modelId: string; enabled: boolean }) => Promise<TutorAccess>) | null = null;

  async updateChatSession(): Promise<never> {
    throw new Error('unused');
  }

  async forkChatSession(): Promise<never> {
    throw new Error('unused');
  }

  async deleteChatSession(): Promise<never> {
    throw new Error('unused');
  }

  async studyAction(action: StudyAction): Promise<StudyResult> {
    this.studyActions.push(action);
    return this.studyResult;
  }

  async exerciseAction(args: ExerciseAction): Promise<ExerciseResult> {
    this.exerciseActions.push(args);
    return this.exerciseResult;
  }

  async getActiveStudyStep(args: { sessionId?: string } = {}): Promise<StudyResult> {
    this.activeLookups.push(args);
    return this.activeResult;
  }

  async getTutorAccess(args: { modelId: string }): Promise<TutorAccess> {
    this.accessLookups.push(args);
    if (this.getTutorAccessScript !== null) return this.getTutorAccessScript(args);
    return this.access;
  }

  async setTutorAccess(args: {
    modelId: string;
    enabled: boolean;
    discoverWidgets?: boolean;
  }): Promise<TutorAccess> {
    this.accessUpdates.push(args);
    if (this.setTutorAccessScript !== null) return this.setTutorAccessScript(args);
    this.access = {
      ...this.access,
      enabled: args.enabled,
      ...(args.discoverWidgets === undefined ? {} : { discoverWidgets: args.discoverWidgets }),
    };
    return this.access;
  }

  async tutorProgramAction(action: TutorProgramAction): Promise<TutorProgramReview> {
    this.tutorActions.push(action);
    if (this.tutorScript !== null) return this.tutorScript(action);
    return {
      program: {
        sessionId: action.sessionId,
        messageId: action.messageId,
        generationId: 'generation-1',
        status: 'queued',
        updatedAt: new Date(0).toISOString(),
      },
      record: programState('queued', { id: 'generation-1' }),
    };
  }

  async submitProgramGeneration(
    request: ProgramGenerationRequest,
  ): Promise<ProgramGenerationRecord> {
    this.submissions.push(request);
    if (this.submitError !== undefined) throw this.submitError;
    if (this.submitScript !== null) return this.submitScript(request);
    return this.submitResult;
  }

  async getProgramGeneration(id: string): Promise<ProgramGenerationRecord> {
    this.gets.push(id);
    if (this.getScript !== null) return this.getScript(id);
    return programState('ready', { id });
  }

  async listProgramGenerations(limit?: number): Promise<ProgramGenerationListResult> {
    if (limit !== undefined) this.lists.push(limit);
    if (this.listScript !== null) return this.listScript(limit);
    return { generations: [] };
  }

  async cancelProgramGeneration(id: string): Promise<ProgramGenerationRecord> {
    this.cancels.push(id);
    if (this.cancelScript !== null) return this.cancelScript(id);
    return programState('cancelled', {
      id,
      attempts: 1,
      source: { kind: 'chat', chatSessionId: 'session-1' },
    });
  }

  async applyProgramGeneration(id: string): Promise<ProgramGenerationRecord> {
    this.applies.push(id);
    if (this.applyScript !== null) return this.applyScript(id);
    return programReady({ id, status: 'applied', appliedSyncId: 7 });
  }

  async rejectProgramGeneration(id: string): Promise<ProgramGenerationRecord> {
    this.rejects.push(id);
    if (this.rejectScript !== null) return this.rejectScript(id);
    return programReady({ id, status: 'rejected' });
  }
}

function programConnection(settings: FakeProgramSettings): ChatHistoryConnection {
  const connectionSettings: ChatHistoryConnection['settings'] = settings;
  return {
    identity: 'daemon-program-test',
    settings: connectionSettings,
    openSessions: () => {
      throw new Error('unused');
    },
    openTranscript: () => {
      throw new Error('unused');
    },
  };
}

function sendProgram(
  source: DaemonChatWorkspaceSource,
  text: string,
  options: {
    readonly signal?: AbortSignal;
    readonly observer?: WorkspaceTurnObserver;
  } = {},
): Promise<WorkspaceReply> {
  return source.sendMessage(
    'session-1',
    text,
    { modelId: ROUTE_A, reasoningLevel: 'high' },
    options.signal ?? new AbortController().signal,
    undefined,
    history,
    options.observer,
    savedTurn,
  );
}

describe('DaemonChatWorkspaceSource study and applied programs', () => {
  function studyStep(overrides: Partial<StudyStep> = {}): StudyStep {
    return {
      id: 'step-1',
      sessionId: 'session-1',
      conceptId: 'concept-1',
      conceptVersion: 'v1',
      title: 'Scope',
      topic: 'javascript',
      prompt: 'Explain Scope from memory.',
      mode: 'recall',
      reason: 'new',
      phase: 'awaiting_answer',
      revision: 1,
      revealed: false,
      ...overrides,
    };
  }

  function exerciseActivity(): ExerciseActivity {
    const item: ExerciseItem = {
      questionId: 'question-1',
      questionRevision: 1,
      conceptId: 'concept-1',
      conceptVersion: 'v1',
      title: 'Scope',
      mode: 'recall',
      format: 'answer',
      origin: 'manual',
      repeat: false,
      document: {
        version: 1,
        occurrenceId: 'occ-exercise-1',
        blocks: [
          { id: 'block-1', kind: 'markdown', text: 'Explain scope.' },
          { id: 'block-2', kind: 'answer', label: 'Your explanation' },
          { id: 'block-3', kind: 'submit' },
        ],
      },
      reasoning: [],
      reasons: [],
      assistance: 'none',
    };
    return { kind: 'practice', stage: 'answer', items: [item], index: 0, part: 0 };
  }

  test('delegates study actions and active lookups to settings and reports offline state', async () => {
    const settings = new FakeProgramSettings();
    settings.studyResult = { empty: 'nothing_due' };
    settings.activeResult = {
      step: studyStep(),
      session: {
        id: 'session-1',
        title: 'Scope',
        busy: false,
        createdAt: '2026-12-27T10:00:00.000Z',
        updatedAt: '2026-12-27T10:00:00.000Z',
        lastActivityAt: '2026-12-27T10:00:00.000Z',
      },
    };
    const { source } = makeSource(null, { chatHistory: programConnection(settings) });
    expect(source.studyConnected).toBe(true);
    const action: StudyAction = {
      sessionId: 'session-1',
      operationId: 'op-1',
      kind: 'start',
      action: 'learn',
    };
    await expect(source.studyAction(action)).resolves.toEqual({ empty: 'nothing_due' });
    expect(settings.studyActions).toEqual([action]);
    const active = await source.getActiveStudyStep({ sessionId: 'session-1' });
    expect(active.step?.id).toBe('step-1');
    expect(settings.activeLookups).toEqual([{ sessionId: 'session-1' }]);
    const selectionAction: StudyAction = {
      sessionId: 'session-1',
      operationId: 'op-2',
      kind: 'answer',
      stepId: 'step-1',
      revision: 1,
      answer: '',
      selection: ['opt-1'],
    };
    await expect(source.studyAction(selectionAction)).resolves.toEqual({ empty: 'nothing_due' });
    expect(settings.studyActions.at(-1)).toEqual(selectionAction);

    const offline = makeSource(null);
    expect(offline.source.studyConnected).toBe(false);
    await expect(offline.source.studyAction(action)).rejects.toMatchObject({
      envelope: { code: 'unavailable' },
    });
  });

  test('delegates exercise actions and reports offline state', async () => {
    const settings = new FakeProgramSettings();
    settings.exerciseResult = {
      job: { jobId: 'job-1', status: 'queued', oneOff: true },
    };
    const { source } = makeSource(null, { chatHistory: programConnection(settings) });
    expect(source.exerciseConnected).toBe(true);
    const action: ExerciseAction = {
      sessionId: 'session-1',
      operationId: 'op-1',
      kind: 'start',
      conceptId: 'concept-1',
    };
    await expect(source.exerciseAction(action)).resolves.toEqual(settings.exerciseResult);
    expect(settings.exerciseActions).toEqual([action]);
    const respond: ExerciseAction = {
      sessionId: 'session-1',
      operationId: 'op-2',
      kind: 'respond',
      stepId: 'step-1',
      revision: 1,
      answer: 'Microtasks drain.',
    };
    await expect(source.exerciseAction(respond)).resolves.toEqual(settings.exerciseResult);
    expect(settings.exerciseActions.at(-1)).toEqual(respond);

    const offline = makeSource(null);
    expect(offline.source.exerciseConnected).toBe(false);
    await expect(offline.source.exerciseAction(action)).rejects.toMatchObject({
      envelope: { code: 'unavailable' },
    });
  });

  test('marks applied program replies for the learning refresh', async () => {
    const settings = new FakeProgramSettings();
    settings.applyScript = async () => programReady({ status: 'applied', appliedSyncId: 9 });
    const { source } = makeSource(null, { chatHistory: programConnection(settings) });
    const reply = await sendProgram(source, '/program apply generation-1');
    expect(reply.programApplied).toBe(true);
    expect(settings.applies).toEqual(['generation-1']);
  });

  test('excludes study entries from ordinary provider chat messages', async () => {
    const client = new FakeTaskClient();
    const { source } = makeSource(client);
    const studyMessage: ShellMessage = {
      id: 'study-msg',
      role: 'study',
      text: 'Scope',
      step: studyStep(),
    };
    await source.sendMessage(
      'session-1',
      'Question',
      { modelId: ROUTE_A },
      new AbortController().signal,
      undefined,
      [studyMessage, { id: 'learner-1', role: 'learner', text: 'Earlier' }],
    );
    expect(client.submissions[0]?.messages).toEqual([
      { role: 'user', content: 'Earlier' },
      { role: 'user', content: 'Question' },
    ]);
  });

  test('maps study transcript messages and active step through the workspace session', () => {
    const activity = exerciseActivity();
    const active = studyStep({ title: 'Practice', prompt: 'Practice', exercise: activity });
    const snapshot: ChatTranscriptSnapshot = {
      session: {
        id: 'session-1',
        title: 'Scope',
        busy: false,
        activeStepId: active.id,
        createdAt: '2026-12-27T10:00:00.000Z',
        updatedAt: '2026-12-27T10:00:00.000Z',
        lastActivityAt: '2026-12-27T10:00:00.000Z',
      },
      messages: [
        {
          id: 'msg-study',
          turnId: 'turn-1',
          seq: 1,
          role: 'study',
          text: 'Scope',
          createdAt: '2026-12-27T10:00:00.000Z',
          step: active,
        },
      ],
      activeStep: active,
      hasOlder: false,
    };
    const mapped = workspaceSession(snapshot);
    expect(mapped.messages).toEqual(snapshot.messages);
    expect(mapped.messages[0]).toMatchObject({
      id: 'msg-study',
      role: 'study',
      text: 'Scope',
      step: active,
    });
    expect(mapped.activeStep).toEqual(active);
    expect(mapped.activeStep?.exercise).toEqual(activity);
  });
});

describe('DaemonChatWorkspaceSource tutor wire contract', () => {
  test('delegates tutor consent and program actions and reports offline state', async () => {
    const settings = new FakeProgramSettings();
    settings.access = { enabled: false, available: false, reason: 'Provider tools are off.' };
    settings.tutorScript = async (action) => ({
      program: {
        sessionId: action.sessionId,
        messageId: action.messageId,
        generationId: 'generation-1',
        status: 'queued',
        updatedAt: '2026-12-27T10:00:00.000Z',
      },
      record: programState('queued'),
    });
    const { source } = makeSource(null, { chatHistory: programConnection(settings) });
    expect(source.tutorConnected).toBe(true);
    await expect(source.getTutorAccess({ modelId: ROUTE_A })).resolves.toEqual({
      enabled: false,
      available: false,
      reason: 'Provider tools are off.',
    });
    await expect(source.setTutorAccess({ modelId: ROUTE_A, enabled: true })).resolves.toMatchObject(
      { enabled: true },
    );
    expect(settings.accessLookups).toEqual([{ modelId: ROUTE_A }]);
    expect(settings.accessUpdates).toEqual([{ modelId: ROUTE_A, enabled: true }]);
    await source.setTutorAccess({ modelId: ROUTE_A, enabled: true, discoverWidgets: true });
    expect(settings.accessUpdates.at(-1)).toEqual({
      modelId: ROUTE_A,
      enabled: true,
      discoverWidgets: true,
    });

    const action: TutorProgramAction = {
      sessionId: 'session-1',
      messageId: 'message-program',
      kind: 'review',
      generationId: 'generation-1',
    };
    await expect(source.tutorProgramAction(action)).resolves.toMatchObject({
      program: { generationId: 'generation-1' },
    });
    expect(settings.tutorActions).toEqual([action]);

    const offline = makeSource(null);
    expect(offline.source.tutorConnected).toBe(false);
    await expect(offline.source.getTutorAccess({ modelId: ROUTE_A })).rejects.toMatchObject({
      envelope: { code: 'unavailable' },
    });
    await expect(
      offline.source.tutorProgramAction({
        sessionId: 'session-1',
        messageId: 'message-program',
        kind: 'generate',
      }),
    ).rejects.toMatchObject({ envelope: { code: 'unavailable' } });
  });

  test('forwards discoverWidgets in setTutorAccess args and carries optional tutor widgets', async () => {
    const settings = new FakeProgramSettings();
    const { source } = makeSource(null, { chatHistory: programConnection(settings) });
    await source.setTutorAccess({
      modelId: ROUTE_A,
      enabled: true,
      discoverWidgets: true,
    });
    expect(settings.accessUpdates).toEqual([
      { modelId: ROUTE_A, enabled: true, discoverWidgets: true },
    ]);

    const client = new FakeTaskClient();
    const { source: chat } = makeSource(client);
    await chat.sendMessage(
      'session-1',
      'Teach me orderings.',
      { modelId: ROUTE_A },
      new AbortController().signal,
      undefined,
      history,
      undefined,
      {
        ...savedTurn,
        tutor: {
          intent: 'conversation',
          widgets: ['ai-tutor/Ordering@1', 'ai-tutor/Matching@1'],
        },
      },
    );
    expect(client.submissions[0]?.chat?.tutor).toEqual({
      intent: 'conversation',
      widgets: ['ai-tutor/Ordering@1', 'ai-tutor/Matching@1'],
    });
  });

  test('carries ChatTurn.tutor only for tutor-marked saved turns', async () => {
    const client = new FakeTaskClient();
    const { source } = makeSource(client);
    await source.sendMessage(
      'session-1',
      'Explain this further.',
      { modelId: ROUTE_A },
      new AbortController().signal,
      undefined,
      history,
      undefined,
      { ...savedTurn, tutor: { intent: 'conversation', stepId: 'step-1', revision: 2 } },
    );
    expect(client.submissions[0]?.chat?.tutor).toEqual({
      intent: 'conversation',
      stepId: 'step-1',
      revision: 2,
    });

    await source.sendMessage(
      'session-1',
      TUTOR_RESPONSE_TEXT,
      { modelId: ROUTE_A },
      new AbortController().signal,
      undefined,
      history,
      undefined,
      {
        ...savedTurn,
        tutor: {
          intent: 'response',
          stepId: 'step-1',
          revision: 3,
          operationId: 'operation-1',
        },
      },
    );
    expect(client.submissions[1]?.chat?.tutor).toEqual({
      intent: 'response',
      stepId: 'step-1',
      revision: 3,
      operationId: 'operation-1',
    });
    expect(client.submissions[1]?.messages).toEqual([
      { role: 'user', content: TUTOR_RESPONSE_TEXT },
    ]);

    await source.sendMessage(
      'session-1',
      'Hello',
      { modelId: ROUTE_A },
      new AbortController().signal,
      undefined,
      history,
      undefined,
      savedTurn,
    );
    expect(client.submissions[2]?.chat?.tutor).toBeUndefined();
    expect(client.submissions[2]?.tools).toBeUndefined();
    expect(client.submissions[2]?.toolPolicy).toBeUndefined();
  });

  test('maps tutor permission denial to a tutor failure without marking chat access missing', async () => {
    const client = new FakeTaskClient();
    client.submitScript = () => ({
      error: new LlmSettingsError({
        code: 'permission_denied',
        message: 'raw tutor denial /home/private',
        retryable: false,
      }),
    });
    const { source, runtime } = makeSource(client);
    await expect(
      source.sendMessage(
        'session-1',
        'Explain this further.',
        { modelId: ROUTE_A },
        new AbortController().signal,
        undefined,
        history,
        undefined,
        { ...savedTurn, tutor: { intent: 'conversation', stepId: 'step-1', revision: 2 } },
      ),
    ).rejects.toMatchObject({ kind: 'tutor', message: WORKSPACE_TUTOR_REASON });
    expect(runtime.unauthorizedCalls).not.toHaveBeenCalled();

    await expect(
      source.sendMessage(
        'session-1',
        'Hello',
        { modelId: ROUTE_A },
        new AbortController().signal,
        undefined,
        history,
        undefined,
        savedTurn,
      ),
    ).rejects.toMatchObject({ kind: 'grant', message: WORKSPACE_GRANT_REASON });
    expect(runtime.unauthorizedCalls).toHaveBeenCalledTimes(1);
  });
});

describe('DaemonChatWorkspaceSource /program command', () => {
  test('submits chat-sourced generation with route, instruction and fresh keys while streaming progress', async () => {
    const taskClient = new FakeTaskClient();
    const settings = new FakeProgramSettings();
    settings.submitResult = programState('queued');
    let polls = 0;
    settings.getScript = async () => {
      polls += 1;
      return polls === 1 ? programState('running') : programReady();
    };
    const { source } = makeSource(taskClient, {
      chatHistory: programConnection(settings),
      programPollBackoff: FAST_POLL,
    });
    const updates: WorkspaceTurnUpdate[] = [];
    const reply = await sendProgram(source, '/program focus on interview fundamentals', {
      observer: { onUpdate: (update) => updates.push(update) },
    });

    expect(taskClient.submissions).toEqual([]);
    expect(settings.submissions).toHaveLength(1);
    const request = settings.submissions[0];
    expect(request).toMatchObject({
      source: { kind: 'chat', sessionId: 'session-1' },
      instruction: 'focus on interview fundamentals',
      route: { configId: 'provider-a', model: 'model-a', reasoningLevel: 'high' },
      budget: { maxWallMs: 120_000 },
      deadlineAt: expect.any(String),
    });
    expect(request?.idempotencyKey).toMatch(/^program-/);
    expect(request?.idempotencyKey.length).toBeLessThanOrEqual(128);
    expect(updates).toEqual([
      {
        attempt: 0,
        segment: 0,
        seq: 1,
        text: 'Generating program...',
        reasoning: '',
        truncated: false,
      },
      {
        attempt: 0,
        segment: 0,
        seq: 2,
        text: 'Generating program... queued',
        reasoning: '',
        truncated: false,
      },
      {
        attempt: 1,
        segment: 0,
        seq: 3,
        text: 'Generating program... attempt 1/2',
        reasoning: '',
        truncated: false,
      },
    ]);
    expect(reply.text).toContain('Status: ready');
    expect(reply.text).toContain(
      'Concepts: created 1, updated 0, unchanged 0, prerequisites changed 0',
    );
    expect(reply.text).toContain('Next: `/program apply generation-1`');
    expect(reply).not.toHaveProperty('learnerMessageId');
    expect(reply).not.toHaveProperty('assistantMessageId');

    settings.submitScript = async () => programReady();
    settings.getScript = null;
    const second = await sendProgram(source, '/program');
    expect(settings.submissions).toHaveLength(2);
    expect(settings.submissions[1]?.idempotencyKey).not.toBe(request?.idempotencyKey);
    expect(settings.submissions[1]).not.toHaveProperty('instruction');
    expect(second.text).toContain('Status: ready');
    expect(taskClient.submissions).toEqual([]);
  });

  test('returns formatted results for ready, failed and cancelled terminal records', async () => {
    const settings = new FakeProgramSettings();
    const { source } = makeSource(null, { chatHistory: programConnection(settings) });
    settings.submitResult = programReady();
    const ready = await sendProgram(source, '/program');
    expect(ready.text).toContain('Status: ready');

    settings.submitResult = programState('failed', {
      attempts: 2,
      diagnostics: [
        {
          code: 'program.unresolved_prerequisite',
          message: 'Unknown prerequisite',
          path: 'concepts[0].prerequisites[0]',
        },
      ],
      error: {
        code: 'program_invalid_output',
        message: 'The model returned an invalid program.',
        retryable: false,
      },
    });
    const failed = await sendProgram(source, '/program');
    expect(failed.text).toContain('Status: failed');
    expect(failed.text).toContain('Attempts: 2/2');
    expect(failed.text).toContain('Diagnostics: 1');
    expect(failed.text).toContain('Error: `program_invalid_output`');
    expect(failed.text).toContain('Next: run `/program <goal>` or `/program [instruction]`');

    settings.submitResult = programState('cancelled', { attempts: 1 });
    const cancelled = await sendProgram(source, '/program');
    expect(cancelled.text).toContain('Status: cancelled');
  });

  test('Stop cancels an active generation, rejects busy concurrent sends and settles cancelled', async () => {
    const taskClient = new FakeTaskClient();
    const settings = new FakeProgramSettings();
    settings.submitResult = programState('queued');
    const started = deferred<void>();
    settings.getScript = () => {
      started.resolve();
      return new Promise<ProgramGenerationRecord>(() => {
        // Wait until Stop aborts the polling race.
      });
    };
    const { source } = makeSource(taskClient, {
      chatHistory: programConnection(settings),
      programPollBackoff: FAST_POLL,
    });
    const controller = new AbortController();
    const pending = sendProgram(source, '/program', { signal: controller.signal });
    await started.promise;
    await expect(sendProgram(source, '/program show')).rejects.toMatchObject({
      kind: 'busy',
      message: WORKSPACE_BUSY_REASON,
    });
    controller.abort('stop');
    await expect(pending).rejects.toMatchObject({
      kind: 'cancelled',
      message: WORKSPACE_CANCELLED_REASON,
    });
    expect(settings.cancels).toEqual(['generation-1']);
    expect(taskClient.submissions).toEqual([]);
  });

  test('fails local argument validation and unknown subcommands without daemon calls', async () => {
    const taskClient = new FakeTaskClient();
    const settings = new FakeProgramSettings();
    const { source } = makeSource(taskClient, { chatHistory: programConnection(settings) });
    for (const text of [
      '/program delete generation-1',
      '/program show bad\nid',
      '/program show bad\u0001id',
      `/program apply ${'g'.repeat(129)}`,
      '/program list 0',
      '/program list 51',
      '/program show one two',
    ]) {
      const reply = await sendProgram(source, text);
      expect(reply.text).toContain('/program [instruction]');
      expect(reply.text).toContain('/program show [id]');
      expect(reply.text).toContain('/program list [limit]');
      expect(reply.text).toContain('/program apply [id]');
      expect(reply.text).toContain('/program reject [id]');
      expect(reply.text).toContain('/program cancel [id]');
    }
    expect(settings.submissions).toEqual([]);
    expect(settings.gets).toEqual([]);
    expect(settings.lists).toEqual([]);
    expect(settings.applies).toEqual([]);
    expect(settings.rejects).toEqual([]);
    expect(settings.cancels).toEqual([]);
    expect(taskClient.submissions).toEqual([]);

    const notFound = new LlmSettingsError({
      code: 'not_found',
      message: 'raw daemon detail token=secret /home/private',
      retryable: false,
    });
    settings.getScript = async () => {
      throw notFound;
    };
    const showMissing = await sendProgram(source, '/program show missing-id');
    expect(showMissing.text).toContain('`missing-id` was not found');
    expect(showMissing.text).not.toContain('token');
    expect(showMissing.text).not.toContain('/home');

    settings.applyScript = async () => {
      throw notFound;
    };
    const applyMissing = await sendProgram(source, '/program apply missing-id');
    expect(applyMissing.text).toContain('`missing-id` was not found');
    expect(applyMissing.text).not.toContain('secret');
  });

  test('supports show, status, list, apply, reject and cancel with latest actionable resolution', async () => {
    const settings = new FakeProgramSettings();
    const { source } = makeSource(null, { chatHistory: programConnection(settings) });
    settings.listScript = async () => ({ generations: [programReady()] });
    const shown = await sendProgram(source, '/program show');
    expect(settings.lists).toEqual([1]);
    expect(shown.text).toContain('Status: ready');

    const statusShown = await sendProgram(source, '/program status generation-9');
    expect(settings.gets).toEqual(['generation-9']);
    expect(statusShown.text).toContain('generation-9');

    settings.listScript = async () => ({
      generations: [programReady(), programState('failed', { id: 'generation-2' })],
    });
    const listed = await sendProgram(source, '/program list 5');
    expect(settings.lists.at(-1)).toBe(5);
    expect(listed.text).toContain('Program generations (2):');
    expect(listed.text).toContain('`generation-2` · failed');

    settings.listScript = async () => ({
      generations: [
        programState('failed', { id: 'generation-3' }),
        programReady({ id: 'generation-2' }),
        programReady({ id: 'generation-1' }),
      ],
    });
    const applied = await sendProgram(source, '/program apply');
    expect(settings.lists.at(-1)).toBe(50);
    expect(settings.applies).toEqual(['generation-2']);
    expect(applied.text).toContain('Status: applied');
    expect(applied.text).toContain('Applied sync: 7');

    const appliedById = await sendProgram(source, '/program apply generation-1');
    expect(settings.applies).toEqual(['generation-2', 'generation-1']);
    expect(appliedById.text).toContain('Applied sync: 7');

    settings.listScript = async () => ({
      generations: [
        programState('failed', { id: 'generation-3' }),
        programReady({ id: 'generation-2' }),
      ],
    });
    const rejected = await sendProgram(source, '/program reject');
    expect(settings.rejects).toEqual(['generation-2']);
    expect(rejected.text).toContain('Status: rejected');

    settings.listScript = async () => ({
      generations: [
        programReady({ id: 'generation-1' }),
        programState('running', { id: 'generation-4' }),
        programState('queued', { id: 'generation-3' }),
      ],
    });
    const cancelled = await sendProgram(source, '/program cancel');
    expect(settings.cancels).toEqual(['generation-4']);
    expect(cancelled.text).toContain('Status: cancelled');

    settings.listScript = async () => ({
      generations: [programState('failed', { id: 'generation-5' })],
    });
    const noReady = await sendProgram(source, '/program apply');
    expect(noReady.text).toBe('No ready program generation to apply.');
    const noReadyReject = await sendProgram(source, '/program reject');
    expect(noReadyReject.text).toBe('No ready program generation to reject.');
    settings.listScript = async () => ({
      generations: [programReady({ id: 'generation-1' })],
    });
    const noActive = await sendProgram(source, '/program cancel');
    expect(noActive.text).toBe('No active program generation to cancel.');
    settings.listScript = async () => ({ generations: [] });
    const noGenerations = await sendProgram(source, '/program show');
    expect(noGenerations.text).toBe('No program generations yet.');
  });

  test('unknown slash commands still submit normal chat tasks and never write command turns', async () => {
    const taskClient = new FakeTaskClient();
    const settings = new FakeProgramSettings();
    const { source } = makeSource(taskClient, { chatHistory: programConnection(settings) });
    const reply = await source.sendMessage(
      'session-1',
      '/unknown topic',
      { modelId: ROUTE_A },
      new AbortController().signal,
      undefined,
      history,
    );
    expect(reply).toEqual({ text: 'Assistant reply' });
    expect(taskClient.submissions).toHaveLength(1);
    expect(taskClient.submissions[0]).toMatchObject({
      purpose: CHAT_TASK_PURPOSE,
      messages: expect.arrayContaining([{ role: 'user', content: '/unknown topic' }]),
    });
    expect(settings.submissions).toEqual([]);
    expect(settings.lists).toEqual([]);

    await sendProgram(source, '/program show');
    expect(taskClient.submissions).toHaveLength(1);
  });

  test('supports goal-sourced /program from home or a local session', async () => {
    const taskClient = new FakeTaskClient();
    const settings = new FakeProgramSettings();
    const { source, runtime } = makeSource(taskClient, {
      chatHistory: programConnection(settings),
    });
    const noMetadata = await source.sendMessage(
      'session-1',
      '/program',
      { modelId: ROUTE_A },
      new AbortController().signal,
      undefined,
      history,
    );
    expect(noMetadata.text).toBe(PROGRAM_GOAL_REQUIRED_REASON);
    const creating = await source.sendMessage(
      'session-1',
      '/program',
      { modelId: ROUTE_A },
      new AbortController().signal,
      undefined,
      history,
      undefined,
      { ...savedTurn, create: true },
    );
    expect(creating.text).toBe(PROGRAM_GOAL_REQUIRED_REASON);
    expect(settings.submissions).toEqual([]);
    expect(settings.lists).toEqual([]);

    const goalReply = await source.sendMessage(
      'local-session-1',
      '/program javascript interview questions',
      { modelId: ROUTE_A, reasoningLevel: 'high' },
      new AbortController().signal,
      undefined,
      history,
      undefined,
      { ...savedTurn, create: true },
    );
    expect(goalReply.text).toContain('Status: ready');
    expect(goalReply.persisted).toBe(false);
    expect(settings.submissions).toHaveLength(1);
    expect(settings.submissions[0]).toMatchObject({
      source: { kind: 'goal', text: 'javascript interview questions' },
      route: { configId: 'provider-a', model: 'model-a', reasoningLevel: 'high' },
    });
    expect(settings.submissions[0]).not.toHaveProperty('instruction');
    expect(taskClient.submissions).toEqual([]);
    settings.submissions.length = 0;
    settings.lists.length = 0;

    const localShow = await source.sendMessage(
      'local-session-1',
      '/program show',
      { modelId: ROUTE_A },
      new AbortController().signal,
      undefined,
      history,
      undefined,
      { ...savedTurn, create: true },
    );
    expect(localShow.text).toBe('No program generations yet.');
    expect(settings.lists).toEqual([1]);

    await expect(
      source.sendMessage(
        'session-1',
        '/program',
        {},
        new AbortController().signal,
        undefined,
        history,
        undefined,
        savedTurn,
      ),
    ).rejects.toMatchObject({ kind: 'route', message: WORKSPACE_ROUTE_REASON });
    expect(settings.submissions).toEqual([]);

    const offline = makeSource(null);
    const unavailable = await sendProgram(offline.source, '/program show');
    expect(unavailable.text).toContain('Program command failed:');
    expect(unavailable.text).toContain('Saved chat history is unavailable');

    settings.submitError = new LlmSettingsError({
      code: 'unauthorized',
      message: 'grant missing token=abc /home/secret',
      retryable: false,
    });
    const unauthorized = await sendProgram(source, '/program');
    expect(unauthorized.text).toContain(WORKSPACE_GRANT_REASON);
    expect(unauthorized.text).not.toContain('token');
    expect(unauthorized.text).not.toContain('/home');
    expect(runtime.unauthorizedCalls).toHaveBeenCalledTimes(1);

    settings.submitError = new LlmSettingsError({
      code: 'llm_auth_failed',
      message: 'raw provider body token=abc /home/secret',
      retryable: false,
    });
    const provider = await sendProgram(source, '/program');
    expect(provider.text).toContain(WORKSPACE_PROVIDER_REASON);
    expect(provider.text).not.toContain('token');
    expect(provider.text).not.toContain('/home');
  });

  test('maps generation timeout to a safe result and cancels the active generation', async () => {
    const settings = new FakeProgramSettings();
    settings.submitResult = programState('queued');
    settings.getScript = async () => programState('running');
    const { source } = makeSource(null, {
      chatHistory: programConnection(settings),
      programPollBackoff: FAST_POLL,
      programMaxWallMs: 8,
    });
    const reply = await sendProgram(source, '/program');
    expect(reply.text).toContain(WORKSPACE_TIMEOUT_REASON);
    expect(settings.cancels).toEqual(['generation-1']);
  });

  test('keeps applied proposals retrievable after reload and from another client', async () => {
    const settings = new FakeProgramSettings();
    let durable = programReady();
    settings.getScript = async () => durable;
    settings.listScript = async () => ({ generations: [durable] });
    settings.applyScript = async () => {
      durable = programReady({ status: 'applied', appliedSyncId: 11 });
      return durable;
    };
    const first = makeSource(null, { chatHistory: programConnection(settings) });
    const applied = await sendProgram(first.source, '/program apply generation-1');
    expect(applied.text).toContain('Status: applied');
    expect(applied.text).toContain('Applied sync: 11');

    const reloaded = makeSource(null, { chatHistory: programConnection(settings) });
    const shown = await sendProgram(reloaded.source, '/program show');
    expect(shown.text).toContain('Status: applied');
    expect(shown.text).toContain('Applied sync: 11');
    const otherClient = makeSource(null, { chatHistory: programConnection(settings) });
    const listed = await sendProgram(otherClient.source, '/program list');
    expect(listed.text).toContain('`generation-1` · applied');
  });
});
