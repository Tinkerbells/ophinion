import { describe, expect, test } from 'vitest';
import { SyncedStoreRegistry } from './registry.js';
import {
  FakeHost,
  TestItems,
  changesResponse,
  liveFrame,
  snapshotResponse,
  type TestItem,
} from './test-utils/fake-host.js';

const flush = async (turns = 8): Promise<void> => {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
};

const ids = (state: { items: readonly TestItem[] } | null | undefined) =>
  state?.items.map((item) => item.id) ?? [];

async function setup() {
  const host = new FakeHost();
  const errors: string[] = [];
  const registry = new SyncedStoreRegistry({
    host,
    onError: (_error, context) => errors.push(context),
  });
  const store = registry.store(TestItems, { list: 'l' });
  store.subscribe(() => {});
  await host.subscriptions[0]?.waitForObserver();
  host.acceptObserve(0, snapshotResponse('e1', 1, [{ id: 'a' }]));
  await flush();
  return { host, registry, store, errors };
}

describe('client sync wire validation', () => {
  test('ignores live updates with non-integer sync ids without advancing the cursor', async () => {
    const { host, registry, store } = await setup();
    const sub = host.subscriptions[0]!;
    const sid = sub.subscriptionId ?? 'sub-1';
    sub.emit({
      subscriptionId: sid,
      epoch: 'e1',
      prevSyncId: 1,
      syncId: 2.5,
      event: { upserts: [{ syncId: 2.5, value: { id: 'bad' } }], removals: [] },
    });
    await flush();

    expect(ids(store.getSnapshot().data)).toEqual(['a']);
    expect(store.getSnapshot().status).toBe('ready');
    expect(store.getSnapshot().error).toBeNull();
    expect(host.requests).toHaveLength(1);

    const valid = liveFrame('e1', 1, 2, { id: 'b' }, sid);
    sub.emit({ ...valid, extra: 'ignored' } as unknown as typeof valid);
    await flush();
    expect(ids(store.getSnapshot().data)).toEqual(['a', 'b']);
    registry.clear();
  });

  test('rejects malformed snapshot metadata without replacing state', async () => {
    const { host, registry, store } = await setup();
    const sub = host.subscriptions[0]!;
    const sid = sub.subscriptionId ?? 'sub-1';
    sub.emit(liveFrame('e1', 5, 6, { id: 'gap' }, sid));
    await flush();
    const catchUp = host.requests.at(-1)!;
    catchUp.resolve({
      requestId: String(catchUp.message.requestId),
      sync: { mode: 'snapshot', epoch: 'e1', headSyncId: -1 },
      snapshot: { items: [], meta: null },
      error: null,
    });
    await flush();

    expect(ids(store.getSnapshot().data)).toEqual(['a']);
    expect(store.getSnapshot().status).toBe('error');
    expect(store.getSnapshot().error?.code).toBe('unavailable');
    registry.clear();
  });

  test('rejects an epoch-mismatched changes response instead of applying its delta', async () => {
    const { host, registry, store } = await setup();
    const sub = host.subscriptions[0]!;
    const sid = sub.subscriptionId ?? 'sub-1';
    sub.emit(liveFrame('e1', 5, 6, { id: 'gap' }, sid));
    await flush();
    host.requests
      .at(-1)!
      .resolve(changesResponse('e2', 2, [{ syncId: 2, value: { id: 'wrong-epoch' } }]));
    await flush();

    expect(ids(store.getSnapshot().data)).toEqual(['a']);
    expect(store.getSnapshot().status).toBe('error');
    registry.clear();
  });

  test('rejects a malformed error envelope instead of surfacing its code', async () => {
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host, onError: () => undefined });
    const store = registry.store(TestItems, { list: 'l' });
    store.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    const subscribe = host.requests.at(-1)!;
    subscribe.resolve({
      requestId: String(subscribe.message.requestId),
      error: { code: 'bogus', message: 'bad', retryable: 'yes' },
    });
    await flush();

    expect(store.getSnapshot().status).toBe('error');
    expect(store.getSnapshot().error?.code).toBe('unavailable');
    expect(ids(store.getSnapshot().data)).toEqual([]);
    registry.clear();
  });
});
