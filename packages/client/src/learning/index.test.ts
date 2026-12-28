import { readFileSync } from 'node:fs';
import { describe, expect, test, vi } from 'vitest';
import type { ProgramDocumentInput } from '@ophinion/program';
import type {
  AttemptInput,
  ConceptInput,
  LearningConceptView,
  LearningPlanDelta,
  LearningPlanItem,
  LearningPlanMeta,
  LearningGraphDelta,
} from '@ophinion/protocol/learning/descriptor';
import type { SyncErrorEnvelope, SyncUpdatePayload } from '@ophinion/protocol/sync/descriptor';
import { SyncedStoreRegistry } from '../sync/index.js';
import {
  FakeHost,
  createManualScheduler,
  requestIdOf,
  transactionAccepted,
  transactionRejected,
} from '../sync/test-utils/fake-host.js';
import { createLearningClient, openLearningStores } from './index.js';
import {
  checkProgramDocument,
  createProgramOperations,
  exportGraphProgram,
} from './program-operations.js';

const flush = async (turns = 8): Promise<void> => {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
};

const conceptA: LearningConceptView = {
  id: 'a',
  title: 'Concept A',
  topic: 'math',
  prerequisites: [],
  mastery: 'unseen',
  masterySource: null,
  stage: 0,
  intervalDays: 0,
  dueAt: null,
  needsReexplanation: false,
  attemptCount: 0,
  lastAttemptAt: null,
  lastOutcome: null,
  unlocked: true,
  unmetPrerequisites: [],
};

const conceptB: LearningConceptView = {
  ...conceptA,
  id: 'b',
  title: 'Concept B',
  prerequisites: ['a'],
  unlocked: false,
  unmetPrerequisites: ['a'],
};

const planMeta: LearningPlanMeta = {
  generatedAt: '2026-12-25T00:00:00.000Z',
  limit: 20,
  totalEligible: 1,
  remaining: 0,
};

const planItemA: LearningPlanItem = {
  position: 1,
  conceptId: 'a',
  title: 'Concept A',
  topic: 'math',
  reason: 'new',
  mastery: 'unseen',
  dueAt: null,
  unmetPrerequisites: [],
};

const planItemB: LearningPlanItem = {
  ...planItemA,
  position: 2,
  conceptId: 'b',
  title: 'Concept B',
  dueAt: null,
};

function snapshotPayload<TItem, TMeta>(
  epoch: string,
  headSyncId: number,
  items: readonly TItem[],
  meta: TMeta,
): Record<string, unknown> {
  return {
    requestId: 'snapshot',
    sync: { mode: 'snapshot', epoch, headSyncId },
    snapshot: {
      items: items.map((value, index) => ({
        syncId: headSyncId - items.length + index + 1,
        value,
      })),
      meta,
    },
    error: null,
  };
}

function updateFrame(
  subscriptionId: string | null,
  epoch: string,
  prevSyncId: number,
  syncId: number,
  event: LearningGraphDelta | LearningPlanDelta,
): SyncUpdatePayload<LearningGraphDelta | LearningPlanDelta> {
  return { subscriptionId: subscriptionId ?? 'sub-1', epoch, prevSyncId, syncId, event };
}

