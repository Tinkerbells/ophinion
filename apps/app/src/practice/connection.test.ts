// New file (not derived from Paseo): tests for the app-local practice connection, including
// real loopback daemon transport, transaction replay and fresh projection reads.

import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { autorun } from 'mobx';
import { LlmConnection } from '../llm/connection';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { WebSocketSyncHost, type WebSocketLike } from '@ophinion/client/transport';
import type { LearningConceptView, LearningPlanItem } from '@ophinion/protocol/learning/descriptor';
import type { ChatTranscriptSnapshot } from '@ophinion/protocol/llm';
import { createDaemonRuntime, type DaemonRuntime } from '@ophinion/daemon/runtime';
import type {
  SharedConnectionStatus,
  SharedDaemonState,
  SharedHostSource,
} from '../learning/connection-source';
import {
  isUncertainWriteError,
  PracticeConnection,
  PracticeWriteError,
  type PracticeConnectionStatus,
} from './connection.js';

type JsonRecord = Record<string, unknown>;

interface ServerFrame {
  type?: unknown;
  payload?: Record<string, unknown>;
}

type IncomingAction =
  { kind: 'drop' } | { kind: 'hold' } | { kind: 'rewrite'; frame: ServerFrame } | undefined;

type IncomingHandler = (frame: ServerFrame, socket: TestSocket) => IncomingAction;

const NativeWebSocket = globalThis.WebSocket;
const cleanups: Array<() => Promise<void> | void> = [];

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class TestSocket implements WebSocketLike {
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  readonly sentFrames: JsonRecord[] = [];
  readonly heldFrames: ServerFrame[] = [];
  private readonly sentCounts = new Map<string, number>();
  private readonly receivedCounts = new Map<string, number>();
  closed = false;
  private readonly raw: WebSocket | null;

  constructor(
    readonly url: string,
    private readonly fabric: TestSocketFabric,
  ) {
    if (!fabric.native) {
      this.raw = null;
      return;
    }
    const raw = new NativeWebSocket(url);
    this.raw = raw;
    raw.onopen = (event) => this.onopen?.(event);
    raw.onmessage = (event) => this.receiveServerData(event.data);
    raw.onerror = (event) => this.onerror?.(event);
    raw.onclose = (event) => {
      this.closed = true;
      this.onclose?.(event);
    };
  }

  send(data: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      parsed = null;
    }
    const frame = isRecord(parsed) ? parsed : {};
    this.sentFrames.push(frame);
    if (typeof frame.type === 'string') {
      this.sentCounts.set(frame.type, (this.sentCounts.get(frame.type) ?? 0) + 1);
    }
    this.raw?.send(data);
  }

  /** True when every graph and plan sync request has received its response. */
  get syncIdle(): boolean {
    return (
      this.sentCount('learning.graph.sync.request') ===
        this.receivedCount('learning.graph.sync.response') &&
      this.sentCount('learning.plan.sync.request') ===
        this.receivedCount('learning.plan.sync.response')
    );
  }

  private sentCount(type: string): number {
    return this.sentCounts.get(type) ?? 0;
  }

  private receivedCount(type: string): number {
    return this.receivedCounts.get(type) ?? 0;
  }

  private countReceived(frame: ServerFrame): void {
    if (typeof frame.type === 'string') {
      this.receivedCounts.set(frame.type, (this.receivedCounts.get(frame.type) ?? 0) + 1);
    }
  }

  close(code?: number, reason?: string): void {
    this.closed = true;
    if (this.raw === null) {
      this.onclose?.({});
      return;
    }
    this.raw.close(code, reason);
  }

  /** Simulates a lost connection by closing the underlying socket without a server reply. */
  drop(): void {
    if (this.raw === null) {
      this.closed = true;
      this.onclose?.({});
      return;
    }
    this.raw.close();
  }

  /** Delivers previously held server frames in order. */
  release(): void {
    const held = this.heldFrames.splice(0);
    for (const frame of held) {
      this.countReceived(frame);
      this.onmessage?.({ data: JSON.stringify(frame) });
    }
  }

  /** Delivers a late frame straight to the current handler, if any. */
  deliver(frame: ServerFrame): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  private receiveServerData(data: unknown): void {
    if (typeof data !== 'string') {
      this.onmessage?.({ data });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      this.onmessage?.({ data });
      return;
    }
    const frame: ServerFrame = isRecord(parsed) ? (parsed as ServerFrame) : {};
    const action = this.fabric.handler(frame, this);
    if (action === undefined) {
      this.countReceived(frame);
      this.onmessage?.({ data });
      return;
    }
    if (action.kind === 'drop') return;
    if (action.kind === 'hold') {
      this.heldFrames.push(frame);
      return;
    }
    this.countReceived(action.frame);
    this.onmessage?.({ data: JSON.stringify(action.frame) });
  }
}

class TestSocketFabric {
  readonly sockets: TestSocket[] = [];
  handler: IncomingHandler = () => undefined;
  readonly native: boolean;

  constructor(options: { native?: boolean } = {}) {
    this.native = options.native ?? true;
  }

  install(): void {
    const open = (url: string): TestSocket => {
      const socket = new TestSocket(url, this);
      this.sockets.push(socket);
      return socket;
    };
    const StubWebSocket = class {
      constructor(url: string) {
        return open(url);
      }
    };
    vi.stubGlobal('WebSocket', StubWebSocket);
  }

  get last(): TestSocket {
    const socket = this.sockets.at(-1);
    if (socket === undefined) throw new Error('No WebSocket was opened');
    return socket;
  }
}

class SharedSourceFake implements SharedHostSource {
  isDesktop = true;
  host: WebSocketSyncHost | null = null;
  status: SharedConnectionStatus = {
    bridgeAvailable: true,
    daemon: { state: 'starting' },
    transport: 'connecting',
    reason: null,
  };
  private readonly listeners = new Set<() => void>();

