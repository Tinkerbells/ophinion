// New file (not derived from Paseo): cold-start cache hydration and daemon identity scope tests.

import { afterEach, describe, expect, test, vi } from 'vitest';
import type {
  ProviderConfig,
  ProviderConfigSnapshot,
  ProviderTypesResult,
} from '@ophinion/protocol/llm';
import {
  createLlmProviderSyncPersistence,
  createProviderTypesCache,
  encodeLlmRouteId,
  type AsyncKeyValueStorage,
} from '@ophinion/client/llm';
import type { SyncSubscription, SyncSubscriptionObserver } from '@ophinion/client/sync';
import type { WebSocketSyncHost, WebSocketSyncHostStatus } from '@ophinion/client/transport';
import type { SharedConnectionStatus, SharedHostSource } from '../learning/connection-source';
import { LlmConnection } from './connection';
import { DaemonChatWorkspaceSource } from './chat-source';
import { REMEMBERED_DAEMON_ID_KEY, rememberDaemonId } from './daemon-identity';
import { LlmSettingsModel, createLlmConnectionModel } from './model';

vi.mock('@ophinion/ui', async () => {
  const slashCommands =
    await import('../../../../packages/ui/src/components/ui/shell/slash-commands');
  return { ...slashCommands };
});

const DAEMON_A = 'daemon-identity-aaaaaaaaaaaa';
const DAEMON_B = 'daemon-identity-bbbbbbbbbbbb';
const NOW = Date.parse('2026-12-25T00:10:00.000Z');
const FRESH_WINDOW = 5 * 60_000;
const PROVIDER_KEY = JSON.stringify(['llm.providers', 'global']);
const ENDPOINT = 'wss://daemon.example.test:4317/runtime';
const TOKEN = 'runtime-secret-token-value';

class MemoryStorage implements AsyncKeyValueStorage {
  readonly entries = new Map<string, string>();

  async getItem(key: string): Promise<string | null> {
    return this.entries.get(key) ?? null;
  }

  async setItem(key: string, value: string): Promise<void> {
    this.entries.set(key, value);
  }

  async removeItem(key: string): Promise<void> {
    this.entries.delete(key);
  }

  async getAllKeys(): Promise<readonly string[]> {
    return Array.from(this.entries.keys());
  }

  serialized(): string {
    return Array.from(this.entries.entries())
      .map(([key, value]) => `${key}\n${value}`)
      .join('\n');
  }
}

interface PendingHostRequest {
  readonly message: Record<string, unknown>;
  readonly responseType: string;
  readonly settled: boolean;
  resolve(payload: Record<string, unknown>): void;
  reject(error: unknown): void;
}

interface ObserveEntry {
  readonly request: (accept: (value: unknown) => void) => Promise<unknown>;
  observer: SyncSubscriptionObserver<{ subscriptionId?: string }> | null;
  subscriptionId?: string;
  started: boolean;
  released: boolean;
}

class FakeHost {
  status: WebSocketSyncHostStatus = 'connecting';
  daemonId: string | null = null;
  disposed = false;
  readonly listeners = new Set<(status: WebSocketSyncHostStatus) => void>();
  readonly requests: PendingHostRequest[] = [];
  private readonly observes: ObserveEntry[] = [];