describe('client learning helper', () => {
  test('opens graph and plan stores and applies snapshots plus live frames', async () => {
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host });
    const stores = openLearningStores(registry);
    expect(stores.graph.getSnapshot().status).toBe('loading');
    expect(stores.plan.getSnapshot().status).toBe('loading');

    const unsubGraph = stores.graph.subscribe(() => {});
    const unsubPlan = stores.plan.subscribe(() => {});
    expect(host.subscribeRequests()).toHaveLength(2);
    expect(host.subscribeRequests()[0]?.message).toMatchObject({
      type: 'learning.graph.sync.request',
      args: {},
    });
    expect(host.subscribeRequests()[1]?.message).toMatchObject({
      type: 'learning.plan.sync.request',
      args: {},
    });
    await host.subscriptions[0]?.waitForObserver();
    await host.subscriptions[1]?.waitForObserver();

    host.acceptObserve(0, snapshotPayload('e1', 3, [conceptA], { total: 1 }));
    host.acceptObserve(1, snapshotPayload('e1', 3, [planItemA], planMeta));
    await flush();

    expect(stores.graph.getSnapshot().status).toBe('ready');
    expect(stores.graph.getSnapshot().data?.items).toEqual([conceptA]);
    expect(stores.graph.getSnapshot().data?.byId.get('a')).toEqual(conceptA);
    expect(stores.graph.getSnapshot().data?.meta).toEqual({ total: 1 });
    expect(stores.plan.getSnapshot().status).toBe('ready');
    expect(stores.plan.getSnapshot().data?.items).toEqual([planItemA]);
    expect(stores.plan.getSnapshot().data?.meta).toEqual(planMeta);

    const graphSub = host.subscriptions[0]!;
    graphSub.emit(
      updateFrame(graphSub.subscriptionId, 'e1', 3, 4, {
        upserts: [{ syncId: 4, value: conceptB }],
        removals: [],
        meta: { total: 2 },
      }) as never,
    );
    const planSub = host.subscriptions[1]!;
    planSub.emit(
      updateFrame(planSub.subscriptionId, 'e1', 3, 4, {
        upserts: [{ syncId: 4, value: planItemB }],
        removals: [],
        meta: { ...planMeta, totalEligible: 2 },
      }) as never,
    );
    await flush();

    expect(stores.graph.getSnapshot().data?.items.map((item) => item.id)).toEqual(['a', 'b']);
    expect(stores.graph.getSnapshot().data?.meta).toEqual({ total: 2 });
    expect(stores.plan.getSnapshot().data?.items.map((item) => item.conceptId)).toEqual(['a', 'b']);
    expect(stores.plan.getSnapshot().data?.meta).toEqual({ ...planMeta, totalEligible: 2 });

    unsubGraph();
    unsubPlan();
    expect(graphSub.released).toBe(true);
    expect(planSub.released).toBe(true);
    registry.clear();
  });

  test('sends typed graph and attempt transactions with matching intents and results', async () => {
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host });
    const client = createLearningClient({
      host,
      clientId: 'client-1',
      registry,
      backoff: { scheduler: createManualScheduler() },
    });

    const concept: ConceptInput = { id: 'c1', title: 'Concept', description: 'details' };
    const upsert = client.upsertConcept(concept);
    await flush();
    let request = host.requests.at(-1)!;
    const clientId = request.message.clientId;
    expect(typeof clientId).toBe('string');
    expect(String(clientId)).toMatch(/^client-1-[\w-]+:v2$/);
    expect(String(clientId)).not.toContain('~');
    expect(String(clientId).length).toBeLessThanOrEqual(128);
    expect(request.responseType).toBe('learning.graph.transaction.response');
    expect(request.message).toMatchObject({
      type: 'learning.graph.transaction.request',
      clientId,
      transactionId: 1,
      args: {},
      intent: { kind: 'upsertConcept', concept },
    });
    request.resolve(transactionAccepted(1, 11, requestIdOf(request)));
    await expect(upsert).resolves.toEqual({
      status: 'accepted',
      transactionId: 1,
      syncId: 11,
      error: null,
    });

    const cycle: SyncErrorEnvelope = {
      code: 'conflict',
      message: 'Prerequisite cycle',
      retryable: false,
      domainCode: 'learning.prerequisite_cycle',
    };
    const setPrerequisites = client.setPrerequisites('c1', ['c2']);
    await flush();
    request = host.requests.at(-1)!;
    expect(request.message).toMatchObject({
      type: 'learning.graph.transaction.request',
      clientId,
      transactionId: 2,
      args: {},
      intent: { kind: 'setPrerequisites', conceptId: 'c1', prerequisites: ['c2'] },
    });
    request.resolve(transactionRejected(2, cycle, requestIdOf(request)));
    await expect(setPrerequisites).resolves.toEqual({
      status: 'rejected',
      transactionId: 2,
      syncId: null,
      error: cycle,
    });

    const remove = client.removeConcept('c1');
    await flush();
    request = host.requests.at(-1)!;
    expect(request.message).toMatchObject({
      type: 'learning.graph.transaction.request',
      clientId,
      transactionId: 3,
      args: {},
      intent: { kind: 'removeConcept', conceptId: 'c1' },
    });
    request.resolve(transactionAccepted(3, 12, requestIdOf(request)));
    await expect(remove).resolves.toMatchObject({ status: 'accepted', syncId: 12 });

    const attempt: AttemptInput = {
      conceptId: 'c1',
      mode: 'explain',
      outcome: 'partial',
      sessionId: 'session-1',
      selfExplanation: 'I missed the second step.',
    };
    const record = client.recordAttempt(attempt);
    await flush();
    request = host.requests.at(-1)!;
    expect(request.responseType).toBe('learning.attempts.transaction.response');
    expect(request.message).toMatchObject({
      type: 'learning.attempts.transaction.request',
      clientId,
      transactionId: 4,
      args: {},
      intent: { kind: 'recordAttempt', attempt },
    });
    request.resolve(transactionAccepted(4, 13, requestIdOf(request)));
    await expect(record).resolves.toEqual({
      status: 'accepted',
      transactionId: 4,
      syncId: 13,
      error: null,
    });

    const missing: SyncErrorEnvelope = {
      code: 'not_found',
      message: 'Concept is missing',
      retryable: false,
      domainCode: 'learning.concept_missing',
    };
    const rejectedAttempt = client.recordAttempt({
      conceptId: 'missing',
      mode: 'recall',
      outcome: 'correct',
    });
    await flush();
    request = host.requests.at(-1)!;
    expect(request.message).toMatchObject({
      type: 'learning.attempts.transaction.request',
      transactionId: 5,
      args: {},
      intent: {
        kind: 'recordAttempt',
        attempt: { conceptId: 'missing', mode: 'recall', outcome: 'correct' },
      },
    });
    request.resolve(transactionRejected(5, missing, requestIdOf(request)));
    await expect(rejectedAttempt).resolves.toEqual({
      status: 'rejected',
      transactionId: 5,
      syncId: null,
      error: missing,
    });
    registry.clear();
  });

  test('disconnected rejects commands locally and connected/dispose pass through', async () => {
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host });
    const client = createLearningClient({
      host,
      clientId: 'client-2',
      registry,
      backoff: { scheduler: createManualScheduler() },
    });

    client.disconnected();
    const offline = await client.upsertConcept({ id: 'c1', title: 'Concept' });
    expect(offline.status).toBe('rejected');
    expect(offline.error).toMatchObject({ code: 'unavailable', retryable: true });
    expect(host.requests).toHaveLength(0);

    client.connected();
    const online = client.recordAttempt({
      conceptId: 'c1',
      mode: 'recall',
      outcome: 'correct',
    });
    await flush();
    const request = host.requests.at(-1)!;
    const sessionClientId = request.message.clientId;
    expect(String(sessionClientId)).toMatch(/^client-2-[\w-]+:v2$/);
    expect(request.message).toMatchObject({ clientId: sessionClientId, transactionId: 2 });
    request.resolve(transactionAccepted(2, 21, requestIdOf(request)));
    await expect(online).resolves.toMatchObject({ status: 'accepted', syncId: 21 });

    client.dispose();
    const disposed = await client.removeConcept('c1');
    expect(disposed.status).toBe('rejected');
    expect(disposed.error).toMatchObject({ code: 'unavailable', retryable: true });
    expect(host.requests).toHaveLength(1);
    registry.clear();
  });

  test('retries unknown outcomes with the same transaction id and bounds the graph queue', async () => {
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host });
    const scheduler = createManualScheduler();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const client = createLearningClient({
        host,
        clientId: 'client-3',
        registry,
        maxQueuedPerPartition: 1,
        backoff: { scheduler, initialMs: 50, maxMs: 1000 },
      });
      const first = client.upsertConcept({ id: 'c1', title: 'Concept' });
      const overflow = await client.removeConcept('c1');
      expect(overflow.status).toBe('rejected');
      expect(overflow.error).toMatchObject({ code: 'too_large', retryable: false });

      await flush();
      const initial = host.requests.at(-1)!;
      const sessionClientId = initial.message.clientId;
      expect(String(sessionClientId)).toMatch(/^client-3-[\w-]+:v2$/);
      expect(host.requests).toHaveLength(1);
      expect(initial.message).toMatchObject({ clientId: sessionClientId, transactionId: 1 });
      initial.reject(new Error('socket closed'));
      await flush();
      expect(scheduler.pending).toBe(1);

      scheduler.runNext();
      await flush();
      expect(host.requests).toHaveLength(2);
      const retry = host.requests.at(-1)!;
      expect(retry.message).toMatchObject({
        clientId: sessionClientId,
        transactionId: 1,
        requestId: initial.message.requestId,
        args: {},
        intent: { kind: 'upsertConcept', concept: { id: 'c1', title: 'Concept' } },
      });
      retry.resolve(transactionAccepted(1, 31, requestIdOf(retry)));
      await expect(first).resolves.toEqual({
        status: 'accepted',
        transactionId: 1,
        syncId: 31,
        error: null,
      });
    } finally {
      errorSpy.mockRestore();
    }
    registry.clear();
  });

  test('sends program apply transactions with matching intent and accepted or rejected results', async () => {
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host });
    const client = createLearningClient({
      host,
      clientId: 'client-program',
      registry,
      backoff: { scheduler: createManualScheduler() },
    });
    const document: ProgramDocumentInput = {
      schemaVersion: 1,
      program: 'frontend-interview',
      concepts: [
        { id: 'a', title: 'Concept A' },
        { id: 'b', title: 'Concept B', prerequisites: ['a'] },
      ],
    };

    const accepted = client.applyProgram(document);
    await flush();
    let request = host.requests.at(-1)!;
    const clientId = request.message.clientId;
    expect(typeof clientId).toBe('string');
    expect(String(clientId)).toMatch(/^client-program-[\w-]+:v2$/);
    expect(request.responseType).toBe('learning.program.transaction.response');
    expect(request.message).toMatchObject({
      type: 'learning.program.transaction.request',
      clientId,
      transactionId: 1,
      args: {},
      intent: { kind: 'applyProgram', document },
    });
    request.resolve(transactionAccepted(1, 41, requestIdOf(request)));
    await expect(accepted).resolves.toEqual({
      status: 'accepted',
      transactionId: 1,
      syncId: 41,
      error: null,
    });

    const refusedEnvelope: SyncErrorEnvelope = {
      code: 'rejected',
      message: 'Concept limit reached',
      retryable: false,
      domainCode: 'learning.concepts_limit',
    };
    const secondDocument: ProgramDocumentInput = {
      schemaVersion: 1,
      program: 'other-program',
      concepts: [{ id: 'c', title: 'Concept C', topic: 'general', prerequisites: [] }],
    };
    const refused = client.applyProgram(secondDocument);
    await flush();
    request = host.requests.at(-1)!;
    expect(request.message).toMatchObject({
      type: 'learning.program.transaction.request',
      clientId,
      transactionId: 2,
      args: {},
      intent: { kind: 'applyProgram', document: secondDocument },
    });
    request.resolve(transactionRejected(2, refusedEnvelope, requestIdOf(request)));
    await expect(refused).resolves.toEqual({
      status: 'rejected',
      transactionId: 2,
      syncId: null,
      error: refusedEnvelope,
    });
    registry.clear();
  });

  test('retries unknown program apply outcomes with the same transaction id', async () => {
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host });
    const scheduler = createManualScheduler();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const client = createLearningClient({
        host,
        clientId: 'client-program-retry',
        registry,
        backoff: { scheduler, initialMs: 50, maxMs: 1000 },
      });
      const document: ProgramDocumentInput = {
        schemaVersion: 1,
        program: 'frontend-interview',
        concepts: [{ id: 'a', title: 'Concept A' }],
      };
      const apply = client.applyProgram(document);
      await flush();
      const initial = host.requests.at(-1)!;
      const sessionClientId = initial.message.clientId;
      expect(String(sessionClientId)).toMatch(/^client-program-retry-[\w-]+:v2$/);
      expect(initial.message).toMatchObject({
        type: 'learning.program.transaction.request',
        clientId: sessionClientId,
        transactionId: 1,
        args: {},
        intent: { kind: 'applyProgram', document },
      });
      initial.reject(new Error('socket closed'));
      await flush();
      expect(scheduler.pending).toBe(1);

      scheduler.runNext();
      await flush();
      const retry = host.requests.at(-1)!;
      expect(host.requests).toHaveLength(2);
      expect(retry.message).toMatchObject({
        type: 'learning.program.transaction.request',
        clientId: sessionClientId,
        transactionId: 1,
        requestId: initial.message.requestId,
        args: {},
        intent: { kind: 'applyProgram', document },
      });
      retry.resolve(transactionAccepted(1, 61, requestIdOf(retry)));
      await expect(apply).resolves.toEqual({
        status: 'accepted',
        transactionId: 1,
        syncId: 61,
        error: null,
      });
    } finally {
      errorSpy.mockRestore();
    }
    registry.clear();
  });

  test('checks program documents against graph views without mutating inputs', () => {
    const graph: LearningConceptView[] = [
      { ...conceptA, title: 'Concept A', topic: 'math' },
      { ...conceptB, title: 'Concept B', topic: 'math', prerequisites: ['a'] },
    ];
    const input = {
      schemaVersion: 1,
      program: 'frontend-interview',
      concepts: [
        { id: 'a', title: 'Concept A', topic: 'math' },
        { id: 'c', title: 'Concept C', description: 'New', prerequisites: ['a'] },
      ],
    };
    const graphBefore = structuredClone(graph);
    const inputBefore = structuredClone(input);

    const outcome = checkProgramDocument(input, graph);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error('Expected valid document');
    expect(outcome.document).toEqual({
      schemaVersion: 1,
      program: 'frontend-interview',
      concepts: [
        { id: 'a', title: 'Concept A', topic: 'math', prerequisites: [] },
        {
          id: 'c',
          title: 'Concept C',
          description: 'New',
          topic: 'general',
          prerequisites: ['a'],
        },
      ],
    });
    expect(outcome.diff.summary).toEqual({
      created: 1,
      updated: 0,
      unchanged: 1,
      prerequisitesChanged: 1,
    });
    expect(outcome.diff.created).toEqual(['c']);
    expect(outcome.diff.unchanged).toEqual(['a']);
    expect(graph).toEqual(graphBefore);
    expect(input).toEqual(inputBefore);

    const parsed = checkProgramDocument(JSON.stringify(input), graph);
    expect(parsed.ok && parsed.diff.summary).toEqual(outcome.diff.summary);

    const invalid = checkProgramDocument(
      {
        schemaVersion: 1,
        program: 'frontend-interview',
        concepts: [{ id: 'a', title: '', prerequisites: ['missing'] }],
      },
      graph,
    );
    expect(invalid.ok).toBe(false);
    if (invalid.ok) throw new Error('Expected invalid document');
    expect(invalid.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(
      expect.arrayContaining(['program.blank_field', 'program.unresolved_prerequisite']),
    );
  });

  test('exports deterministic programs from graph views without evidence', () => {
    const graph: LearningConceptView[] = [
      { ...conceptB, title: 'Concept B', topic: 'math', prerequisites: ['a'] },
      { ...conceptA, title: 'Concept A', topic: 'math', mastery: 'mastered' },
    ];
    const document = exportGraphProgram(graph, { program: 'exported' });
    expect(document).toEqual({
      schemaVersion: 1,
      program: 'exported',
      concepts: [
        { id: 'a', title: 'Concept A', topic: 'math', prerequisites: [] },
        { id: 'b', title: 'Concept B', topic: 'math', prerequisites: ['a'] },
      ],
    });
    expect(JSON.stringify(document)).not.toContain('mastered');
    expect(exportGraphProgram([...graph].reverse(), { program: 'exported' })).toEqual(document);
    expect(exportGraphProgram([])).toEqual({
      schemaVersion: 1,
      program: 'exported-graph',
      concepts: [],
    });
    const roundTrip = checkProgramDocument(document, graph);
    expect(roundTrip.ok && roundTrip.diff.summary).toEqual({
      created: 0,
      updated: 0,
      unchanged: 2,
      prerequisitesChanged: 0,
    });
  });

  test('host program operations return summaries with accepted and rejected envelopes', async () => {
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host });
    const learning = createLearningClient({
      host,
      clientId: 'cli',
      registry,
      backoff: { scheduler: createManualScheduler() },
    });
    const operations = createProgramOperations({ host, learning });
    const graph: LearningConceptView[] = [
      { ...conceptA, title: 'Concept A', topic: 'math' },
      { ...conceptB, title: 'Concept B', topic: 'math', prerequisites: ['a'] },
    ];
    const documentInput = {
      schemaVersion: 1,
      program: 'frontend',
      concepts: [
        { id: 'a', title: 'Concept A', topic: 'math' },
        { id: 'b', title: 'Concept B', topic: 'math', prerequisites: ['a'] },
        { id: 'c', title: 'C', prerequisites: ['b'] },
      ],
    };
    const snapshotPayload = (requestId: string) => ({
      requestId,
      sync: { mode: 'snapshot', epoch: 'e1', headSyncId: graph.length },
      snapshot: {
        items: graph.map((value, index) => ({ syncId: index + 1, value })),
        meta: { total: graph.length },
      },
      error: null,
    });

    const checkPromise = operations.check(documentInput);
    await flush();
    let request = host.requests.at(-1)!;
    expect(request.message).toEqual({ type: 'learning.graph.sync.request', args: {} });
    expect(request.responseType).toBe('learning.graph.sync.response');
    request.resolve(snapshotPayload('graph-check'));
    const checked = await checkPromise;
    expect(checked.ok).toBe(true);
    if (!checked.ok) throw new Error('Expected valid document');
    expect(checked.diff.created).toEqual(['c']);
    expect(checked.diff.unchanged).toEqual(['a', 'b']);

    const applyPromise = operations.apply(documentInput);
    await flush();
    request = host.requests.at(-1)!;
    expect(request.message).toEqual({ type: 'learning.graph.sync.request', args: {} });
    request.resolve(snapshotPayload('graph-apply'));
    await flush();
    request = host.requests.at(-1)!;
    expect(request.responseType).toBe('learning.program.transaction.response');
    expect(request.message).toMatchObject({
      type: 'learning.program.transaction.request',
      args: {},
      intent: { kind: 'applyProgram', document: checked.document },
    });
    request.resolve(transactionAccepted(1, 51, requestIdOf(request)));
    const applied = await applyPromise;
    expect(applied.ok).toBe(true);
    if (!applied.ok) throw new Error('Expected apply result');
    expect(applied.summary).toEqual({
      created: 1,
      updated: 0,
      unchanged: 2,
      prerequisitesChanged: 1,
    });
    expect(applied.transaction).toEqual({
      status: 'accepted',
      transactionId: 1,
      syncId: 51,
      error: null,
    });

    const refusal: SyncErrorEnvelope = {
      code: 'rejected',
      message: 'Concept limit reached',
      retryable: false,
      domainCode: 'learning.concepts_limit',
    };
    const refusedPromise = operations.apply(documentInput);
    await flush();
    request = host.requests.at(-1)!;
    request.resolve(snapshotPayload('graph-refused'));
    await flush();
    request = host.requests.at(-1)!;
    expect(request.responseType).toBe('learning.program.transaction.response');
    request.resolve(transactionRejected(2, refusal, requestIdOf(request)));
    const refusedResult = await refusedPromise;
    expect(refusedResult.ok).toBe(true);
    if (!refusedResult.ok) throw new Error('Expected apply result');
    expect(refusedResult.summary).toEqual(applied.summary);
    expect(refusedResult.transaction).toEqual({
      status: 'rejected',
      transactionId: 2,
      syncId: null,
      error: refusal,
    });

    const exportPromise = operations.exportGraph({ program: 'exported' });
    await flush();
    request = host.requests.at(-1)!;
    expect(request.message).toEqual({ type: 'learning.graph.sync.request', args: {} });
    request.resolve(snapshotPayload('graph-export'));
    await expect(exportPromise).resolves.toEqual({
      schemaVersion: 1,
      program: 'exported',
      concepts: [
        { id: 'a', title: 'Concept A', topic: 'math', prerequisites: [] },
        { id: 'b', title: 'Concept B', topic: 'math', prerequisites: ['a'] },
      ],
    });

    const invalidPromise = operations.apply({
      schemaVersion: 1,
      program: 'frontend',
      concepts: [{ id: 'a', title: '' }],
    });
    await flush();
    request = host.requests.at(-1)!;
    expect(request.message).toEqual({ type: 'learning.graph.sync.request', args: {} });
    request.resolve(snapshotPayload('graph-invalid'));
    const invalid = await invalidPromise;
    expect(invalid.ok).toBe(false);
    expect(host.requests).toHaveLength(7);
    expect(host.requests.at(-1)?.responseType).toBe('learning.graph.sync.response');
    registry.clear();
  });

  test('learning helper source does not import MobX or React', () => {
    const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
    const forbidden = ['mobx', 'react', 'react-native', '@ophinion/client/mobx'];
    for (const specifier of forbidden) {
      const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      expect(source).not.toMatch(new RegExp(`from\\s+['"]${escaped}['"]`));
      expect(source).not.toMatch(new RegExp(`import\\s*\\(\\s*['"]${escaped}['"]`));
      expect(source).not.toMatch(new RegExp(`require\\s*\\(\\s*['"]${escaped}['"]`));
    }
  });
});
