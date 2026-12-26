import { describe, expect, test } from 'vitest';
import type {
  ChatMessage,
  ChatSessionSummary,
  ChatSessionsSnapshot,
  ChatTranscriptSnapshot,
} from '@ophinion/protocol/llm';
import { SyncedStoreRegistry, partitionKeyOf, type SyncPersistence } from '../sync/index.js';
import { FakeHost, createManualScheduler } from '../sync/test-utils/fake-host.js';
import { llmSyncResources } from '@ophinion/protocol/llm';
import { openChatSessionsStream, openChatTranscriptStream } from './chat-history.js';

const flush = async (turns = 16): Promise<void> => {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
};

const BASE_TIME = '2026-01-01T00:00:00.000Z';

function session(
  id: string,
  activity = BASE_TIME,
  overrides: Partial<ChatSessionSummary> = {},
): ChatSessionSummary {
  return {
    id,
    title: `Session ${id}`,
    modelId: 'cfg-1/model-a',
    createdAt: BASE_TIME,
    updatedAt: activity,
    lastActivityAt: activity,
    busy: false,
    ...overrides,
  };
}

function message(
  id: string,
  seq: number,
  role: ChatMessage['role'],
  overrides: Partial<ChatMessage> = {},
): ChatMessage {
  return {
    id,
    turnId: `turn-${id}`,
    seq,
    role,
    text: `text ${id}`,
    createdAt: BASE_TIME,
    ...overrides,
  };
}

function snapshotResponse(
  epoch: string,
  headSyncId: number,
  payload: unknown,
  options: {
    readonly hasOlder?: boolean;
    readonly startSyncId?: number;
    readonly reason?: string;
  } = {},
): Record<string, unknown> {
  return {
    requestId: `snapshot-${headSyncId}`,
    sync: {
      mode: 'snapshot',
      epoch,
      headSyncId,
      ...(options.hasOlder !== undefined ? { hasOlder: options.hasOlder } : {}),
      ...(options.startSyncId !== undefined ? { startSyncId: options.startSyncId } : {}),
      ...(options.reason !== undefined ? { reason: options.reason } : {}),
    },
    snapshot: payload,
    error: null,
  };
}

function updateFrame(
  subscriptionId: string,
  epoch: string,
  prevSyncId: number,
  syncId: number,
  event: unknown,
): Record<string, unknown> {
  return { subscriptionId, epoch, prevSyncId, syncId, event };
}

function sessionsPayload(sessions: ChatSessionSummary[], hasOlder: boolean): ChatSessionsSnapshot {
  return { sessions, hasOlder };
}

function transcriptPayload(
  sessionId: string,
  messages: ChatMessage[],
  hasOlder: boolean,
  activity?: string,
): ChatTranscriptSnapshot {
  return {
    session: session(sessionId, activity),
    messages,
    hasOlder,
  };
}

