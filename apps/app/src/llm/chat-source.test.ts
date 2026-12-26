// New file (not derived from Paseo): tests for the daemon chat workspace source.

import { describe, expect, test, vi } from 'vitest';
import type {
  LlmErrorEnvelope,
  TaskCancelResponse,
  TaskRecord,
  TaskStatus,
  TaskSubmitRequest,
  TaskSubmitResponse,
} from '@ophinion/protocol/llm';
import { LLM_MESSAGES_MAX_COUNT, LLM_MESSAGE_MAX_LENGTH } from '@ophinion/protocol/llm';
import {
  LLM_ROUTE_ID_MAX_LENGTH,
  LlmSettingsError,
  SyncRpcError,
  encodeLlmRouteId,
  type LlmTaskSubmitClient,
  type TaskContentState,
  type TaskContentStream,
} from '@ophinion/client/llm';
import type { ShellMessage } from '@ophinion/ui';
import {
  WORKSPACE_BUDGET_REASON,
  WORKSPACE_BUSY_REASON,
  WORKSPACE_GRANT_REASON,
  WORKSPACE_PROVIDER_REASON,
  WORKSPACE_ROUTE_REASON,
  WORKSPACE_TIMEOUT_REASON,
  WorkspaceSendError,
  type WorkspaceTurnObserver,
  type WorkspaceTurnUpdate,
} from '../shell/workspace-source';
import {
  CHAT_TASK_MAX_WALL_MS,
  CHAT_TASK_PURPOSE,
  DaemonChatWorkspaceSource,
  chatIdempotencyKey,
  type ChatTaskRuntime,
} from './chat-source';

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
  } = {},
): {
  readonly source: DaemonChatWorkspaceSource;
  readonly runtime: FakeRuntime;
} {
  const runtime = new FakeRuntime(client);
  if (options.openTaskContent !== undefined) runtime.opener = options.openTaskContent;
  const source = new DaemonChatWorkspaceSource(runtime, {
    pollBackoff: FAST_POLL,
    ...(options.maxWallMs !== undefined ? { maxWallMs: options.maxWallMs } : {}),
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
