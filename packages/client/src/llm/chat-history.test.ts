import { describe, expect, test } from 'vitest';
import type {
  ChatAssistantMessage,
  ChatMessage,
  ChatSessionSummary,
  ChatSessionsSnapshot,
  ChatStudyMessage,
  ChatTranscriptSnapshot,
  ExerciseActivity,
  ExerciseItem,
  StudyStep,
  TutorProgram,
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
  role: 'learner' | 'assistant',
  overrides: Partial<ChatAssistantMessage> = {},
): ChatMessage {
  const { status, ...rest } = overrides;
  const base = {
    ...rest,
    id,
    turnId: `turn-${id}`,
    seq,
    text: `text ${id}`,
    createdAt: BASE_TIME,
  };
  if (role === 'assistant') {
    return { ...base, role, ...(status !== undefined ? { status } : {}) };
  }
  return { ...base, role };
}

function tutorProgram(overrides: Partial<TutorProgram> = {}): TutorProgram {
  return {
    sessionId: 's1',
    messageId: 'offer-1',
    generationId: 'generation-1',
    status: 'queued',
    updatedAt: BASE_TIME,
    ...overrides,
  };
}

function studyStep(overrides: Partial<StudyStep> = {}): StudyStep {
  return {
    id: 'step-1',
    sessionId: 's1',
    conceptId: 'concept-1',
    conceptVersion: 'v1',
    title: 'Event loop phases',
    topic: 'javascript',
    prompt: 'Explain the event loop phases.',
    mode: 'recall',
    reason: 'new',
    phase: 'awaiting_answer',
    revision: 1,
    revealed: false,
    ...overrides,
  };
}

function exerciseItem(overrides: Partial<ExerciseItem> = {}): ExerciseItem {
  return {
    questionId: 'question-1',
    questionRevision: 1,
    conceptId: 'concept-1',
    conceptVersion: 'v1',
    title: 'Event loop phases',
    mode: 'recall',
    format: 'answer',
    origin: 'manual',
    repeat: false,
    document: {
      version: 1,
      occurrenceId: 'occ-exercise-1',
      blocks: [
        { id: 'block-1', kind: 'markdown', text: 'Explain the event loop.' },
        { id: 'block-2', kind: 'answer', label: 'Your explanation' },
        { id: 'block-3', kind: 'submit' },
      ],
    },
    reasoning: [],
    reasons: [],
    assistance: 'none',
    ...overrides,
  };
}

function exerciseActivity(overrides: Partial<ExerciseActivity> = {}): ExerciseActivity {
  return {
    kind: 'practice',
    stage: 'answer',
    items: [exerciseItem()],
    index: 0,
    part: 0,
    ...overrides,
  };
}