  request(
    message: Record<string, unknown>,
    responseType: string,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const entry: PendingHostRequest = {
        message,
        responseType,
        get settled() {
          return settled;
        },
        resolve: (payload) => {
          if (settled) return;
          settled = true;
          resolve(payload);
        },
        reject: (error) => {
          if (settled) return;
          settled = true;
          reject(error);
        },
      };
      this.requests.push(entry);
    });
  }

  observe<T extends { subscriptionId?: string }>(
    request: (accept: (value: T) => void) => Promise<T>,
  ): SyncSubscription<T> {
    const entry: ObserveEntry = {
      request: request as unknown as ObserveEntry['request'],
      observer: null,
      started: false,
      released: false,
    };
    this.observes.push(entry);
    return {
      subscriptionId: null,
      subscribe: (observer) => {
        entry.observer = observer as unknown as ObserveEntry['observer'];
        if (!entry.started) {
          entry.started = true;
          queueMicrotask(() => {
            if (entry.released) return;
            void entry
              .request((value) => {
                const response = value as { subscriptionId?: string };
                entry.subscriptionId = response.subscriptionId;
                if (!entry.released) entry.observer?.snapshot(response);
              })
              .catch((error: unknown) => {
                if (!entry.released) entry.observer?.error?.(error);
              });
          });
        }
        return () => {
          entry.observer = null;
        };
      },
      release: () => {
        entry.released = true;
        entry.observer = null;
      },
    };
  }

  addStatusListener(listener: (status: WebSocketSyncHostStatus) => void): () => void {
    return addListener(this.listeners, listener);
  }

  emitStatus(status: WebSocketSyncHostStatus): void {
    this.status = status;
    for (const listener of Array.from(this.listeners)) listener(status);
  }

  dispose(): void {
    this.disposed = true;
    this.status = 'closed';
    this.listeners.clear();
  }

  removeSession(subscriptionId: string, sessionId: string): void {
    const entry = this.observes.find(
      (row) => row.subscriptionId === subscriptionId && !row.released,
    );
    if (!entry?.observer) throw new Error('Missing active subscription');
    entry.observer.update({
      subscriptionId,
      epoch: 'e1',
      prevSyncId: 5,
      syncId: 6,
      event: { kind: 'remove', sessionId },
    });
  }

  pending(type: string): PendingHostRequest {
    const request = this.requests.find((row) => row.message.type === type && !row.settled);
    if (!request) throw new Error(`Missing pending ${type} request`);
    return request;
  }

  pendingProviderRequest(): PendingHostRequest | undefined {
    return [...this.requests]
      .reverse()
      .find((entry) => !entry.settled && entry.responseType === 'llm.providers.sync.response');
  }
}

function addListener<T>(set: Set<T>, listener: T): () => void {
  set.add(listener);
  return () => {
    set.delete(listener);
  };
}

function asHost(host: FakeHost): WebSocketSyncHost {
  return host as unknown as WebSocketSyncHost;
}

class FakeSharedSource implements SharedHostSource {
  readonly isDesktop = true;
  host: WebSocketSyncHost | null = null;
  status: SharedConnectionStatus = {
    bridgeAvailable: true,
    daemon: { state: 'starting' },
    transport: 'connecting',
    reason: null,
  };
  readonly listeners = new Set<() => void>();

  addConnectionListener(listener: () => void): () => void {
    return addListener(this.listeners, listener);
  }

  setHost(host: WebSocketSyncHost | null): void {
    this.host = host;
    this.status = {
      bridgeAvailable: true,
      daemon: { state: host === null ? 'starting' : 'running' },
      transport: host === null ? 'connecting' : host.status,
      reason: null,
    };
    for (const listener of Array.from(this.listeners)) listener();
  }
}

const OMP_TYPE: ProviderTypesResult['types'][number] = {
  type: 'omp',
  label: 'OMP',
  configFields: [
    { kind: 'command', key: 'command', label: 'Command', required: true, defaultValue: 'omp' },
    { kind: 'text', key: 'model', label: 'Model', required: true },
  ],
};

function providerSnapshot(
  id: string,
  overrides: Partial<ProviderConfigSnapshot> = {},
): ProviderConfigSnapshot {
  return {
    id,
    type: 'omp',
    label: `Provider ${id}`,
    enabled: true,
    settings: { command: 'omp', model: `${id}-model` },
    tools: { enabled: false, disabledTools: [] },
    status: { state: 'ready' },
    capabilities: {
      structuredOutput: true,
      streaming: true,
      vision: false,
      toolCalling: false,
      harnessTools: false,
      coreMcpTools: false,
      toolCategories: [],
      permissionTiers: [],
      usageReporting: true,
      costReporting: true,
      modelDiscovery: true,
    },
    catalog: {
      models: [
        { id: `${id}-model-a`, label: `${id} Model A`, supportsTools: false },
        { id: `${id}-model-b`, label: `${id} Model B`, supportsTools: false },
      ],
      fetchedAt: '2026-12-25T00:09:00.000Z',
    },
    consents: { hostTools: false, network: false },
    secretPresence: {},
    ...overrides,
  };
}