describe('chat sessions stream', () => {
  test('loads one live bootstrap, orders summaries and applies live upsert/remove', async () => {
    const host = new FakeHost();
    const scheduler = createManualScheduler();
    const registry = new SyncedStoreRegistry({ host, scheduler });
    const stream = openChatSessionsStream(registry);
    const seen: Array<ChatSessionsSnapshot | null> = [];
    const errors: unknown[] = [];
    stream.subscribe((state, error) => {
      seen.push(state);
      if (error !== undefined) errors.push(error);
    });

    const loadPromise = stream.load();
    await host.subscriptions[0]?.waitForObserver();
    expect(host.requests).toHaveLength(1);
    expect(host.requests[0]?.message).toMatchObject({
      type: 'llm.chatSessions.sync.request',
      args: {},
      subscribe: {},
    });
    host.acceptObserve(
      0,
      snapshotResponse(
        'e1',
        1,
        sessionsPayload(
          [session('a', '2026-01-01T00:00:10.000Z'), session('b', '2026-01-01T00:00:20.000Z')],
          false,
        ),
        { hasOlder: false, startSyncId: 10 },
      ),
    );
    const loaded = await loadPromise;
    expect(loaded.sessions.map((entry) => entry.id)).toEqual(['b', 'a']);
    expect(errors).toEqual([]);

    const sub = host.subscriptions[0]!;
    const sid = sub.subscriptionId ?? 'sub-1';
    sub.emit(
      updateFrame(sid, 'e1', 1, 2, {
        kind: 'upsert',
        session: session('c', '2026-01-01T00:00:30.000Z'),
      }) as never,
    );
    await flush();
    expect(seen.at(-1)?.sessions.map((entry) => entry.id)).toEqual(['c', 'b', 'a']);

    sub.emit(
      updateFrame(sid, 'e1', 2, 3, {
        kind: 'upsert',
        session: session('a', '2026-01-01T00:00:40.000Z', { title: 'Renamed' }),
      }) as never,
    );
    await flush();
    expect(seen.at(-1)?.sessions.map((entry) => entry.id)).toEqual(['a', 'c', 'b']);
    expect(seen.at(-1)?.sessions[0]?.title).toBe('Renamed');

    sub.emit(updateFrame(sid, 'e1', 3, 4, { kind: 'remove', sessionId: 'b' }) as never);
    await flush();
    expect(seen.at(-1)?.sessions.map((entry) => entry.id)).toEqual(['a', 'c']);

    stream.close();
    await flush();
    expect(sub.released).toBe(true);
  });

  test('prepends older session pages without duplicates and keeps merged hasOlder', async () => {
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host, scheduler: createManualScheduler() });
    const stream = openChatSessionsStream(registry);
    const loadPromise = stream.load();
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(
      0,
      snapshotResponse(
        'e1',
        5,
        sessionsPayload(
          [session('d', '2026-01-01T00:00:40.000Z'), session('c', '2026-01-01T00:00:30.000Z')],
          true,
        ),
        { hasOlder: true, startSyncId: 30 },
      ),
    );
    await loadPromise;

    const olderPromise = stream.loadOlder();
    await flush();
    const olderRequest = host.requests.at(-1)!;
    expect(olderRequest.message.page).toEqual({ direction: 'before', cursor: 30 });
    olderRequest.resolve(
      snapshotResponse(
        'e1',
        5,
        sessionsPayload(
          [
            session('b', '2026-01-01T00:00:20.000Z'),
            session('c', '2026-01-01T00:00:05.000Z'),
            session('a', '2026-01-01T00:00:10.000Z'),
          ],
          true,
        ),
        { hasOlder: true, startSyncId: 10 },
      ),
    );
    const merged = await olderPromise;
    expect(merged.sessions.map((entry) => entry.id)).toEqual(['d', 'c', 'b', 'a']);
    expect(merged.sessions.find((entry) => entry.id === 'c')?.lastActivityAt).toBe(
      '2026-01-01T00:00:30.000Z',
    );
    expect(merged.hasOlder).toBe(true);
    stream.close();
  });

  test('discards a stale older page when a same-epoch catch-up resets the tail', async () => {
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host, scheduler: createManualScheduler() });
    const stream = openChatSessionsStream(registry);
    stream.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(
      0,
      snapshotResponse('e1', 5, sessionsPayload([session('x', '2026-01-01T00:00:50.000Z')], true), {
        hasOlder: true,
        startSyncId: 50,
      }),
    );
    await flush();

    const olderPromise = stream.loadOlder();
    await flush();
    const olderRequest = host.requests.at(-1)!;
    expect(olderRequest.message.page).toEqual({ direction: 'before', cursor: 50 });

    const reconcile = registry.reconcilePartition(
      partitionKeyOf(llmSyncResources.chatSessions, {}),
    );
    await flush();
    const catchUpRequest = host.requests.at(-1)!;
    expect(catchUpRequest.message.sync).toEqual({ epoch: 'e1', afterSyncId: 5 });
    catchUpRequest.resolve(
      snapshotResponse('e1', 8, sessionsPayload([session('z', '2026-01-01T00:01:20.000Z')], true), {
        hasOlder: true,
        startSyncId: 80,
        reason: 'cursor_expired',
      }),
    );
    await reconcile;

    olderRequest.resolve(
      snapshotResponse(
        'e1',
        8,
        sessionsPayload([session('old', '2026-01-01T00:00:40.000Z')], false),
        { hasOlder: false, startSyncId: 40 },
      ),
    );
    const merged = await olderPromise;
    expect(merged.sessions.map((entry) => entry.id)).toEqual(['z']);
    expect(merged.hasOlder).toBe(true);
    stream.close();
  });

  test('discards a stale older page after a live removal advanced the list', async () => {
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host, scheduler: createManualScheduler() });
    const stream = openChatSessionsStream(registry);
    const seen: Array<ChatSessionsSnapshot | null> = [];
    stream.subscribe((state) => {
      seen.push(state);
    });
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(
      0,
      snapshotResponse(
        'e1',
        5,
        sessionsPayload(
          [session('c', '2026-01-01T00:00:30.000Z'), session('b', '2026-01-01T00:00:20.000Z')],
          true,
        ),
        { hasOlder: true, startSyncId: 20 },
      ),
    );
    await flush();

    const olderPromise = stream.loadOlder();
    await flush();
    const olderRequest = host.requests.at(-1)!;
    expect(olderRequest.message.page).toEqual({ direction: 'before', cursor: 20 });

    const sub = host.subscriptions[0]!;
    sub.emit(
      updateFrame(sub.subscriptionId ?? 'sub-1', 'e1', 5, 6, {
        kind: 'remove',
        sessionId: 'a',
      }) as never,
    );
    await flush();
    olderRequest.resolve(
      snapshotResponse(
        'e1',
        5,
        sessionsPayload(
          [session('b', '2026-01-01T00:00:20.000Z'), session('a', '2026-01-01T00:00:10.000Z')],
          false,
        ),
        { hasOlder: false, startSyncId: 10 },
      ),
    );
    const merged = await olderPromise;
    expect(merged.sessions.map((entry) => entry.id)).toEqual(['c', 'b']);
    expect(seen.at(-1)?.sessions.map((entry) => entry.id)).toEqual(['c', 'b']);
    stream.close();
  });

  test('ignores malformed live frames and continues with valid updates', async () => {
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host, scheduler: createManualScheduler() });
    const stream = openChatSessionsStream(registry);
    stream.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(
      0,
      snapshotResponse('e1', 1, sessionsPayload([session('a')], false), {
        hasOlder: false,
        startSyncId: 100,
      }),
    );
    await flush();
    const sub = host.subscriptions[0]!;
    const sid = sub.subscriptionId ?? 'sub-1';
    sub.emit(updateFrame(sid, 'e1', 1, 2, { kind: 'upsert', session: { id: 'bad' } }) as never);
    await flush();
    expect((await stream.load()).sessions.map((entry) => entry.id)).toEqual(['a']);
    sub.emit(
      updateFrame(sid, 'e1', 2, 3, {
        kind: 'upsert',
        session: session('b', '2026-01-01T00:00:05.000Z'),
      }) as never,
    );
    await flush();
    expect((await stream.load()).sessions.map((entry) => entry.id)).toEqual(['b', 'a']);
    stream.close();
  });

  test('retries explicitly after an initial load failure', async () => {
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host, scheduler: createManualScheduler() });
    const stream = openChatSessionsStream(registry);
    const firstLoad = stream.load();
    await host.subscriptions[0]?.waitForObserver();
    host.requests[0]?.resolve({
      requestId: 'error',
      error: { code: 'unavailable', message: 'daemon busy', retryable: true },
    });
    await expect(firstLoad).rejects.toMatchObject({ envelope: { code: 'unavailable' } });

    const secondLoad = stream.load();
    await flush();
    expect(host.subscriptions).toHaveLength(2);
    await host.subscriptions[1]?.waitForObserver();
    host.acceptObserve(
      1,
      snapshotResponse('e1', 1, sessionsPayload([session('a')], false), {
        hasOlder: false,
        startSyncId: 100,
      }),
    );
    await expect(secondLoad).resolves.toMatchObject({ sessions: [{ id: 'a' }] });
    stream.close();
  });

  test('shares one partition for repeated bindings and keeps chat partitions transient', async () => {
    const calls: Array<{ readonly op: string; readonly key: string }> = [];
    const persistence: SyncPersistence = {
      load(key) {
        calls.push({ op: 'load', key });
        return null;
      },
      save(key) {
        calls.push({ op: 'save', key });
      },
      delete(key) {
        calls.push({ op: 'delete', key });
      },
    };
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({
      host,
      persistence,
      scheduler: createManualScheduler(),
    });
    const first = openChatSessionsStream(registry);
    const second = openChatSessionsStream(registry);
    const firstSeen: string[][] = [];
    const secondSeen: string[][] = [];
    first.subscribe((state) => {
      firstSeen.push(state?.sessions.map((entry) => entry.id) ?? []);
    });
    second.subscribe((state) => {
      secondSeen.push(state?.sessions.map((entry) => entry.id) ?? []);
    });
    await host.subscriptions[0]?.waitForObserver();
    expect(host.requests).toHaveLength(1);
    host.acceptObserve(
      0,
      snapshotResponse('e1', 1, sessionsPayload([session('a')], false), {
        hasOlder: false,
        startSyncId: 100,
      }),
    );
    await flush();
    expect(firstSeen.at(-1)).toEqual(['a']);
    expect(secondSeen.at(-1)).toEqual(['a']);

    first.close();
    await flush();
    expect(host.subscriptions[0]?.released).toBe(false);
    const sub = host.subscriptions[0]!;
    sub.emit(
      updateFrame(sub.subscriptionId ?? 'sub-1', 'e1', 1, 2, {
        kind: 'upsert',
        session: session('b', '2026-01-01T00:00:05.000Z'),
      }) as never,
    );
    await flush();
    expect(secondSeen.at(-1)).toEqual(['b', 'a']);
    second.close();
    await flush();
    expect(host.subscriptions[0]?.released).toBe(true);
    expect(calls.filter((call) => call.key.includes('llm.chatSessions'))).toEqual([]);
  });
});