  addConnectionListener(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setStatus(patch: {
    readonly bridgeAvailable?: boolean;
    readonly daemon?: { readonly state: SharedDaemonState };
    readonly transport?: SharedConnectionStatus['transport'];
    readonly reason?: string | null;
  }): void {
    this.status = {
      bridgeAvailable: patch.bridgeAvailable ?? this.status.bridgeAvailable,
      daemon: patch.daemon ?? this.status.daemon,
      transport: patch.transport ?? this.status.transport,
      reason: patch.reason !== undefined ? patch.reason : this.status.reason,
    };
    this.emit();
  }

  attachHost(host: WebSocketSyncHost): void {
    this.host = host;
    this.status = {
      bridgeAvailable: true,
      daemon: { state: 'running' },
      transport: host.status,
      reason: null,
    };
    host.addStatusListener((transport) => {
      this.status = {
        ...this.status,
        transport,
        reason: transport === 'closed' ? 'The local daemon connection was closed.' : null,
      };
      this.emit();
    });
    this.emit();
  }

  private emit(): void {
    for (const listener of Array.from(this.listeners)) listener();
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('Condition timed out');
    // Real loopback socket events drive these transitions; short polling is deliberate.
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface StartedDaemon {
  readonly runtime: DaemonRuntime;
  readonly url: string;
}

async function startDaemon(token: string): Promise<StartedDaemon> {
  const dataDir = await mkdtemp(join(tmpdir(), 'ophinion-practice-connection-'));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const runtime = await createDaemonRuntime({
    dataDir,
    token,
    host: '127.0.0.1',
    port: 0,
  });
  cleanups.push(() => runtime.stop());
  const address = await runtime.start();
  return { runtime, url: address.url };
}

function sentOfType(socket: TestSocket, type: string): JsonRecord[] {
  return socket.sentFrames.filter((frame) => frame.type === type);
}

function rewriteSyncError(frame: ServerFrame, code: string, message: string): IncomingAction {
  return {
    kind: 'rewrite',
    frame: {
      type: frame.type,
      payload: {
        requestId: frame.payload?.requestId,
        error: { code, message, retryable: false },
      },
    },
  };
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch {
      // Best-effort teardown; the failing assertion already reported the cause.
    }
  }
  vi.unstubAllGlobals();
});

function directConnection(owner = new LlmConnection()): PracticeConnection {
  const connection = new PracticeConnection({ direct: owner });
  owner.canChangeConnection = () => connection.canChangeConnection;
  cleanups.push(() => owner.dispose());
  return connection;
}

describe('PracticeConnection', () => {
  test('one window restores a diagnostic, freezes its fork and retains evidence after chat deletion', async () => {
    const token = 'study-window-token';
    const { runtime, url } = await startDaemon(token);
    const fabric = new TestSocketFabric();
    fabric.install();
    const owner = new LlmConnection();
    const learning = directConnection(owner);
    cleanups.push(() => learning.dispose());
    learning.connect(url, token);
    await waitFor(() => learning.status === 'ready');
    await learning.createConcept({ id: 'axes', title: 'Coordinate axes', description: 'Two axes' });
    await waitFor(() => learning.plan.some((item) => item.conceptId === 'axes'));
    const sessionId = 'study-window';
    const history = owner.chatHistory!;
    const sessions = history.openSessions();
    cleanups.push(() => sessions.close());
    expect((await sessions.load()).sessions).toEqual([]);
    const { step } = await history.settings.studyAction({
      sessionId,
      operationId: 'diagnose',
      kind: 'start',
      action: 'placement',
      conceptId: 'axes',
    });
    expect(step).toMatchObject({ conceptId: 'axes', revealed: false });
    const transcript = history.openTranscript(sessionId);
    const initial = await transcript.load();
    expect(initial.activeStep).toEqual(step);
    expect(initial.messages).toHaveLength(1);
    expect(JSON.stringify(initial)).not.toContain('Two axes');
    const fork = await history.settings.forkChatSession({
      sessionId,
      messageId: initial.messages[0]!.id,
    });
    expect(fork.activeStepId).toBeUndefined();
    expect(fabric.sockets).toHaveLength(1);
    sessions.close();
    transcript.close();
    owner.disconnect();
    expect(learning.graph).toEqual([]);
    owner.connect(url, token);
    await waitFor(() => learning.status === 'ready');
    const restored = owner.chatHistory!;
    expect((await restored.settings.getActiveStudyStep()).step).toEqual(step);
    const stream = restored.openTranscript(sessionId);
    cleanups.push(() => stream.close());
    const updates: ChatTranscriptSnapshot[] = [];
    stream.subscribe((snapshot) => {
      if (snapshot) updates.push(snapshot);
    });
    expect((await stream.load()).messages).toEqual(initial.messages);
    await restored.settings.studyAction({
      sessionId,
      stepId: step!.id,
      revision: step!.revision,
      kind: 'confirm',
      outcome: 'correct',
      operationId: 'rate',
    });
    await waitFor(() => updates.some((snapshot) => !snapshot.activeStep));
    expect(updates.at(-1)?.messages).toMatchObject([
      {
        id: initial.messages[0]!.id,
        role: 'study',
        step: { phase: 'completed', outcome: 'correct' },
      },
    ]);
    await waitFor(() => learning.graph[0]?.attemptCount === 1 && learning.plan.length === 0);
    await restored.settings.deleteChatSession({ sessionId });
    expect(runtime.learning.conceptView('axes')?.attemptCount).toBe(1);
    const branch = restored.openTranscript(fork.id);
    cleanups.push(() => branch.close());
    const frozen = await branch.load();
    expect(frozen.activeStep).toBeUndefined();
    expect(frozen.messages).toMatchObject([
      { role: 'study', step: { phase: step!.phase, readOnly: true, revealed: false } },
    ]);
    expect(fabric.sockets).toHaveLength(2);
    const other = await startDaemon('other-window-token');
    owner.connect(other.url, 'other-window-token');
    await waitFor(() => learning.status === 'ready');
    expect(learning.graph).toEqual([]);
    expect((await owner.chatHistory!.settings.getActiveStudyStep()).step).toBeUndefined();
  });
  test('starts disconnected and rejects invalid endpoints without opening sockets or leaking secrets', () => {
    const fabric = new TestSocketFabric();
    fabric.install();
    const connection = directConnection();
    expect(connection.status).toBe('disconnected');
    expect(connection.error).toBeNull();
    expect(connection.graph).toEqual([]);
    expect(connection.plan).toEqual([]);
    expect(fabric.sockets).toHaveLength(0);

    const secret = 'super-secret-token-value';
    const invalid: Array<[string, string]> = [
      ['', secret],
      ['   ', secret],
      ['not a url', secret],
      ['http://127.0.0.1:4317', secret],
      ['ws://example.test:4317', secret],
      ['ws://user:pass@127.0.0.1:4317', secret],
      ['ws://127.0.0.1:4317/?token=embedded', secret],
      ['ws://127.0.0.1:4317/#fragment', secret],
      ['ws://127.0.0.1:4317', '   '],
    ];
    for (const [endpoint, token] of invalid) {
      connection.connect(endpoint, token);
      expect(connection.status).toBe('error');
      expect(connection.error?.trim().length).toBeGreaterThan(0);
      expect(connection.error).not.toContain(secret);
      expect(connection.error).not.toContain('pass');
      expect(connection.graph).toEqual([]);
      expect(connection.plan).toEqual([]);
    }
    expect(fabric.sockets).toHaveLength(0);

    connection.dispose();
    expect(connection.status).toBe('disconnected');
    expect(connection.error).toBeNull();
  });

  test('accepts a secure wss endpoint and keeps the token out of the URL', () => {
    const fabric = new TestSocketFabric({ native: false });
    fabric.install();
    const connection = directConnection();
    const secret = 'token-in-memory-only';
    connection.connect('wss://daemon.example.test:4317/runtime', secret);
    expect(connection.status).toBe('connecting');
    expect(connection.error).toBeNull();
    expect(fabric.sockets).toHaveLength(1);
    expect(fabric.last.url).toBe('wss://daemon.example.test:4317/runtime');
    expect(fabric.last.url).not.toContain(secret);
    connection.disconnect();
    expect(connection.status).toBe('disconnected');
  });

  test('dispose is safe before connect and the instance can still connect after StrictMode cleanup', async () => {
    const daemon = await startDaemon('strict-token');
    const fabric = new TestSocketFabric();
    fabric.install();
    const connection = directConnection();
    cleanups.push(() => connection.dispose());

    connection.dispose();
    connection.dispose();
    expect(connection.status).toBe('disconnected');
    expect(fabric.sockets).toHaveLength(0);

    connection.connect(daemon.url, 'strict-token');
    await waitFor(() => connection.status === 'ready');
    expect(connection.status).toBe('ready');
    expect(connection.error).toBeNull();

    connection.dispose();
    expect(connection.status).toBe('disconnected');
    expect(connection.graph).toEqual([]);
    expect(connection.plan).toEqual([]);

    connection.connect(daemon.url, 'strict-token');
    await waitFor(() => connection.status === 'ready');
    expect(connection.status).toBe('ready');
  });

  test('connects on request, distinguishes loading from confirmed empty, and exposes MobX snapshots', async () => {
    const daemon = await startDaemon('token-loading');
    const fabric = new TestSocketFabric();
    fabric.install();
    let holdResponses = true;
    fabric.handler = (frame) => {
      if (
        holdResponses &&
        (frame.type === 'learning.graph.sync.response' ||
          frame.type === 'learning.plan.sync.response')
      ) {
        return { kind: 'hold' };
      }
      return undefined;
    };
    const connection = directConnection();
    cleanups.push(() => connection.dispose());
    const statuses: PracticeConnectionStatus[] = [];
    const graphs: Array<readonly LearningConceptView[]> = [];
    const plans: Array<readonly LearningPlanItem[]> = [];
    const stop = autorun(() => {
      statuses.push(connection.status);
      graphs.push(connection.graph);
      plans.push(connection.plan);
    });
    cleanups.push(stop);

    expect(fabric.sockets).toHaveLength(0);
    connection.connect(daemon.url, 'token-loading');
    expect(connection.status).toBe('connecting');
    expect(connection.graph).toEqual([]);
    expect(connection.plan).toEqual([]);

    await waitFor(() => fabric.sockets.length === 1);
    const socket = fabric.last;
    await waitFor(() => sentOfType(socket, 'runtime.hello').length === 1);
    const hello = sentOfType(socket, 'runtime.hello')[0];
    expect(hello).toMatchObject({ token: 'token-loading' });
    expect(socket.url).not.toContain('token-loading');

    await waitFor(
      () =>
        sentOfType(socket, 'learning.graph.sync.request').length === 1 &&
        sentOfType(socket, 'learning.plan.sync.request').length === 1,
    );
    expect(connection.status).toBe('connecting');
    expect(socket.heldFrames).toHaveLength(2);
    expect(connection.graph).toEqual([]);
    expect(connection.plan).toEqual([]);

    holdResponses = false;
    socket.release();
    await waitFor(() => connection.status === 'ready');
    expect(connection.graph).toEqual([]);
    expect(connection.plan).toEqual([]);
    expect(statuses).toContain('connecting');
    expect(statuses.at(-1)).toBe('ready');
    expect(graphs.at(-1)).toBe(connection.graph);
    expect(plans.at(-1)).toBe(connection.plan);
    expect(statuses).not.toContain('error');
  });

  test('refreshes both stores with fresh reads even when the plan is unchanged', async () => {
    const daemon = await startDaemon('token-refresh');
    const fabric = new TestSocketFabric();
    fabric.install();
    const connection = directConnection();
    cleanups.push(() => connection.dispose());
    const graphs: Array<readonly LearningConceptView[]> = [];
    const plans: Array<readonly LearningPlanItem[]> = [];
    const stop = autorun(() => {
      graphs.push(connection.graph);
      plans.push(connection.plan);
    });
    cleanups.push(stop);

    connection.connect(daemon.url, 'token-refresh');
    await waitFor(() => connection.status === 'ready');
    const socket = fabric.last;
    expect(sentOfType(socket, 'learning.graph.sync.request')).toHaveLength(1);
    expect(sentOfType(socket, 'learning.plan.sync.request')).toHaveLength(1);

    await connection.refresh();
    await connection.refresh();
    expect(sentOfType(socket, 'learning.graph.sync.request')).toHaveLength(3);
    expect(sentOfType(socket, 'learning.plan.sync.request')).toHaveLength(3);
    expect(connection.plan).toEqual([]);
    await waitFor(() => socket.syncIdle);
    const graphBeforeConcurrent = sentOfType(socket, 'learning.graph.sync.request').length;
    const planBeforeConcurrent = sentOfType(socket, 'learning.plan.sync.request').length;
    await Promise.all([connection.refresh(), connection.refresh()]);
    expect(sentOfType(socket, 'learning.graph.sync.request').length).toBeGreaterThan(
      graphBeforeConcurrent,
    );
    expect(sentOfType(socket, 'learning.plan.sync.request').length).toBeGreaterThan(
      planBeforeConcurrent,
    );
    expect(connection.status).toBe('ready');
    expect(connection.plan).toEqual([]);

    await connection.createConcept({
      id: 'zeta',
      title: 'Zeta concept',
      description: 'Reference text',
      topic: 'math',
    });
    await connection.refresh();
    expect(connection.graph.map((concept) => concept.id)).toEqual(['zeta']);
    expect(connection.plan.map((item) => item.conceptId)).toEqual(['zeta']);
    expect(connection.graph[0]?.description).toBe('Reference text');

    await connection.createConcept({ id: 'alpha', title: 'Alpha concept' });
    await connection.createConcept({ id: 'beta', title: 'Beta concept', topic: 'history' });
    await connection.refresh();
    expect(connection.graph.map((concept) => concept.id)).toEqual(['alpha', 'beta', 'zeta']);
    expect(connection.graph.find((concept) => concept.id === 'alpha')?.topic).toBe('general');
    const daemonPlan = daemon.runtime.learning.plan().items;
    expect(
      connection.plan.map((item) => ({
        position: item.position,
        conceptId: item.conceptId,
        reason: item.reason,
      })),
    ).toEqual(
      daemonPlan.map((item) => ({
        position: item.position,
        conceptId: item.conceptId,
        reason: item.reason,
      })),
    );

    // Hold the next refresh responses: the unchanged plan must still be read authoritatively.
    await waitFor(() => socket.syncIdle);
    const graphRequestsBefore = sentOfType(socket, 'learning.graph.sync.request').length;
    const planRequestsBefore = sentOfType(socket, 'learning.plan.sync.request').length;
    const planBefore = connection.plan;
    const graphBefore = connection.graph;
    let holdRefresh = true;
    fabric.handler = (frame) => {
      if (
        holdRefresh &&
        (frame.type === 'learning.graph.sync.response' ||
          frame.type === 'learning.plan.sync.response')
      ) {
        return { kind: 'hold' };
      }
      return undefined;
    };
    let refreshed = false;
    const refresh = connection.refresh().then(() => {
      refreshed = true;
    });
    await waitFor(() => socket.heldFrames.length >= 2);
    expect(refreshed).toBe(false);
    expect(sentOfType(socket, 'learning.graph.sync.request')).toHaveLength(graphRequestsBefore + 1);
    expect(sentOfType(socket, 'learning.plan.sync.request')).toHaveLength(planRequestsBefore + 1);
    expect(connection.plan).toEqual(planBefore);
    holdRefresh = false;
    socket.release();
    await refresh;
    expect(refreshed).toBe(true);
    expect(connection.plan).toEqual(planBefore);
    expect(connection.graph).toEqual(graphBefore);
    expect(new Set(graphs).size).toBeGreaterThan(1);
    expect(new Set(plans).size).toBeGreaterThan(1);

    // An accepted correct recall moves the concept out of today's plan but keeps it in the graph.
    await connection.recordAttempt({
      conceptId: 'alpha',
      mode: 'recall',
      outcome: 'correct',
      sessionId: 'session-1',
      selfExplanation: 'Because the alpha rule applies.',
    });
    await connection.refresh();
    expect(connection.graph.find((concept) => concept.id === 'alpha')?.attemptCount).toBe(1);
    expect(connection.graph.find((concept) => concept.id === 'alpha')?.lastOutcome).toBe('correct');
    expect(connection.plan.map((item) => item.conceptId)).not.toContain('alpha');
    expect(daemon.runtime.learning.conceptView('alpha')?.attemptCount).toBe(1);
    expect(connection.plan.map((item) => item.conceptId)).toEqual(
      daemon.runtime.learning.plan().items.map((item) => item.conceptId),
    );

    // Finish the remaining items: the graph is non-empty and the plan is confirmed empty.
    await connection.recordAttempt({
      conceptId: 'beta',
      mode: 'recall',
      outcome: 'correct',
    });
    await connection.recordAttempt({
      conceptId: 'zeta',
      mode: 'recall',
      outcome: 'correct',
    });
    await connection.refresh();
    expect(connection.status).toBe('ready');
    expect(connection.graph).toHaveLength(3);
    expect(connection.plan).toEqual([]);
    expect(daemon.runtime.learning.plan().items).toEqual([]);
  });

  test('rejects refused saves with safe errors and preserves confirmed data', async () => {
    const daemon = await startDaemon('secret-token-refusal');
    const fabric = new TestSocketFabric();
    fabric.install();
    const connection = directConnection();
    cleanups.push(() => connection.dispose());
    connection.connect(daemon.url, 'secret-token-refusal');
    await waitFor(() => connection.status === 'ready');
    const graphBefore = connection.graph;

    let refusal: unknown;
    try {
      await connection.createConcept({ id: 'blank', title: '   ' });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(PracticeWriteError);
    expect((refusal as PracticeWriteError).kind).toBe('refused');
    expect(isUncertainWriteError(refusal)).toBe(false);
    expect((refusal as Error).message.trim().length).toBeGreaterThan(0);
    expect((refusal as Error).message).not.toContain('secret-token-refusal');
    expect(connection.graph).toBe(graphBefore);
    expect(connection.plan).toEqual([]);
    expect(connection.status).toBe('ready');

    await expect(
      connection.recordAttempt({ conceptId: 'missing', mode: 'recall', outcome: 'correct' }),
    ).rejects.toThrow();
    expect(daemon.runtime.learning.conceptViews()).toEqual([]);

    await connection.createConcept({ id: 'good', title: 'Good concept' });
    await connection.refresh();
    expect(connection.graph.map((concept) => concept.id)).toEqual(['good']);
    expect(connection.plan.map((item) => item.conceptId)).toEqual(['good']);
  });

  test('keeps pending writes across reconnect and replays the same transaction identity once', async () => {
    const daemon = await startDaemon('token-replay');
    const fabric = new TestSocketFabric();
    fabric.install();
    let dropResponseType: string | null = null;
    fabric.handler = (frame, socket) => {
      if (dropResponseType !== null && frame.type === dropResponseType) {
        dropResponseType = null;
        socket.drop();
        return { kind: 'drop' };
      }
      return undefined;
    };
    const connection = directConnection();
    cleanups.push(() => connection.dispose());
    const statuses: PracticeConnectionStatus[] = [];
    const stop = autorun(() => statuses.push(connection.status));
    cleanups.push(stop);
    connection.connect(daemon.url, 'token-replay');
    await waitFor(() => connection.status === 'ready');

    dropResponseType = 'learning.graph.transaction.response';
    let createOutcome: string | null = null;
    const createPromise = connection.createConcept({ id: 'c1', title: 'Concept one' }).then(
      () => {
        createOutcome = 'resolved';
      },
      (error: unknown) => {
        createOutcome = `rejected:${String(error)}`;
      },
    );
    await waitFor(() => connection.status === 'reconnecting');
    expect(createOutcome).toBeNull();
    await waitFor(() => createOutcome !== null, 8000);
    await createPromise;
    expect(createOutcome).toBe('resolved');
    await waitFor(() => connection.status === 'ready');
    await connection.refresh();
    expect(connection.graph.map((concept) => concept.id)).toEqual(['c1']);
    const graphReplays = fabric.sockets
      .flatMap((socket) => socket.sentFrames)
      .filter((frame) => frame.type === 'learning.graph.transaction.request');
    expect(graphReplays).toHaveLength(2);
    expect(graphReplays[1]).toMatchObject({
      clientId: graphReplays[0]?.clientId,
      transactionId: graphReplays[0]?.transactionId,
      requestId: graphReplays[0]?.requestId,
    });
    expect(graphReplays[1]?.intent).toEqual(graphReplays[0]?.intent);

    dropResponseType = 'learning.attempts.transaction.response';
    let attemptOutcome: string | null = null;
    const attemptPromise = connection
      .recordAttempt({
        conceptId: 'c1',
        mode: 'recall',
        outcome: 'correct',
        sessionId: 'session-replay',
        selfExplanation: 'Explained from memory.',
      })
      .then(
        () => {
          attemptOutcome = 'resolved';
        },
        (error: unknown) => {
          attemptOutcome = `rejected:${String(error)}`;
        },
      );
    await waitFor(() => connection.status === 'reconnecting');
    expect(attemptOutcome).toBeNull();
    expect(connection.graph.map((concept) => concept.id)).toEqual(['c1']);
    const socketCount = fabric.sockets.length;
    await waitFor(() => attemptOutcome !== null, 8000);
    await attemptPromise;
    expect(attemptOutcome).toBe('resolved');
    await waitFor(() => connection.status === 'ready');
    await connection.refresh();
    expect(fabric.sockets.length).toBeGreaterThan(socketCount);
    const attemptReplays = fabric.sockets
      .flatMap((socket) => socket.sentFrames)
      .filter((frame) => frame.type === 'learning.attempts.transaction.request');
    expect(attemptReplays).toHaveLength(2);
    expect(attemptReplays[1]).toMatchObject({
      clientId: attemptReplays[0]?.clientId,
      transactionId: attemptReplays[0]?.transactionId,
      requestId: attemptReplays[0]?.requestId,
    });
    expect(attemptReplays[1]?.intent).toEqual(attemptReplays[0]?.intent);
    expect(daemon.runtime.learning.conceptView('c1')?.attemptCount).toBe(1);
    expect(connection.graph.find((concept) => concept.id === 'c1')?.attemptCount).toBe(1);
    expect(connection.graph.find((concept) => concept.id === 'c1')?.lastOutcome).toBe('correct');
    expect(connection.plan).toEqual([]);
    expect(statuses).toContain('reconnecting');
    expect(statuses.at(-1)).toBe('ready');
  }, 20_000);

  test('fails safely on refused authentication and unreachable endpoints', async () => {
    const daemon = await startDaemon('right-token');
    const fabric = new TestSocketFabric();
    fabric.install();
    const connection = directConnection();
    cleanups.push(() => connection.dispose());

    const wrong = 'wrong-secret-token';
    connection.connect(daemon.url, wrong);
    expect(connection.status).toBe('connecting');
    await waitFor(() => connection.status === 'error');
    expect(connection.error).toBe('Authentication failed. Check the access token.');
    expect(connection.error).not.toContain(wrong);
    expect(connection.graph).toEqual([]);
    expect(connection.plan).toEqual([]);

    connection.connect(daemon.url, 'right-token');
    await waitFor(() => connection.status === 'ready');
    expect(connection.error).toBeNull();

    connection.disconnect();
    expect(connection.status).toBe('disconnected');
    const closedPort = createServer();
    await new Promise<void>((resolve) => closedPort.listen(0, '127.0.0.1', resolve));
    const address = closedPort.address();
    const unusedPort = typeof address === 'object' && address !== null ? address.port : 0;
    await new Promise<void>((resolve) => closedPort.close(() => resolve()));
    connection.connect(`ws://127.0.0.1:${unusedPort}`, 'unreachable-secret');
    await waitFor(() => connection.status === 'error', 5000);
    expect(connection.error?.trim().length).toBeGreaterThan(0);
    expect(connection.error).not.toContain('unreachable-secret');
    expect(connection.graph).toEqual([]);
    expect(connection.plan).toEqual([]);
  });

  test('surfaces projection failures and ignores late callbacks from replaced or closed connections', async () => {
    const daemonA = await startDaemon('token-a');
    const fabric = new TestSocketFabric();
    fabric.install();
    let failGraph = true;
    fabric.handler = (frame) => {
      if (failGraph && frame.type === 'learning.graph.sync.response') {
        failGraph = false;
        return rewriteSyncError(frame, 'internal', 'Graph projection failed');
      }
      return undefined;
    };
    const connection = directConnection();
    cleanups.push(() => connection.dispose());
    connection.connect(daemonA.url, 'token-a');
    await waitFor(() => connection.status === 'error');
    expect(connection.error).toBe('Graph projection failed');
    expect(connection.graph).toEqual([]);
    expect(connection.plan).toEqual([]);

    connection.connect(daemonA.url, 'token-a');
    await waitFor(() => connection.status === 'ready');
    expect(connection.error).toBeNull();
    await connection.createConcept({ id: 'old', title: 'Old concept' });
    await connection.refresh();
    expect(connection.graph.map((concept) => concept.id)).toEqual(['old']);
    const oldSocket = fabric.last;

    const daemonB = await startDaemon('token-b');
    connection.connect(daemonB.url, 'token-b');
    await waitFor(() => connection.status === 'ready');
    expect(connection.graph).toEqual([]);
    expect(connection.plan).toEqual([]);
    expect(oldSocket.closed).toBe(true);

    oldSocket.deliver({
      type: 'learning.graph.update',
      payload: { subscriptionId: 'stale', epoch: 'e', prevSyncId: 0, syncId: 1, event: {} },
    });
    expect(connection.graph).toEqual([]);
    expect(connection.status).toBe('ready');

    connection.disconnect();
    expect(connection.status).toBe('disconnected');
    expect(connection.error).toBeNull();
    expect(connection.graph).toEqual([]);
    expect(connection.plan).toEqual([]);
    const closedSocket = fabric.last;
    closedSocket.deliver({
      type: 'learning.graph.update',
      payload: { subscriptionId: 'stale', epoch: 'e', prevSyncId: 0, syncId: 1, event: {} },
    });
    expect(connection.status).toBe('disconnected');
    expect(connection.graph).toEqual([]);
  });

  test('keeps progress and stays ready when a post-ready projection read fails, then retries reads', async () => {
    const daemon = await startDaemon('token-projection');
    const fabric = new TestSocketFabric();
    fabric.install();
    const connection = directConnection();
    cleanups.push(() => connection.dispose());
    connection.connect(daemon.url, 'token-projection');
    await waitFor(() => connection.status === 'ready');
    await connection.createConcept({ id: 'c1', title: 'Concept one' });
    await connection.refresh();
    expect(connection.status).toBe('ready');
    const graphBefore = connection.graph;
    const planBefore = connection.plan;
    const socket = fabric.last;
    await waitFor(() => socket.syncIdle);

    let failGraph = true;
    fabric.handler = (frame) => {
      if (failGraph && frame.type === 'learning.graph.sync.response') {
        failGraph = false;
        return rewriteSyncError(frame, 'internal', 'Projection refresh failed');
      }
      return undefined;
    };
    await expect(connection.refresh()).rejects.toThrow('Projection refresh failed');
    expect(connection.status).toBe('ready');
    expect(connection.error).toBeNull();
    expect(connection.graph).toBe(graphBefore);
    expect(connection.plan).toEqual(planBefore);
    expect(connection.graph.map((concept) => concept.id)).toEqual(['c1']);
    expect(connection.plan.map((item) => item.conceptId)).toEqual(['c1']);

    await waitFor(() => socket.syncIdle);
    await connection.refresh();
    expect(connection.status).toBe('ready');
    expect(connection.error).toBeNull();
    expect(connection.graph.map((concept) => concept.id)).toEqual(['c1']);
    expect(connection.plan.map((item) => item.conceptId)).toEqual(['c1']);
    expect(daemon.runtime.learning.conceptView('c1')?.attemptCount).toBe(0);
  });

  test('surfaces an authentication refusal reported by a projection response', async () => {
    const daemon = await startDaemon('token-auth-projection');
    const fabric = new TestSocketFabric();
    fabric.install();
    const connection = directConnection();
    cleanups.push(() => connection.dispose());
    connection.connect(daemon.url, 'token-auth-projection');
    await waitFor(() => connection.status === 'ready');
    fabric.handler = (frame) =>
      frame.type === 'learning.graph.sync.response'
        ? rewriteSyncError(frame, 'unauthorized', 'Authentication required')
        : undefined;

    await expect(connection.refresh()).rejects.toThrow(
      'Authentication failed. Check the access token.',
    );
    expect(connection.status).toBe('error');
    expect(connection.error).toBe('Authentication failed. Check the access token.');
    expect(connection.graph).toEqual([]);
    expect(connection.plan).toEqual([]);
  });

  test('classifies interrupted pending writes as uncertain and blocks explicit disconnect or reconnect', async () => {
    const daemon = await startDaemon('token-uncertain');
    const fabric = new TestSocketFabric();
    fabric.install();
    let dropResponseType: string | null = null;
    fabric.handler = (frame, socket) => {
      if (dropResponseType !== null && frame.type === dropResponseType) {
        dropResponseType = null;
        socket.drop();
        return { kind: 'drop' };
      }
      return undefined;
    };
    const connection = directConnection();
    cleanups.push(() => connection.dispose());
    connection.connect(daemon.url, 'token-uncertain');
    await waitFor(() => connection.status === 'ready');
    await connection.createConcept({ id: 'c1', title: 'Concept one' });
    await connection.refresh();
    expect(connection.graph.map((concept) => concept.id)).toEqual(['c1']);

    dropResponseType = 'learning.attempts.transaction.response';
    let outcome: unknown = null;
    const pending = connection
      .recordAttempt({
        conceptId: 'c1',
        mode: 'recall',
        outcome: 'correct',
        sessionId: 'session-uncertain',
        selfExplanation: 'Written before the connection dropped.',
      })
      .then(
        () => {
          outcome = 'accepted';
        },
        (error: unknown) => {
          outcome = error;
        },
      );
    await waitFor(() => connection.status === 'reconnecting');
    expect(outcome).toBeNull();
    expect(() => connection.disconnect()).toThrow(/pending save/i);
    expect(() => connection.connect(daemon.url, 'token-uncertain')).toThrow(/pending save/i);
    expect(connection.status).toBe('reconnecting');
    expect(connection.graph.map((concept) => concept.id)).toEqual(['c1']);

    connection.dispose();
    await waitFor(() => outcome !== null, 4000);
    await pending;
    expect(outcome).toBeInstanceOf(PracticeWriteError);
    expect((outcome as PracticeWriteError).kind).toBe('uncertain');
    expect(isUncertainWriteError(outcome)).toBe(true);
    expect((outcome as Error).message.trim().length).toBeGreaterThan(0);
    expect(connection.status).toBe('disconnected');
    expect(connection.error).toBeNull();
    expect(connection.graph).toEqual([]);
    expect(connection.plan).toEqual([]);
    await waitFor(() => daemon.runtime.learning.conceptView('c1')?.attemptCount === 1, 4000);
  }, 20_000);

  test('updates concepts, sets prerequisites and removes concepts with safe refusal and redaction', async () => {
    const secret = 'secret-token-graph-writes';
    const daemon = await startDaemon(secret);
    const fabric = new TestSocketFabric();
    fabric.install();
    const connection = directConnection();
    cleanups.push(() => connection.dispose());
    connection.connect(daemon.url, secret);
    await waitFor(() => connection.status === 'ready');

    await connection.createConcept({ id: 'a', title: 'Alpha' });
    await connection.createConcept({ id: 'b', title: 'Beta' });
    await connection.createConcept({ id: 'c', title: 'Gamma' });
    await connection.refresh();

    await connection.setPrerequisites('b', ['a']);
    await connection.refresh();
    expect(connection.graph.find((concept) => concept.id === 'b')?.prerequisites).toEqual(['a']);
    expect(daemon.runtime.learning.conceptView('b')?.prerequisites).toEqual(['a']);

    await connection.updateConcept({
      id: 'a',
      title: 'Alpha updated',
      description: 'Updated reference',
      topic: 'math',
    });
    await connection.refresh();
    expect(connection.graph.find((concept) => concept.id === 'a')).toMatchObject({
      id: 'a',
      title: 'Alpha updated',
      description: 'Updated reference',
      topic: 'math',
      prerequisites: [],
    });
    expect(connection.graph.find((concept) => concept.id === 'b')?.prerequisites).toEqual(['a']);

    const refusals: Array<{
      readonly run: () => Promise<void>;
      readonly domainCode: string;
    }> = [
      {
        run: () => connection.updateConcept({ id: 'a', title: '   ' }),
        domainCode: 'learning.invalid_input',
      },
      {
        run: () => connection.setPrerequisites('a', ['a']),
        domainCode: 'learning.prerequisite_cycle',
      },
      {
        run: () => connection.setPrerequisites('a', ['b']),
        domainCode: 'learning.prerequisite_cycle',
      },
      {
        run: () => connection.setPrerequisites('a', ['ghost']),
        domainCode: 'learning.prerequisite_missing',
      },
      { run: () => connection.removeConcept('ghost'), domainCode: 'learning.concept_missing' },
      { run: () => connection.removeConcept('a'), domainCode: 'learning.has_dependents' },
    ];
    for (const refusal of refusals) {
      let caught: unknown;
      try {
        await refusal.run();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(PracticeWriteError);
      expect((caught as PracticeWriteError).kind).toBe('refused');
      expect((caught as PracticeWriteError).domainCode).toBe(refusal.domainCode);
      expect((caught as Error).message).not.toContain(secret);
      expect((caught as Error).message.trim().length).toBeGreaterThan(0);
    }
    await connection.refresh();
    expect(connection.graph.map((concept) => concept.id)).toEqual(['a', 'b', 'c']);
    expect(connection.graph.find((concept) => concept.id === 'b')?.prerequisites).toEqual(['a']);

    fabric.handler = (frame) => {
      if (frame.type !== 'learning.graph.transaction.response') return undefined;
      fabric.handler = () => undefined;
      const payload = frame.payload ?? {};
      const error = isRecord(payload.error) ? payload.error : {};
      return {
        kind: 'rewrite',
        frame: {
          type: frame.type,
          payload: { ...payload, error: { ...error, message: `Refused for ${secret}` } },
        },
      };
    };
    let redacted: unknown;
    try {
      await connection.setPrerequisites('a', ['ghost']);
    } catch (error) {
      redacted = error;
    }
    expect(redacted).toBeInstanceOf(PracticeWriteError);
    expect((redacted as PracticeWriteError).kind).toBe('refused');
    expect((redacted as Error).message).toContain('[redacted]');
    expect((redacted as Error).message).not.toContain(secret);
    expect(connection.status).toBe('ready');

    await connection.removeConcept('c');
    await connection.refresh();
    expect(connection.graph.map((concept) => concept.id)).toEqual(['a', 'b']);
    expect(daemon.runtime.learning.conceptView('c')).toBeNull();
    expect(connection.plan.map((item) => item.conceptId)).not.toContain('c');
  });

  test('classifies interrupted graph writes as uncertain and blocks disconnect or reconnect while pending', async () => {
    const secret = 'token-graph-uncertain';
    const daemon = await startDaemon(secret);
    const fabric = new TestSocketFabric();
    fabric.install();
    let dropType: string | null = null;
    fabric.handler = (frame, socket) => {
      if (dropType !== null && frame.type === dropType) {
        dropType = null;
        socket.drop();
        return { kind: 'drop' };
      }
      return undefined;
    };
    const connection = directConnection();
    cleanups.push(() => connection.dispose());
    connection.connect(daemon.url, secret);
    await waitFor(() => connection.status === 'ready');
    await connection.createConcept({ id: 'a', title: 'Alpha' });
    await connection.createConcept({ id: 'b', title: 'Beta' });
    await connection.refresh();
    expect(connection.graph).toHaveLength(2);

    dropType = 'learning.graph.transaction.response';
    let outcome: unknown = null;
    const pending = connection.removeConcept('a').then(
      () => {
        outcome = 'accepted';
      },
      (error: unknown) => {
        outcome = error;
      },
    );
    await waitFor(() => connection.status === 'reconnecting');
    expect(outcome).toBeNull();
    expect(() => connection.disconnect()).toThrow(/pending save/i);
    expect(() => connection.connect(daemon.url, secret)).toThrow(/pending save/i);
    expect(connection.status).toBe('reconnecting');
    expect(connection.graph.map((concept) => concept.id)).toContain('b');

    connection.dispose();
    await waitFor(() => outcome !== null, 4000);
    await pending;
    expect(outcome).toBeInstanceOf(PracticeWriteError);
    expect((outcome as PracticeWriteError).kind).toBe('uncertain');
    expect(isUncertainWriteError(outcome)).toBe(true);
    expect((outcome as Error).message).not.toContain(secret);
    expect((outcome as Error).message.trim().length).toBeGreaterThan(0);
    expect(connection.status).toBe('disconnected');
    expect(connection.error).toBeNull();
    expect(connection.graph).toEqual([]);
    expect(connection.plan).toEqual([]);
    await waitFor(() => daemon.runtime.learning.conceptView('a') === null, 4000);
  }, 20_000);

  describe('PracticeConnection shared desktop host', () => {
    test('does not auto-connect without a desktop bridge and keeps the explicit connection path', async () => {
      const secret = 'explicit-fallback-token';
      const daemon = await startDaemon(secret);
      const fabric = new TestSocketFabric();
      fabric.install();
      const owner = new LlmConnection();
      const connection = directConnection(owner);
      cleanups.push(() => connection.dispose());
      connection.startShared();
      expect(connection.isDesktop).toBe(false);
      expect(connection.status).toBe('disconnected');
      expect(fabric.sockets).toHaveLength(0);

      connection.connect(daemon.url, secret);
      await waitFor(() => connection.status === 'ready');
      expect(fabric.sockets).toHaveLength(1);
      await connection.createConcept({ id: 'explicit', title: 'Explicit concept' });
      await connection.refresh();
      expect(connection.graph.map((concept) => concept.id)).toEqual(['explicit']);
      const socket = fabric.last;
      expect(owner.chatHistory).not.toBeNull();
      connection.studyPending = true;
      expect(() => owner.disconnect()).toThrow(/pending save/i);
      connection.studyPending = false;
      connection.dispose();
      expect(socket.closed).toBe(false);
      expect(connection.status).toBe('disconnected');
      connection.startShared();
      await waitFor(() => connection.status === 'ready');
      expect(fabric.sockets).toHaveLength(1);
      owner.disconnect();
      expect(connection.graph).toEqual([]);
      expect(socket.closed).toBe(true);
      owner.connect(daemon.url, secret);
      await waitFor(() => connection.status === 'ready');
      expect(connection.graph.map((item) => item.id)).toEqual(['explicit']);
      expect(fabric.sockets).toHaveLength(2);
    });
    test('borrows a shell host without disposing it and reattaches on a new learning session', async () => {
      const secret = 'shared-desktop-secret';
      const daemon = await startDaemon(secret);
      const fabric = new TestSocketFabric();
      fabric.install();
      const source = new SharedSourceFake();
      const connection = new PracticeConnection({ sharedHost: source });
      cleanups.push(() => connection.dispose());
      expect(connection.isDesktop).toBe(true);
      expect(connection.status).toBe('connecting');
      connection.startShared();
      expect(connection.status).toBe('connecting');
      expect(connection.error).toBeNull();

      const host = new WebSocketSyncHost({
        url: daemon.url,
        token: secret,
        clientId: 'shared-desktop-test',
      });
      cleanups.push(() => host.dispose());
      source.attachHost(host);
      await waitFor(() => connection.status === 'ready');

      await connection.createConcept({ id: 'shared', title: 'Shared concept' });
      await connection.refresh();
      expect(connection.graph.map((concept) => concept.id)).toEqual(['shared']);
      expect(fabric.sockets).toHaveLength(1);
      expect(JSON.stringify(connection.graph)).not.toContain(secret);
      expect(JSON.stringify(connection.plan)).not.toContain(secret);
      expect('token' in host).toBe(false);
      expect(Object.getOwnPropertyNames(host)).not.toContain('token');
      expect(JSON.stringify({ status: host.status })).not.toContain(secret);

      const socket = fabric.last;
      connection.dispose();
      expect(connection.status).toBe('disconnected');
      expect(connection.graph).toEqual([]);
      expect(host.status).toBe('connected');
      expect(socket.closed).toBe(false);
      expect(fabric.sockets).toHaveLength(1);

      // A StrictMode cleanup followed by setup reattaches the same instance to the same host.
      connection.startShared();
      connection.startShared();
      await waitFor(() => connection.status === 'ready');
      expect(connection.graph.map((concept) => concept.id)).toEqual(['shared']);
      expect(fabric.sockets).toHaveLength(1);
      connection.dispose();
      expect(host.status).toBe('connected');

      const second = new PracticeConnection({ sharedHost: source });
      cleanups.push(() => second.dispose());
      second.startShared();
      await waitFor(() => second.status === 'ready');
      expect(second.graph.map((concept) => concept.id)).toEqual(['shared']);
      expect(fabric.sockets).toHaveLength(1);
    });

    test('maps an unstarted desktop shell source to connecting instead of unavailable', () => {
      const source = new SharedSourceFake();
      source.status = {
        bridgeAvailable: false,
        daemon: { state: 'stopped' },
        transport: 'unavailable',
        reason: 'The desktop bridge is not available.',
      };
      const connection = new PracticeConnection({ sharedHost: source });
      cleanups.push(() => connection.dispose());
      connection.startShared();
      expect(connection.status).toBe('connecting');
      expect(connection.error).toBeNull();
    });

    test('cannot replace the desktop host with an explicit connection', () => {
      const source = new SharedSourceFake();
      const connection = new PracticeConnection({ sharedHost: source });
      cleanups.push(() => connection.dispose());
      connection.startShared();
      expect(() => connection.connect('ws://localhost', 'unused')).toThrow(/desktop host/i);
      expect(() => connection.disconnect()).toThrow(/desktop host/i);
      expect(connection.status).toBe('connecting');
      expect(connection.graph).toEqual([]);
      expect(connection.plan).toEqual([]);
    });

    test('maps starting, unavailable, reconnecting and recovered desktop states', async () => {
      const daemon = await startDaemon('desktop-state-token');
      const fabric = new TestSocketFabric();
      fabric.install();
      const source = new SharedSourceFake();
      const connection = new PracticeConnection({ sharedHost: source });
      cleanups.push(() => connection.dispose());
      connection.startShared();
      expect(connection.status).toBe('connecting');
      expect(connection.error).toBeNull();

      const host = new WebSocketSyncHost({
        url: daemon.url,
        token: 'desktop-state-token',
        clientId: 'desktop-state-test',
      });
      cleanups.push(() => host.dispose());
      source.attachHost(host);
      await waitFor(() => connection.status === 'ready');

      source.setStatus({
        daemon: { state: 'stopped' },
        transport: 'connected',
        reason: 'The local daemon is stopped.',
      });
      expect(connection.status).toBe('error');
      expect(connection.error).toBe('The local daemon is stopped.');

      source.setStatus({ daemon: { state: 'running' }, transport: 'connected', reason: null });
      expect(connection.status).toBe('ready');

      source.setStatus({ daemon: { state: 'running' }, transport: 'reconnecting', reason: null });
      expect(connection.status).toBe('reconnecting');

      source.setStatus({ daemon: { state: 'running' }, transport: 'connected', reason: null });
      expect(connection.status).toBe('ready');

      source.setStatus({ daemon: { state: 'starting' }, transport: 'connected', reason: null });
      expect(connection.status).toBe('reconnecting');

      source.setStatus({ daemon: { state: 'running' }, transport: 'connected', reason: null });
      expect(connection.status).toBe('ready');
    });

    test('restores subscriptions and catches up confirmed data after a shared host reconnect', async () => {
      const secret = 'shared-reconnect-token';
      const daemon = await startDaemon(secret);
      const fabric = new TestSocketFabric();
      fabric.install();
      const source = new SharedSourceFake();
      const connection = new PracticeConnection({ sharedHost: source });
      cleanups.push(() => connection.dispose());
      connection.startShared();
      const host = new WebSocketSyncHost({
        url: daemon.url,
        token: secret,
        clientId: 'shared-reconnect-test',
        backoff: { initialMs: 800, maxMs: 800 },
      });
      cleanups.push(() => host.dispose());
      source.attachHost(host);
      await waitFor(() => connection.status === 'ready');
      await connection.createConcept({ id: 'c1', title: 'Concept one' });
      await connection.refresh();
      expect(connection.graph.map((concept) => concept.id)).toEqual(['c1']);

      const writer = directConnection();
      cleanups.push(() => writer.dispose());
      writer.connect(daemon.url, secret);
      await waitFor(() => writer.status === 'ready');
      expect(fabric.sockets).toHaveLength(2);
      const sharedSocket = fabric.sockets[0];
      if (sharedSocket === undefined) throw new Error('Expected the shared host socket');
      const socketsBefore = fabric.sockets.length;
      sharedSocket.drop();
      await waitFor(() => connection.status === 'reconnecting');

      await writer.createConcept({ id: 'c2', title: 'Concept two' });
      await writer.refresh();
      await waitFor(() => connection.status === 'ready', 8000);
      await waitFor(() => connection.graph.some((concept) => concept.id === 'c2'), 8000);
      expect(fabric.sockets.length).toBeGreaterThan(socketsBefore);
      expect(connection.graph.map((concept) => concept.id).sort()).toEqual(['c1', 'c2']);
    }, 20_000);

    test('settles a pending write as uncertain on learning disposal and does not resubmit it', async () => {
      const secret = 'shared-uncertain-token';
      const daemon = await startDaemon(secret);
      const fabric = new TestSocketFabric();
      fabric.install();
      const source = new SharedSourceFake();
      const connection = new PracticeConnection({ sharedHost: source });
      cleanups.push(() => connection.dispose());
      connection.startShared();
      const host = new WebSocketSyncHost({
        url: daemon.url,
        token: secret,
        clientId: 'shared-uncertain-test',
      });
      cleanups.push(() => host.dispose());
      source.attachHost(host);
      await waitFor(() => connection.status === 'ready');
      await connection.createConcept({ id: 'c1', title: 'Concept one' });
      await connection.refresh();

      let dropped = false;
      fabric.handler = (frame, socket) => {
        if (!dropped && frame.type === 'learning.attempts.transaction.response') {
          dropped = true;
          socket.drop();
          return { kind: 'drop' };
        }
        return undefined;
      };
      let outcome: unknown = null;
      const pending = connection
        .recordAttempt({
          conceptId: 'c1',
          mode: 'recall',
          outcome: 'correct',
          sessionId: 'shared-uncertain-session',
          selfExplanation: 'Written before the shared connection dropped.',
        })
        .then(
          () => {
            outcome = 'accepted';
          },
          (error: unknown) => {
            outcome = error;
          },
        );
      await waitFor(() => connection.status === 'reconnecting');
      expect(outcome).toBeNull();

      connection.dispose();
      await waitFor(() => outcome !== null, 4000);
      await pending;
      expect(outcome).toBeInstanceOf(PracticeWriteError);
      expect((outcome as PracticeWriteError).kind).toBe('uncertain');
      expect(isUncertainWriteError(outcome)).toBe(true);
      expect((outcome as Error).message).not.toContain(secret);
      expect(connection.status).toBe('disconnected');

      // The borrowed host is still alive and reconnects on its own without replaying the disposed
      // learning write.
      await waitFor(() => host.status === 'connected', 8000);
      const attemptRequests = fabric.sockets
        .flatMap((socket) => socket.sentFrames)
        .filter((frame) => frame.type === 'learning.attempts.transaction.request');
      expect(attemptRequests).toHaveLength(1);
      expect(attemptRequests[0]).toMatchObject({
        intent: { kind: 'recordAttempt' },
      });
    }, 20_000);
  });
});