function providerState(items: readonly ProviderConfigSnapshot[]) {
  return {
    items,
    byId: new Map(items.map((item) => [item.id, item])),
    meta: null,
  };
}

async function seedDaemonCache(
  storage: MemoryStorage,
  daemonId: string,
  snapshot: ProviderConfigSnapshot,
): Promise<void> {
  const persistence = createLlmProviderSyncPersistence({
    storage,
    daemonId,
    now: () => NOW,
  });
  await persistence.save(PROVIDER_KEY, {
    cursor: { epoch: 'e1', afterSyncId: 5 },
    state: providerState([snapshot]),
    hasOlder: false,
  });
  await persistence.flush();
  await rememberDaemonId(storage, daemonId);
  const typesCache = createProviderTypesCache({ storage, daemonId, now: () => NOW });
  await typesCache.save({ daemonId, types: [OMP_TYPE] });
  await typesCache.flush();
}

async function flush(turns = 200): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

function stubForbiddenWebSocket(): void {
  vi.stubGlobal(
    'WebSocket',
    class {
      constructor() {
        throw new Error('Tests must not open an unexpected WebSocket');
      }
    },
  );
}

function validConfig(): ProviderConfig {
  return {
    id: 'cfg-1',
    type: 'omp',
    label: 'OMP local',
    enabled: true,
    settings: { command: 'omp', model: 'cfg-1-model-a' },
    tools: { enabled: false, disabledTools: [] },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const date = new Date(NOW).toISOString();
const session = {
  id: 'one',
  title: 'Algebra',
  modelId: 'cfg/model',
  goal: 'Review',
  reasoningLevel: 'high',
  contextUsedTokens: 0,
  createdAt: date,
  updatedAt: date,
  lastActivityAt: date,
  busy: false,
};
const sessionsRequest = 'llm.chatSessions.sync.request';
const transcriptRequest = 'llm.chatTranscript.sync.request';

function respond(host: FakeHost, type: string, snapshot: object, hasOlder = false) {
  const request = host.pending(type);
  request.resolve({
    requestId: 'snapshot',
    ...(request.message.subscribe ? { subscriptionId: type } : {}),
    sync: { mode: 'snapshot', epoch: 'e1', headSyncId: 5, hasOlder, startSyncId: hasOlder ? 2 : 1 },
    snapshot: { ...snapshot, hasOlder },
    error: null,
  });
}

function chatRuntime() {
  const shared = new FakeSharedSource();
  const model = new LlmSettingsModel(new LlmConnection({ sharedHost: shared }));
  const source = new DaemonChatWorkspaceSource(model);
  const connect = (daemonId: string) => {
    const host = new FakeHost();
    host.status = 'connected';
    host.daemonId = daemonId;
    shared.setHost(asHost(host));
    return host;
  };
  return { model, source, connect };
}

describe('daemon-backed chat history', () => {
  test('restores subscriptions after offline startup, reconnect and daemon replacement', async () => {
    const { model, source, connect } = chatRuntime();
    const list = vi.fn();
    const transcript = vi.fn();
    const unsubscribe = source.subscribeSessions(list);
    const release = source.subscribeSession(session.id, transcript);
    expect(list).toHaveBeenLastCalledWith(null, expect.any(Error));
    model.start();
    const host = connect(DAEMON_A);
    await flush();
    const binding = model.chatHistory;
    expect(binding).not.toBeNull();
    expect(source.historyIdentity).toBe(DAEMON_A);
    respond(host, sessionsRequest, { sessions: [session] });
    respond(host, transcriptRequest, { session, messages: [] });
    await flush();
    expect(list).toHaveBeenLastCalledWith({ sessions: [session], hasOlder: false }, undefined);
    expect(transcript).toHaveBeenLastCalledWith(
      expect.objectContaining({ summary: session, contextUsedTokens: 0 }),
      undefined,
    );
    host.emitStatus('reconnecting');
    await flush();
    expect(model.chatHistory).toBeNull();
    expect(source.historyIdentity).toBe(DAEMON_A);
    host.emitStatus('connected');
    await flush();
    expect(model.chatHistory).toBe(binding);
    const updated = { ...session, title: 'New title' };
    respond(host, sessionsRequest, { sessions: [updated] });
    const late = host.pending(transcriptRequest);
    await flush();
    expect(await source.listSessions()).toEqual([updated]);
    const next = connect(DAEMON_B);
    await flush();
    expect(model.chatHistory).not.toBe(binding);
    expect(source.historyIdentity).toBe(DAEMON_B);
    respond(next, sessionsRequest, { sessions: [] });
    const missing = next.pending(transcriptRequest);
    missing.resolve({
      requestId: 'absent',
      error: { code: 'not_found', message: 'private path', retryable: false },
    });
    await flush();
    expect(transcript).toHaveBeenLastCalledWith(
      null,
      expect.objectContaining({ code: 'not_found' }),
    );
    const calls = transcript.mock.calls.length;
    late.resolve({
      requestId: 'late',
      subscriptionId: 'late',
      sync: { mode: 'snapshot', epoch: 'e1', headSyncId: 1 },
      snapshot: { session, messages: [], hasOlder: false },
      error: null,
    });
    await flush();
    expect(transcript).toHaveBeenCalledTimes(calls);
    expect(await source.listSessions()).toEqual([]);
    release();
    unsubscribe();
    source.dispose();
    model.dispose();
  });

  test('shares initial reads with listeners and pages merged sessions and stopped messages', async () => {
    const { model, source, connect } = chatRuntime();
    model.start();
    const host = connect(DAEMON_A);
    await flush();
    const transcript = vi.fn();
    const release = source.subscribeSession(session.id, transcript);
    const page = source.listSessionPage();
    const first = source.loadSession(session.id);
    await flush();
    const stopped = {
      id: 'a',
      turnId: 'turn',
      role: 'assistant',
      text: 'Partial',
      status: 'stopped',
      seq: 2,
      createdAt: date,
    };
    const learner = {
      id: 'l',
      turnId: 'turn',
      role: 'learner',
      text: 'Question',
      seq: 1,
      createdAt: date,
    };
    respond(host, sessionsRequest, { sessions: [session] }, true);
    respond(host, transcriptRequest, { session, messages: [stopped] }, true);
    await expect(page).resolves.toEqual({ sessions: [session], hasOlder: true });
    await expect(first).resolves.toMatchObject({
      messages: [stopped],
      hasOlder: true,
      contextUsedTokens: 0,
    });
    const older = { ...session, id: 'two', lastActivityAt: new Date(NOW - 1000).toISOString() };
    const sessions = source.loadOlderSessions();
    const messages = source.loadOlderMessages(session.id);
    await flush();
    expect(host.pending(transcriptRequest).message.page).toMatchObject({
      direction: 'before',
      cursor: 2,
    });
    respond(host, sessionsRequest, { sessions: [older] });
    respond(host, transcriptRequest, { session, messages: [learner] });
    await expect(sessions).resolves.toEqual({ sessions: [session, older], hasOlder: false });
    await expect(messages).resolves.toMatchObject({
      messages: [learner, stopped],
      hasOlder: false,
      summary: session,
    });
    expect(transcript).toHaveBeenLastCalledWith(
      expect.objectContaining({ messages: [learner, stopped] }),
      undefined,
    );
    host.removeSession(transcriptRequest, session.id);
    await flush();
    expect(transcript).toHaveBeenLastCalledWith(
      null,
      expect.objectContaining({ code: 'not_found' }),
    );
    await expect(source.loadSession(session.id)).rejects.toMatchObject({ code: 'not_found' });
    release();
    source.dispose();
    model.dispose();
  });

  test('commands go through the connected settings client, with safe conflict and missing errors', async () => {
    const { model, source, connect } = chatRuntime();
    model.start();
    const host = connect(DAEMON_A);
    await flush();
    const command = (action: string, args: object, result: object | null, code?: string) => {
      const req = host.requests.find((row) => row.message.action === action && !row.settled);
      if (!req) throw new Error(`Missing command: ${action}`);
      expect(req.message).toMatchObject({ action, args });
      req.resolve({
        requestId: req.message.requestId,
        action,
        result,
        error: code ? { code, message: 'private', retryable: false } : null,
      });
    };
    const args = { sessionId: session.id, modelId: session.modelId, goal: null };
    const updated = source.updateSession(args);
    command('updateChatSession', args, session);
    await expect(updated).resolves.toEqual(session);
    const forkArgs = { sessionId: session.id, messageId: 'a' };
    const branch = source.forkSession(forkArgs);
    command('forkChatSession', forkArgs, { ...session, id: 'fork' });
    await expect(branch).resolves.toMatchObject({ id: 'fork' });
    const busy = source.deleteSession(session.id);
    command('deleteChatSession', { sessionId: session.id }, null, 'conflict');
    await expect(busy).rejects.toMatchObject({ kind: 'busy' });
    const deleted = source.deleteSession(session.id);
    command('deleteChatSession', { sessionId: session.id }, { sessionId: session.id });
    await expect(deleted).resolves.toBeUndefined();
    const missing = source.loadSession(session.id);
    await flush();
    host.pending(transcriptRequest).resolve({
      requestId: 'gone',
      error: { code: 'not_found', message: 'private', retryable: false },
    });
    await expect(missing).rejects.toMatchObject({
      code: 'not_found',
      message: 'This saved session was not found.',
    });
    source.dispose();
    model.dispose();
  });
});

describe('LLM cold-start catalog cache', () => {
  test('shows cached providers, models and metadata while offline and blocks daemon actions', async () => {
    stubForbiddenWebSocket();
    const storage = new MemoryStorage();
    const seeded = providerSnapshot('cfg-1', {
      diagnostic: 'spawn /home/alice/bin/omp failed',
      status: { state: 'ready', diagnostic: 'catalog cached /home/alice/omp' },
    });
    await seedDaemonCache(storage, DAEMON_A, seeded);
    const storedBefore = storage.serialized();
    expect(storedBefore).not.toContain('/home/alice');
    const identityRecord = JSON.parse(
      storage.entries.get(REMEMBERED_DAEMON_ID_KEY) ?? '{}',
    ) as Record<string, unknown>;
    expect(identityRecord).toEqual({ version: 1, daemonId: DAEMON_A });

    const connection = new LlmConnection({
      storage,
      now: () => NOW,
      freshnessWindowMs: FRESH_WINDOW,
    });
    const model = new LlmSettingsModel(connection, {
      now: () => NOW,
      freshnessWindowMs: FRESH_WINDOW,
    });
    model.start();
    expect(model.catalogLoading).toBe(true);
    await flush();

    expect(connection.status).toBe('disconnected');
    expect(connection.isConnected).toBe(false);
    expect(connection.daemonId).toBe(DAEMON_A);
    expect(model.connected).toBe(false);
    expect(model.daemonId).toBe(DAEMON_A);
    expect(model.catalogLoading).toBe(false);
    expect(model.providerTypesLoaded).toBe(true);
    expect(model.providerTypes.map((entry) => entry.type)).toEqual(['omp']);

    const view = model.providerView('cfg-1');
    expect(view?.models.map((entry) => entry.id)).toEqual(['cfg-1-model-a', 'cfg-1-model-b']);
    expect(view?.stale).toBe(true);
    expect(view?.connected).toBe(false);
    expect(view?.canMutate).toBe(false);
    expect(view?.refreshing).toBe(false);
    expect(model.modelOptions.map((option) => option.id)).toEqual([
      encodeLlmRouteId('cfg-1', 'cfg-1-model-a'),
      encodeLlmRouteId('cfg-1', 'cfg-1-model-b'),
    ]);
    expect(model.modelOptions[0]).toMatchObject({
      status: 'unavailable',
      unavailableReason: 'disconnected',
      stale: true,
    });

    expect(model.taskClient).toBeNull();
    expect((await model.refreshProvider('cfg-1')).ok).toBe(false);
    expect((await model.testProvider('cfg-1')).ok).toBe(false);
    expect((await model.saveProvider(validConfig())).ok).toBe(false);
    expect((await model.setProviderModels('cfg-1', { manual: [], hidden: [] })).ok).toBe(false);
    expect((await model.removeProvider('cfg-1')).ok).toBe(false);
    expect((await model.setProviderSecret('cfg-1', 'apiKey', 'secret-value')).ok).toBe(false);
    expect((await model.setDefaultRoute({ configId: 'cfg-1', model: 'cfg-1-model-a' })).ok).toBe(
      false,
    );
    expect((await model.allowChat()).ok).toBe(false);

    await model.openCatalog();
    expect(model.providerView('cfg-1')?.refreshing).toBe(false);
    expect(model.providerView('cfg-1')?.models).toHaveLength(2);
    expect(storage.serialized()).not.toContain('secret-value');
    model.dispose();
  });

  test('revalidates the same daemon cache through the persisted cursor when the connection returns', async () => {
    stubForbiddenWebSocket();
    const storage = new MemoryStorage();
    await seedDaemonCache(storage, DAEMON_A, providerSnapshot('cfg-1'));
    let host: FakeHost | null = null;
    const connection = new LlmConnection({
      storage,
      now: () => NOW,
      freshnessWindowMs: FRESH_WINDOW,
      createHost: () => {
        host = new FakeHost();
        host.daemonId = DAEMON_A;
        return asHost(host);
      },
    });
    const model = new LlmSettingsModel(connection, {
      now: () => NOW,
      freshnessWindowMs: FRESH_WINDOW,
    });
    model.start();
    await flush();
    expect(model.providers.map((entry) => entry.configId)).toEqual(['cfg-1']);

    model.setEndpointDraft(` ${ENDPOINT} `);
    model.setTokenDraft(TOKEN);
    model.connect();
    expect(model.tokenDraft).toBe('');
    expect(connection.status).toBe('connecting');
    expect(model.providers).toHaveLength(1);
    expect(host).not.toBeNull();

    host!.emitStatus('closed');
    await flush();
    expect(connection.status).toBe('error');
    expect(model.connected).toBe(false);
    expect(model.providers.map((entry) => entry.configId)).toEqual(['cfg-1']);
    expect(model.providerView('cfg-1')?.stale).toBe(true);

    host!.daemonId = DAEMON_A;
    host!.emitStatus('connected');
    await flush();
    expect(connection.status).toBe('ready');
    expect(connection.daemonId).toBe(DAEMON_A);
    expect(model.connected).toBe(true);
    expect(model.providers.map((entry) => entry.configId)).toEqual(['cfg-1']);
    expect(model.providerView('cfg-1')?.models.map((entry) => entry.id)).toEqual([
      'cfg-1-model-a',
      'cfg-1-model-b',
    ]);
    expect(model.providerView('cfg-1')?.stale).toBe(true);

    const request = host!.pendingProviderRequest();
    expect(request).toBeDefined();
    expect(request?.message).toMatchObject({
      type: 'llm.providers.sync.request',
      subscribe: {},
      sync: { epoch: 'e1', afterSyncId: 5 },
    });
    const updated = providerSnapshot('cfg-1', {
      label: 'Updated provider',
      catalog: {
        models: [{ id: 'new-model', label: 'New Model', supportsTools: false }],
        fetchedAt: '2026-12-25T00:09:50.000Z',
      },
    });
    request!.resolve({
      requestId: 'providers-changes',
      sync: { mode: 'changes', epoch: 'e1', headSyncId: 6 },
      delta: { upserts: [{ syncId: 6, value: updated }], removals: [] },
      error: null,
      subscriptionId: 'sub-providers',
    });
    await flush();
    await flush();

    const view = model.providerView('cfg-1');
    expect(view?.label).toBe('Updated provider');
    expect(view?.models.map((entry) => entry.id)).toEqual(['new-model']);
    expect(view?.stale).toBe(false);
    expect(model.modelOptions[0]).toMatchObject({
      id: encodeLlmRouteId('cfg-1', 'new-model'),
      status: 'ready',
    });
    const metadataRequests = host!.requests.filter(
      (entry) => entry.responseType === 'llm.settings.response',
    );
    expect(metadataRequests.map((entry) => entry.message.action)).toEqual(['getProviderTypes']);
    const settingsAction = (entry: PendingHostRequest): unknown =>
      (entry.message as { action?: unknown }).action;
    expect(
      host!.requests.some(
        (entry) =>
          entry.responseType === 'llm.settings.response' &&
          (settingsAction(entry) === 'refreshCatalog' || settingsAction(entry) === 'testProvider'),
      ),
    ).toBe(false);
    const cached = await createLlmProviderSyncPersistence({
      storage,
      daemonId: DAEMON_A,
    }).load(PROVIDER_KEY);
    const cachedProvider = (cached?.state as { items: ProviderConfigSnapshot[] } | undefined)
      ?.items[0];
    expect(cachedProvider?.catalog.models.map((model) => model.id)).toEqual(['new-model']);
    const stored = storage.serialized();
    expect(stored).not.toContain(TOKEN);
    expect(stored).not.toContain(ENDPOINT);
    model.dispose();
  });

  test('clears the previous daemon view and loads only the new daemon scope on identity switch', async () => {
    stubForbiddenWebSocket();
    const storage = new MemoryStorage();
    await seedDaemonCache(storage, DAEMON_A, providerSnapshot('provider-a'));
    await seedDaemonCache(storage, DAEMON_B, providerSnapshot('provider-b'));
    await rememberDaemonId(storage, DAEMON_A);
    let host: FakeHost | null = null;
    const connection = new LlmConnection({
      storage,
      now: () => NOW,
      freshnessWindowMs: FRESH_WINDOW,
      createHost: () => {
        host = new FakeHost();
        host.daemonId = DAEMON_B;
        return asHost(host);
      },
    });
    const model = new LlmSettingsModel(connection, {
      now: () => NOW,
      freshnessWindowMs: FRESH_WINDOW,
    });
    model.start();
    await flush();
    expect(model.providers.map((entry) => entry.configId)).toEqual(['provider-a']);
    const epochBeforeSwitch = connection.clearEpoch;

    model.setEndpointDraft(ENDPOINT);
    model.setTokenDraft(TOKEN);
    model.connect();
    host!.daemonId = DAEMON_B;
    host!.emitStatus('connected');
    await flush();
    await flush();

    expect(connection.daemonId).toBe(DAEMON_B);
    expect(connection.clearEpoch).toBeGreaterThan(epochBeforeSwitch);
    expect(model.daemonId).toBe(DAEMON_B);
    expect(model.providers.map((entry) => entry.configId)).toEqual(['provider-b']);
    expect(model.providerView('provider-a')).toBeNull();
    expect(model.providerView('provider-b')?.models.map((entry) => entry.id)).toEqual([
      'provider-b-model-a',
      'provider-b-model-b',
    ]);
    expect(model.modelOptions.map((option) => option.id)).toEqual([
      encodeLlmRouteId('provider-b', 'provider-b-model-a'),
      encodeLlmRouteId('provider-b', 'provider-b-model-b'),
    ]);
    expect(JSON.parse(storage.entries.get(REMEMBERED_DAEMON_ID_KEY) ?? '{}')).toEqual({
      version: 1,
      daemonId: DAEMON_B,
    });

    host!.daemonId = DAEMON_A;
    host!.emitStatus('connected');
    await flush();
    await flush();
    expect(connection.daemonId).toBe(DAEMON_A);
    expect(model.daemonId).toBe(DAEMON_A);
    expect(model.providers.map((entry) => entry.configId)).toEqual(['provider-a']);
    expect(model.providerView('provider-b')).toBeNull();
    expect(JSON.parse(storage.entries.get(REMEMBERED_DAEMON_ID_KEY) ?? '{}')).toEqual({
      version: 1,
      daemonId: DAEMON_A,
    });
    model.dispose();
  });

  test('shows cached providers before the desktop shared host connects without a second bridge', async () => {
    stubForbiddenWebSocket();
    const storage = new MemoryStorage();
    await seedDaemonCache(storage, DAEMON_A, providerSnapshot('cfg-1'));
    const source = new FakeSharedSource();
    const connection = new LlmConnection({
      sharedHost: source,
      storage,
      now: () => NOW,
      freshnessWindowMs: FRESH_WINDOW,
    });
    const model = new LlmSettingsModel(connection, {
      now: () => NOW,
      freshnessWindowMs: FRESH_WINDOW,
    });
    model.start();
    await flush();

    expect(connection.desktop).toBe(true);
    expect(connection.status).toBe('connecting');
    expect(connection.isConnected).toBe(false);
    expect(connection.daemonId).toBe(DAEMON_A);
    expect(model.connected).toBe(false);
    expect(model.providerView('cfg-1')?.models.map((entry) => entry.id)).toEqual([
      'cfg-1-model-a',
      'cfg-1-model-b',
    ]);
    expect(model.providerView('cfg-1')?.stale).toBe(true);
    expect(model.providerView('cfg-1')?.connected).toBe(false);
    expect(model.modelOptions[0]).toMatchObject({
      status: 'unavailable',
      unavailableReason: 'disconnected',
    });
    const offlineGeneration = connection.sessionGeneration;
    const host = new FakeHost();
    host.status = 'connected';
    host.daemonId = DAEMON_A;
    source.setHost(asHost(host));
    await flush();

    expect(connection.status).toBe('ready');
    expect(connection.daemonId).toBe(DAEMON_A);
    expect(connection.sessionGeneration).toBeGreaterThan(offlineGeneration);
    expect(host.disposed).toBe(false);
    expect(model.providerView('cfg-1')?.models.map((entry) => entry.id)).toEqual([
      'cfg-1-model-a',
      'cfg-1-model-b',
    ]);
    model.dispose();
    expect(host.disposed).toBe(false);
  });

  test('ignores corrupt identities and falls back to memory when the daemon exposes no identity', async () => {
    stubForbiddenWebSocket();
    const corruptStorage = new MemoryStorage();
    corruptStorage.entries.set(REMEMBERED_DAEMON_ID_KEY, '{bad json');
    const corruptConnection = new LlmConnection({
      storage: corruptStorage,
      now: () => NOW,
      freshnessWindowMs: FRESH_WINDOW,
    });
    const corruptModel = new LlmSettingsModel(corruptConnection, {
      now: () => NOW,
      freshnessWindowMs: FRESH_WINDOW,
    });
    corruptModel.start();
    await flush();
    expect(corruptConnection.daemonId).toBeNull();
    expect(corruptModel.providers).toEqual([]);
    expect(corruptStorage.entries.has(REMEMBERED_DAEMON_ID_KEY)).toBe(false);
    corruptModel.dispose();

    const storage = new MemoryStorage();
    await seedDaemonCache(storage, DAEMON_A, providerSnapshot('cfg-1'));
    let host: FakeHost | null = null;
    const connection = new LlmConnection({
      storage,
      now: () => NOW,
      freshnessWindowMs: FRESH_WINDOW,
      createHost: () => {
        host = new FakeHost();
        host.daemonId = null;
        return asHost(host);
      },
    });
    const model = new LlmSettingsModel(connection, {
      now: () => NOW,
      freshnessWindowMs: FRESH_WINDOW,
    });
    model.start();
    await flush();
    expect(model.providers).toHaveLength(1);

    model.setEndpointDraft(ENDPOINT);
    model.setTokenDraft(TOKEN);
    model.connect();
    host!.emitStatus('connected');
    await flush();
    expect(connection.daemonId).toBeNull();
    expect(connection.scopeKey?.startsWith('memory:')).toBe(true);
    expect(model.providers).toEqual([]);
    expect(model.modelOptions).toEqual([]);
    expect(storage.entries.has(REMEMBERED_DAEMON_ID_KEY)).toBe(false);
    model.dispose();
  });

  test('createLlmConnectionModel accepts storage and exposes the offline cache', async () => {
    stubForbiddenWebSocket();
    const storage = new MemoryStorage();
    await seedDaemonCache(storage, DAEMON_A, providerSnapshot('cfg-1'));
    const { model, connection } = createLlmConnectionModel(undefined, {
      storage,
      now: () => NOW,
      freshnessWindowMs: FRESH_WINDOW,
    });
    model.start();
    await flush();
    expect(connection.daemonId).toBe(DAEMON_A);
    expect(model.providers.map((entry) => entry.configId)).toEqual(['cfg-1']);
    model.dispose();
  });
});