describe('chat transcript stream', () => {
  test('loads transcript, fast-appends live turns, pages older messages and rejects removal', async () => {
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host, scheduler: createManualScheduler() });
    const stream = openChatTranscriptStream(registry, 's1');
    const events: Array<{ state: ChatTranscriptSnapshot | null; error: unknown }> = [];
    stream.subscribe((state, error) => {
      events.push({ state, error });
    });

    const loadPromise = stream.load();
    await host.subscriptions[0]?.waitForObserver();
    expect(host.requests[0]?.message).toMatchObject({
      type: 'llm.chatTranscript.sync.request',
      args: { sessionId: 's1' },
      subscribe: {},
    });
    host.acceptObserve(
      0,
      snapshotResponse(
        'e1',
        2,
        transcriptPayload('s1', [message('m3', 3, 'learner'), message('m4', 4, 'assistant')], true),
        { hasOlder: true, startSyncId: 3 },
      ),
    );
    const loaded = await loadPromise;
    expect(loaded.messages.map((entry) => entry.id)).toEqual(['m3', 'm4']);
    const sub = host.subscriptions[0]!;
    const sid = sub.subscriptionId ?? 'sub-1';

    const updated = session('s1', '2026-01-01T00:00:05.000Z', { title: 'Updated' });
    sub.emit(
      updateFrame(sid, 'e1', 2, 3, {
        kind: 'append',
        session: updated,
        messages: [message('m5', 5, 'learner'), message('m6', 6, 'assistant')],
      }) as never,
    );
    await flush();
    expect(events.at(-1)?.state?.messages.map((entry) => entry.id)).toEqual([
      'm3',
      'm4',
      'm5',
      'm6',
    ]);
    expect(events.at(-1)?.state?.session.title).toBe('Updated');

    const olderPromise = stream.loadOlder();
    await flush();
    const olderRequest = host.requests.at(-1)!;
    expect(olderRequest.message.page).toEqual({ direction: 'before', cursor: 3 });
    olderRequest.resolve(
      snapshotResponse(
        'e1',
        3,
        transcriptPayload(
          's1',
          [message('m1', 1, 'learner'), message('m2', 2, 'assistant'), message('m3', 3, 'learner')],
          false,
        ),
        { hasOlder: false, startSyncId: 1 },
      ),
    );
    const merged = await olderPromise;
    expect(merged.messages.map((entry) => entry.id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);
    expect(merged.hasOlder).toBe(false);

    sub.emit(
      updateFrame(sid, 'e1', 3, 4, {
        kind: 'append',
        session: updated,
        messages: [{ ...message('m7', 7, 'assistant'), role: 'tool' }],
      }) as never,
    );
    await flush();
    expect(events.at(-1)?.state?.messages.map((entry) => entry.id)).toEqual([
      'm1',
      'm2',
      'm3',
      'm4',
      'm5',
      'm6',
    ]);
    sub.emit(
      updateFrame(sid, 'e1', 4, 5, {
        kind: 'append',
        session: updated,
        messages: [message('m7', 7, 'assistant', { status: 'stopped' })],
      }) as never,
    );
    await flush();
    expect(events.at(-1)?.state?.messages.at(-1)).toMatchObject({
      id: 'm7',
      status: 'stopped',
    });

    sub.emit(updateFrame(sid, 'e1', 5, 6, { kind: 'remove', sessionId: 's1' }) as never);
    await flush();
    expect(events.at(-1)?.state).toBeNull();
    expect(events.at(-1)?.error).toMatchObject({ envelope: { code: 'not_found' } });
    await expect(stream.load()).rejects.toMatchObject({ envelope: { code: 'not_found' } });
    stream.close();
    await flush();
    expect(sub.released).toBe(true);
  });

  test('discards a late older page after transcript removal and rejects malformed snapshot', async () => {
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host, scheduler: createManualScheduler() });
    const stream = openChatTranscriptStream(registry, 's1');
    stream.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(
      0,
      snapshotResponse('e1', 2, transcriptPayload('s1', [message('m2', 2, 'assistant')], true), {
        hasOlder: true,
        startSyncId: 2,
      }),
    );
    await flush();

    const olderPromise = stream.loadOlder();
    await flush();
    const olderRequest = host.requests.at(-1)!;
    expect(olderRequest.message.page).toEqual({ direction: 'before', cursor: 2 });
    const sub = host.subscriptions[0]!;
    sub.emit(
      updateFrame(sub.subscriptionId ?? 'sub-1', 'e1', 2, 3, {
        kind: 'remove',
        sessionId: 's1',
      }) as never,
    );
    await flush();
    olderRequest.resolve(
      snapshotResponse('e1', 3, transcriptPayload('s1', [message('m1', 1, 'learner')], false), {
        hasOlder: false,
        startSyncId: 1,
      }),
    );
    await expect(olderPromise).rejects.toMatchObject({ envelope: { code: 'not_found' } });
    await expect(stream.load()).rejects.toMatchObject({ envelope: { code: 'not_found' } });
    stream.close();

    const mismatchHost = new FakeHost();
    const mismatchRegistry = new SyncedStoreRegistry({
      host: mismatchHost,
      scheduler: createManualScheduler(),
    });
    const mismatch = openChatTranscriptStream(mismatchRegistry, 's1');
    const mismatchLoad = mismatch.load();
    await mismatchHost.subscriptions[0]?.waitForObserver();
    mismatchHost.acceptObserve(
      0,
      snapshotResponse('e1', 1, transcriptPayload('other', [message('m1', 1, 'learner')], false), {
        hasOlder: false,
        startSyncId: 1,
      }),
    );
    await expect(mismatchLoad).rejects.toThrow(/Malformed/);
    mismatch.close();
  });
});
