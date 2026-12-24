import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createDaemonRuntime, type DaemonRuntime } from '../packages/daemon/dist/runtime/index.js';
import { createMemoryCollectionBackend } from '../packages/daemon/dist/sync/index.js';
import { WebSocketSyncHost, type WebSocketLike } from '../packages/client/dist/transport/index.js';
import { SyncedStoreRegistry, SyncTransactionClient } from '../packages/client/dist/sync/index.js';
import { createLlmSettingsClient, openLlmSyncStores } from '../packages/client/dist/llm/index.js';
import {
  createLearningClient,
  openLearningStores,
} from '../packages/client/dist/learning/index.js';
import { defineSyncCollection } from '../packages/protocol/dist/sync/descriptor.js';
import { defineSyncTransaction } from '../packages/protocol/dist/sync/transaction.js';

interface Item {
  id: string;
  text?: string;
}

const Items = defineSyncCollection({
  prefix: 'e2e.items',
  key: (args: { list: string }) => args.list,
  itemId: (item: Item) => item.id,
});
const AddItem = defineSyncTransaction<'e2e.items', { list: string }, { item: Item }>({
  prefix: 'e2e.items',
  key: (args) => args.list,
});

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('Condition timed out');
    // Real loopback socket events are under test, so a short poll is deliberate here.
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('daemon runtime and WebSocket client integration', () => {
  test('sync, transactions, settings, live delivery and reconnect catch-up work end to end', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ophinion-runtime-e2e-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const errors: unknown[] = [];
    const runtime: DaemonRuntime = await createDaemonRuntime({
      dataDir,
      token: 'e2e-token',
      host: '127.0.0.1',
      port: 0,
      onError: (error) => errors.push(error),
    });
    cleanups.push(() => runtime.stop());
    const items = new Map<string, Item>();
    const backend = createMemoryCollectionBackend({
      resource: Items,
      sequencer: runtime.sequencer,
      read: async () => ({ items: [...items.values()], meta: null }),
    });
    runtime.registerResource({ resource: Items, backend });
    runtime.registerTransaction({
      transaction: AddItem,
      commit: async (request) => {
        items.set(request.intent.item.id, request.intent.item);
        await backend.notifyChanged({ list: request.args.list });
        const state = await backend.read({ list: request.args.list });
        return { status: 'accepted', syncId: state.headSyncId };
      },
    });
    const address = await runtime.start();
    expect(address.port).toBeGreaterThan(0);

    const sockets: WebSocketLike[] = [];
    const host = new WebSocketSyncHost({
      url: address.url,
      token: 'e2e-token',
      backoff: { initialMs: 60, maxMs: 120 },
      requestTimeoutMs: 3000,
      onError: (error) => errors.push(error),
      webSocketFactory: (url) => {
        const socket = new globalThis.WebSocket(url) as unknown as WebSocketLike;
        sockets.push(socket);
        return socket;
      },
    });
    cleanups.push(() => host.dispose());
    await waitFor(() => host.status === 'connected');

    const registry = new SyncedStoreRegistry({
      host,
      backoff: { initialMs: 60, maxMs: 120 },
      onError: (error) => errors.push(error),
    });
    registry.connected();
    cleanups.push(() => registry.clear());
    host.addStatusListener((status) => {
      if (status === 'reconnecting') registry.disconnected();
      if (status === 'connected') registry.connected();
    });

    const stores = openLlmSyncStores(registry);
    const learningStores = openLearningStores(registry);
    const unsubscribeGroups = stores.toolGroups.subscribe(() => undefined);
    const unsubscribeGraph = learningStores.graph.subscribe(() => undefined);
    const unsubscribePlan = learningStores.plan.subscribe(() => undefined);
    const store = registry.store(Items, { list: 'main' });
    const unsubscribeItems = store.subscribe(() => undefined);
    cleanups.push(() => unsubscribeGroups());
    cleanups.push(() => unsubscribeGraph());
    cleanups.push(() => unsubscribePlan());
    cleanups.push(() => unsubscribeItems());
    await waitFor(() => stores.toolGroups.getSnapshot().status === 'ready');
    await waitFor(() => learningStores.graph.getSnapshot().status === 'ready');
    await waitFor(() => learningStores.plan.getSnapshot().status === 'ready');
    await waitFor(() => store.getSnapshot().status === 'ready');

    const settings = createLlmSettingsClient(host);
    await settings.setToolsEnabled(true);
    await waitFor(() => stores.toolGroups.getSnapshot().data?.meta.enabled === true);

    const transactions = new SyncTransactionClient({
      host,
      clientId: 'e2e-client',
      registry,
    });
    transactions.connected();
    cleanups.push(() => transactions.dispose());
    const accepted = await transactions.submit({
      transaction: AddItem,
      args: { list: 'main' },
      intent: { item: { id: 'i1', text: 'hello' } },
    });
    expect(accepted).toMatchObject({ status: 'accepted', error: null });
    await waitFor(() => store.getSnapshot().data?.items?.some((item) => item.id === 'i1') === true);

    const learning = createLearningClient({
      host,
      clientId: 'e2e-learning',
      registry,
    });
    learning.connected();
    cleanups.push(() => learning.dispose());
    const conceptResult = await learning.upsertConcept({
      id: 'c1',
      title: 'Concept One',
      topic: 'math',
    });
    expect(conceptResult).toMatchObject({ status: 'accepted', error: null });
    await waitFor(
      () => learningStores.graph.getSnapshot().data?.byId.get('c1')?.title === 'Concept One',
    );
    await waitFor(() => learningStores.plan.getSnapshot().data?.items[0]?.conceptId === 'c1');
    const attemptResult = await learning.recordAttempt({
      conceptId: 'c1',
      mode: 'diagnostic',
      outcome: 'correct',
    });
    expect(attemptResult).toMatchObject({ status: 'accepted', error: null });
    await waitFor(
      () => learningStores.graph.getSnapshot().data?.byId.get('c1')?.mastery === 'mastered',
    );
    await waitFor(() => learningStores.plan.getSnapshot().data?.items.length === 0);

    const firstSocket = sockets.at(-1);
    expect(firstSocket).toBeDefined();
    firstSocket?.close();
    await waitFor(() => host.status === 'reconnecting');
    const response = await runtime.llm.settingsRouter.handle(
      {
        requestId: 'offline-settings',
        action: 'setToolsEnabled',
        args: { enabled: false },
      },
      { callerId: 'local', admin: true },
    );
    expect(response.error).toBeNull();
    await waitFor(() => host.status === 'connected' && sockets.length >= 2);
    await waitFor(() => stores.toolGroups.getSnapshot().status === 'ready');
    await waitFor(() => stores.toolGroups.getSnapshot().data?.meta.enabled === false);
    await waitFor(
      () => learningStores.graph.getSnapshot().data?.byId.get('c1')?.mastery === 'mastered',
    );

    expect(errors).toEqual([]);
  });
});