function studyCard(
  step: StudyStep,
  seq: number,
  overrides: Partial<ChatStudyMessage> = {},
): ChatStudyMessage {
  return {
    id: step.id,
    turnId: `turn-${step.id}`,
    seq,
    role: 'study',
    text: step.title,
    step,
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

  test('upserts study events in place, tracks activeStep and ignores malformed frames', async () => {
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host, scheduler: createManualScheduler() });
    const stream = openChatTranscriptStream(registry, 's1');
    const seen: Array<{ state: ChatTranscriptSnapshot | null; error: unknown }> = [];
    stream.subscribe((state, error) => {
      seen.push({ state, error });
    });

    const step = studyStep();
    const loadPromise = stream.load();
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(
      0,
      snapshotResponse(
        'e1',
        2,
        {
          session: session('s1', BASE_TIME, { activeStepId: step.id }),
          messages: [message('m1', 1, 'learner'), studyCard(step, 2)],
          activeStep: step,
          hasOlder: true,
        },
        { hasOlder: true, startSyncId: 1 },
      ),
    );
    const loaded = await loadPromise;
    expect(loaded.activeStep).toEqual(step);
    expect(loaded.messages.map((entry) => entry.id)).toEqual(['m1', step.id]);

    const sub = host.subscriptions[0]!;
    const sid = sub.subscriptionId ?? 'sub-1';
    const discussing = studyStep({
      phase: 'discussing',
      answer: 'Microtasks drain after each task.',
      revealed: true,
      reference: 'Reference explanation',
      revision: 2,
    });
    sub.emit(
      updateFrame(sid, 'e1', 2, 3, {
        kind: 'study',
        session: session('s1', '2026-01-01T00:00:05.000Z', {
          activeStepId: step.id,
          title: 'Updated study card',
        }),
        message: studyCard(discussing, 2),
      }) as never,
    );
    await flush();
    const updated = seen.at(-1)?.state;
    expect(updated?.messages.map((entry) => entry.id)).toEqual(['m1', step.id]);
    expect(updated?.messages[1]).toMatchObject({ role: 'study', step: discussing });
    expect(updated?.activeStep).toEqual(discussing);
    expect(updated?.session.title).toBe('Updated study card');

    sub.emit(
      updateFrame(sid, 'e1', 3, 4, {
        kind: 'append',
        session: session('s1', '2026-01-01T00:00:06.000Z', { activeStepId: step.id }),
        messages: [message('m3', 3, 'learner'), message('m4', 4, 'assistant')],
      }) as never,
    );
    await flush();
    expect(seen.at(-1)?.state?.messages.map((entry) => entry.id)).toEqual([
      'm1',
      step.id,
      'm3',
      'm4',
    ]);
    expect(seen.at(-1)?.state?.activeStep).toEqual(discussing);

    sub.emit(
      updateFrame(sid, 'e1', 4, 5, {
        kind: 'study',
        session: session('s1', '2026-01-01T00:00:07.000Z', { activeStepId: step.id }),
        message: { ...studyCard(discussing, 2), text: 'Wrong title' },
      }) as never,
    );
    await flush();
    expect(seen.at(-1)?.state?.activeStep).toEqual(discussing);
    expect(seen.at(-1)?.state?.messages[1]).toMatchObject({ step: discussing });

    const completed = studyStep({
      phase: 'completed',
      answer: 'Microtasks drain after each task.',
      outcome: 'correct',
      syncId: 9,
      revealed: true,
      reference: 'Reference explanation',
      revision: 3,
    });
    sub.emit(
      updateFrame(sid, 'e1', 5, 6, {
        kind: 'study',
        session: session('s1', '2026-01-01T00:00:08.000Z'),
        message: studyCard(completed, 2),
      }) as never,
    );
    await flush();
    const finished = seen.at(-1)?.state;
    expect(finished?.activeStep).toBeUndefined();
    expect(finished !== null && finished !== undefined && 'activeStep' in finished).toBe(false);
    expect(finished?.messages.map((entry) => entry.id)).toEqual(['m1', step.id, 'm3', 'm4']);
    expect(finished?.messages[1]).toMatchObject({ role: 'study', step: completed });

    const olderPromise = stream.loadOlder();
    await flush();
    host.requests.at(-1)?.resolve(
      snapshotResponse(
        'e1',
        3,
        {
          session: session('s1', BASE_TIME, { activeStepId: step.id }),
          messages: [message('m0', 0, 'learner'), studyCard(step, 2), message('m1', 1, 'learner')],
          activeStep: step,
          hasOlder: false,
        },
        { hasOlder: false, startSyncId: 0 },
      ),
    );
    const merged = await olderPromise;
    expect(merged.messages.map((entry) => entry.id)).toEqual(['m0', 'm1', step.id, 'm3', 'm4']);
    expect(merged.messages.find((entry) => entry.id === step.id)).toMatchObject({
      step: completed,
    });
    expect(merged.activeStep).toBeUndefined();
    stream.close();
  });

  test('keeps an out-of-page active step separate until its sequence is paged in', async () => {
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host, scheduler: createManualScheduler() });
    const stream = openChatTranscriptStream(registry, 's1');
    const seen: Array<ChatTranscriptSnapshot | null> = [];
    stream.subscribe((state) => {
      seen.push(state);
    });

    const initial = studyStep({ phase: 'explaining', revision: 1 });
    const loadPromise = stream.load();
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(
      0,
      snapshotResponse(
        'e1',
        200,
        {
          session: session('s1', BASE_TIME, { activeStepId: initial.id }),
          messages: [message('m101', 101, 'learner'), message('m200', 200, 'assistant')],
          activeStep: initial,
          hasOlder: true,
        },
        { hasOlder: true, startSyncId: 101 },
      ),
    );
    const loaded = await loadPromise;
    expect(loaded.messages.map((entry) => entry.id)).toEqual(['m101', 'm200']);
    expect(loaded.activeStep).toEqual(initial);

    const sub = host.subscriptions[0]!;
    const sid = sub.subscriptionId ?? 'sub-1';
    const began = studyStep({ phase: 'awaiting_answer', revision: 2 });
    sub.emit(
      updateFrame(sid, 'e1', 200, 201, {
        kind: 'study',
        session: session('s1', '2026-01-01T00:00:05.000Z', { activeStepId: initial.id }),
        message: studyCard(began, 2),
      }) as never,
    );
    await flush();
    const outOfPage = seen.at(-1);
    expect(outOfPage?.messages.map((entry) => entry.id)).toEqual(['m101', 'm200']);
    expect(outOfPage?.activeStep).toEqual(began);
    expect(outOfPage?.messages.map((entry) => entry.seq)).toEqual([101, 200]);

    const olderPromise = stream.loadOlder();
    await flush();
    const olderRequest = host.requests.at(-1)!;
    expect(olderRequest.message.page).toEqual({ direction: 'before', cursor: 101 });
    olderRequest.resolve(
      snapshotResponse(
        'e1',
        200,
        {
          session: session('s1', BASE_TIME, { activeStepId: initial.id }),
          messages: [
            message('m1', 1, 'learner'),
            studyCard(initial, 2),
            message('m100', 100, 'assistant'),
          ],
          activeStep: initial,
          hasOlder: false,
        },
        { hasOlder: false, startSyncId: 1 },
      ),
    );
    const merged = await olderPromise;
    expect(merged.messages.map((entry) => entry.id)).toEqual([
      'm1',
      initial.id,
      'm100',
      'm101',
      'm200',
    ]);
    expect(merged.messages.map((entry) => entry.seq)).toEqual([1, 2, 100, 101, 200]);
    expect(merged.messages[1]).toMatchObject({ role: 'study', step: began });
    expect(merged.activeStep).toEqual(began);

    const completed = studyStep({
      phase: 'completed',
      answer: 'Microtasks drain after each task.',
      outcome: 'correct',
      syncId: 7,
      revision: 3,
    });
    sub.emit(
      updateFrame(sid, 'e1', 201, 202, {
        kind: 'study',
        session: session('s1', '2026-01-01T00:00:09.000Z'),
        message: studyCard(completed, 2),
      }) as never,
    );
    await flush();
    const finished = seen.at(-1);
    expect(finished?.messages.map((entry) => entry.id)).toEqual([
      'm1',
      initial.id,
      'm100',
      'm101',
      'm200',
    ]);
    expect(finished?.messages.map((entry) => entry.seq)).toEqual([1, 2, 100, 101, 200]);
    expect(finished?.messages[1]).toMatchObject({ role: 'study', step: completed });
    expect(finished?.activeStep).toBeUndefined();
    stream.close();
  });

  test('tracks tutor program snapshots and events without altering message pages', async () => {
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host, scheduler: createManualScheduler() });
    const stream = openChatTranscriptStream(registry, 's1');
    const seen: Array<ChatTranscriptSnapshot | null> = [];
    stream.subscribe((state) => {
      seen.push(state);
    });

    const program = tutorProgram();
    const loadPromise = stream.load();
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(
      0,
      snapshotResponse(
        'e1',
        2,
        {
          session: session('s1'),
          messages: [message('m1', 1, 'learner'), message('m2', 2, 'assistant')],
          program,
          hasOlder: true,
        },
        { hasOlder: true, startSyncId: 1 },
      ),
    );
    const loaded = await loadPromise;
    expect(loaded.program).toEqual(program);
    expect(loaded.messages.map((entry) => entry.id)).toEqual(['m1', 'm2']);

    const sub = host.subscriptions[0]!;
    const sid = sub.subscriptionId ?? 'sub-1';
    const readyProgram = tutorProgram({ status: 'ready', updatedAt: '2026-01-01T00:00:05.000Z' });
    sub.emit(
      updateFrame(sid, 'e1', 2, 3, {
        kind: 'program',
        session: session('s1', '2026-01-01T00:00:05.000Z', { activeStepId: undefined }),
        program: readyProgram,
      }) as never,
    );
    await flush();
    expect(seen.at(-1)?.program).toEqual(readyProgram);
    expect(seen.at(-1)?.messages.map((entry) => entry.id)).toEqual(['m1', 'm2']);

    sub.emit(
      updateFrame(sid, 'e1', 3, 4, {
        kind: 'append',
        session: session('s1', '2026-01-01T00:00:06.000Z'),
        messages: [message('m3', 3, 'learner')],
      }) as never,
    );
    await flush();
    expect(seen.at(-1)?.program).toEqual(readyProgram);
    expect(seen.at(-1)?.messages.map((entry) => entry.id)).toEqual(['m1', 'm2', 'm3']);

    sub.emit(
      updateFrame(sid, 'e1', 4, 5, {
        kind: 'program',
        session: session('s1', '2026-01-01T00:00:07.000Z'),
        program: { ...readyProgram, generationId: 'other-generation' },
      }) as never,
    );
    await flush();
    expect(seen.at(-1)?.program?.generationId).toBe('other-generation');

    const olderPromise = stream.loadOlder();
    await flush();
    host.requests.at(-1)?.resolve(
      snapshotResponse(
        'e1',
        2,
        {
          session: session('s1', BASE_TIME),
          messages: [message('m0', 0, 'learner'), message('m1', 1, 'learner')],
          program: tutorProgram({ status: 'failed', generationId: 'stale-generation' }),
          hasOlder: false,
        },
        { hasOlder: false, startSyncId: 0 },
      ),
    );
    const merged = await olderPromise;
    expect(merged.program?.generationId).toBe('other-generation');
    expect(merged.messages.map((entry) => entry.id)).toEqual(['m0', 'm1', 'm2', 'm3']);
    stream.close();
  });

  test('rejects an incompatible transcript snapshot instead of dropping cards', async () => {
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host, scheduler: createManualScheduler() });
    const stream = openChatTranscriptStream(registry, 's1');
    const loadPromise = stream.load();
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(
      0,
      snapshotResponse(
        'e1',
        1,
        {
          session: session('s1'),
          messages: [{ ...message('m1', 1, 'learner'), role: 'future-role' }],
          hasOlder: false,
        },
        { hasOlder: false, startSyncId: 1 },
      ),
    );
    await expect(loadPromise).rejects.toThrow();
    stream.close();
  });

  test('preserves exercise activity on active steps and transcript study cards', async () => {
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host, scheduler: createManualScheduler() });
    const stream = openChatTranscriptStream(registry, 's1');
    const seen: Array<ChatTranscriptSnapshot | null> = [];
    stream.subscribe((state) => {
      seen.push(state);
    });

    const activity = exerciseActivity();
    const step = studyStep({
      title: 'Practice',
      prompt: 'Practice',
      exercise: activity,
    });
    const loadPromise = stream.load();
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(
      0,
      snapshotResponse(
        'e1',
        2,
        {
          session: session('s1', BASE_TIME, { activeStepId: step.id }),
          messages: [message('m1', 1, 'learner'), studyCard(step, 2)],
          activeStep: step,
          hasOlder: false,
        },
        { hasOlder: false, startSyncId: 1 },
      ),
    );
    const loaded = await loadPromise;
    expect(loaded.activeStep?.exercise).toEqual(activity);
    expect(loaded.messages[1]).toMatchObject({ role: 'study', step });

    const sub = host.subscriptions[0]!;
    const sid = sub.subscriptionId ?? 'sub-1';
    const nextActivity = exerciseActivity({
      stage: 'feedback',
      items: [
        exerciseItem({
          answer: 'Microtasks drain after each task.',
          assistance: 'hint',
          feedback: {
            verdict: 'correct',
            reference: 'Microtasks drain after each task.',
          },
        }),
      ],
    });
    const nextStep = studyStep({
      title: 'Practice',
      prompt: 'Practice',
      revision: 2,
      exercise: nextActivity,
    });
    sub.emit(
      updateFrame(sid, 'e1', 2, 3, {
        kind: 'study',
        session: session('s1', '2026-01-01T00:00:05.000Z', { activeStepId: step.id }),
        message: studyCard(nextStep, 2),
      }) as never,
    );
    await flush();
    expect(seen.at(-1)?.activeStep?.exercise).toEqual(nextActivity);
    expect(seen.at(-1)?.messages[1]).toMatchObject({
      role: 'study',
      step: { exercise: nextActivity },
    });
    stream.close();
  });
});
