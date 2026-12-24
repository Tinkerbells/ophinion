import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  LEARNING_DAY_MS,
  LEARNING_PLAN_DEFAULT_LIMIT,
  learningAttemptsTransaction,
  learningGraph,
  learningGraphTransaction,
  learningPlan,
  type AttemptInput,
  type LearningConceptView,
  type LearningGraphIntent,
  type LearningGraphMeta,
  type LearningJournalEvent,
  type LearningPlanItem,
  type LearningPlanMeta,
} from '@ophinion/protocol/learning/descriptor';
import { LearningJournalRecordSchema } from '@ophinion/protocol/learning/schemas';
import type {
  SyncCollectionDelta,
  SyncPageRequest,
  SyncTransactionRequest,
} from '@ophinion/protocol/sync/descriptor';
import type { RegisterResourceOptions, RegisterTransactionOptions } from '../runtime/routes.js';
import {
  createSyncTransactionHandler,
  SyncDomainError,
  SyncSequencer,
  type SyncLiveFrame,
  type SyncTransactionCommitResult,
} from '../sync/index.js';
import { LearningCore, type LearningCoreOptions } from './core.js';
import { LearningJournal, LearningSchemaError } from './journal.js';
import type { LearningRegistrar } from './projections.js';

const t0 = Date.parse('2026-01-01T00:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

const dirs: string[] = [];
async function tempDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-learning-core-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

class FakeRegistrar implements LearningRegistrar {
  readonly resources: Array<{ resource: unknown; backend: unknown }> = [];
  readonly transactions: Array<RegisterTransactionOptions<unknown, unknown>> = [];

  registerResource<TArgs, TSnapshot, TDelta, TLive, TPage extends SyncPageRequest>(
    options: RegisterResourceOptions<TArgs, TSnapshot, TDelta, TLive, TPage>,
  ): void {
    this.resources.push({ resource: options.resource, backend: options.backend });
  }

  registerTransaction<TArgs, TIntent>(options: RegisterTransactionOptions<TArgs, TIntent>): void {
    this.transactions.push(options as unknown as RegisterTransactionOptions<unknown, unknown>);
  }
}

function acceptedSyncId(result: SyncTransactionCommitResult): number {
  expect(result.status).toBe('accepted');
  if (result.status !== 'accepted') throw new Error('Expected accepted transaction');
  return result.syncId;
}

function rejectedError(result: SyncTransactionCommitResult): SyncDomainError {
  expect(result.status).toBe('rejected');
  if (result.status !== 'rejected') throw new Error('Expected rejected transaction');
  if (!(result.error instanceof SyncDomainError)) {
    throw new Error('Expected a SyncDomainError rejection');
  }
  return result.error;
}

async function journalRecords(path: string): Promise<unknown[]> {
  const raw = await readFile(path, 'utf8');
  return raw
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => LearningJournalRecordSchema.parse(JSON.parse(line) as unknown));
}

function graphRequest(
  transactionId: number,
  intent: LearningGraphIntent,
): SyncTransactionRequest<Record<never, never>, LearningGraphIntent> {
  return { requestId: `req-${transactionId}`, clientId: 'client', transactionId, args: {}, intent };
}

function attemptRequest(
  transactionId: number,
  attempt: AttemptInput,
): SyncTransactionRequest<Record<never, never>, { kind: 'recordAttempt'; attempt: AttemptInput }> {
  return {
    requestId: `req-${transactionId}`,
    clientId: 'client',
    transactionId,
    args: {},
    intent: { kind: 'recordAttempt', attempt },
  };
}

interface CoreHarness {
  core: LearningCore;
  registrar: FakeRegistrar;
  graphTx: RegisterTransactionOptions<unknown, unknown>;
  attemptsTx: RegisterTransactionOptions<unknown, unknown>;
}

async function createCoreHarness(
  dataDir: string,
  options: {
    now?: () => number;
    snapshotEvery?: number;
    planLimit?: number;
    idFactory?: () => string;
    onError?: (error: unknown, context: string) => void;
    sequencer?: SyncSequencer;
  } = {},
): Promise<CoreHarness> {
  let attemptCounter = 0;
  const coreOptions: LearningCoreOptions = {
    dataDir,
    sequencer: options.sequencer ?? new SyncSequencer(),
    now: options.now ?? (() => t0),
    snapshotEvery: options.snapshotEvery ?? 0,
    idFactory: options.idFactory ?? (() => `attempt-${++attemptCounter}`),
    ...(options.planLimit !== undefined ? { planLimit: options.planLimit } : {}),
    ...(options.onError !== undefined ? { onError: options.onError } : { onError: () => {} }),
  };
  const core = new LearningCore(coreOptions);
  await core.init();
  const registrar = new FakeRegistrar();
  core.register(registrar);
  const graphTx = registrar.transactions.find(
    (entry) => entry.transaction === learningGraphTransaction,
  );
  const attemptsTx = registrar.transactions.find(
    (entry) => entry.transaction === learningAttemptsTransaction,
  );
  if (!graphTx || !attemptsTx) throw new Error('Learning transactions were not registered');
  return { core, registrar, graphTx, attemptsTx };
}

describe('learning core initialization and registration', () => {
  test('initializes empty projections and registers resources plus transactions', async () => {
    const dataDir = await tempDataDir();
    const { core, registrar, graphTx, attemptsTx } = await createCoreHarness(dataDir, {
      now: () => t0,
    });
    expect(core.initialized).toBe(true);
    expect(core.journalSeq).toBe(0);
    expect(registrar.resources).toHaveLength(2);
    expect(registrar.resources[0]).toEqual({ resource: learningGraph, backend: core.graphBackend });
    expect(registrar.resources[1]).toEqual({ resource: learningPlan, backend: core.planBackend });
    expect(registrar.transactions.map((entry) => entry.transaction)).toEqual([
      learningGraphTransaction,
      learningAttemptsTransaction,
    ]);
    expect(graphTx.transaction).toBe(learningGraphTransaction);
    expect(attemptsTx.transaction).toBe(learningAttemptsTransaction);

    const graphRead = await core.graphBackend.read({});
    expect(graphRead.mode).toBe('snapshot');
    if (graphRead.mode === 'snapshot') {
      expect(graphRead.snapshot.items).toEqual([]);
      expect(graphRead.snapshot.meta).toEqual({ total: 0 });
    }
    const planRead = await core.planBackend.read({});
    expect(planRead.mode).toBe('snapshot');
    if (planRead.mode === 'snapshot') {
      expect(planRead.snapshot.items).toEqual([]);
      expect(planRead.snapshot.meta).toEqual({
        generatedAt: iso(t0),
        limit: LEARNING_PLAN_DEFAULT_LIMIT,
        totalEligible: 0,
        remaining: 0,
      });
    }
    expect(core.conceptViews()).toEqual([]);
    expect(core.plan().items).toEqual([]);
    await core.close();
  });

  test('rejects transactions before initialization and after close', async () => {
    const dataDir = await tempDataDir();
    const core = new LearningCore({ dataDir, sequencer: new SyncSequencer(), snapshotEvery: 0 });
    const beforeInit = await core.commitGraphIntent({
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'A' },
    });
    expect(rejectedError(beforeInit).code).toBe('unavailable');
    await core.init();
    await core.close();
    const afterClose = await core.commitGraphIntent({
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'A' },
    });
    expect(rejectedError(afterClose).code).toBe('unavailable');
  });
});

describe('learning core mutations and projections', () => {
  test('commits graph and attempt transactions, publishes deltas and rejects invalid edits', async () => {
    const dataDir = await tempDataDir();
    let nowMs = t0;
    const { core, graphTx, attemptsTx } = await createCoreHarness(dataDir, {
      now: () => nowMs,
    });

    const graphFrames: Array<
      SyncLiveFrame<SyncCollectionDelta<LearningConceptView, LearningGraphMeta>>
    > = [];
    const planFrames: Array<
      SyncLiveFrame<SyncCollectionDelta<LearningPlanItem, LearningPlanMeta>>
    > = [];
    const unsubscribeGraph = core.graphBackend.subscribe({}, (frame) => graphFrames.push(frame));
    const unsubscribePlan = core.planBackend.subscribe({}, (frame) => planFrames.push(frame));
    await Promise.all([core.graphBackend.read({}), core.planBackend.read({})]);
    graphFrames.length = 0;
    planFrames.length = 0;

    const upsertA = await graphTx.commit({
      requestId: 'req-1',
      clientId: 'client',
      transactionId: 1,
      args: {},
      intent: { kind: 'upsertConcept', concept: { id: 'a', title: 'Alpha' } },
    });
    const syncIdA = acceptedSyncId(upsertA);
    expect(graphFrames).toHaveLength(1);
    expect(planFrames).toHaveLength(1);
    const graphFrameA = graphFrames[0];
    const planFrameA = planFrames[0];
    if (!graphFrameA || !planFrameA) throw new Error('Expected live projection frames');
    expect(graphFrameA.event.upserts[0]?.value).toMatchObject({
      id: 'a',
      title: 'Alpha',
      topic: 'general',
      mastery: 'unseen',
      stage: 0,
      intervalDays: 0,
      dueAt: null,
      needsReexplanation: false,
      attemptCount: 0,
      unlocked: true,
      unmetPrerequisites: [],
    });
    expect(graphFrameA.event.meta).toEqual({ total: 1 });
    expect(planFrameA.event.upserts[0]?.value).toMatchObject({
      position: 1,
      conceptId: 'a',
      title: 'Alpha',
      topic: 'general',
      reason: 'new',
      mastery: 'unseen',
      dueAt: null,
      unmetPrerequisites: [],
    });
    expect(planFrameA.event.meta).toMatchObject({
      limit: LEARNING_PLAN_DEFAULT_LIMIT,
      totalEligible: 1,
      remaining: 0,
    });
    expect(syncIdA).toBe(Math.max(graphFrameA.syncId, planFrameA.syncId));

    let records = await journalRecords(core.journalPath);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      schemaVersion: 1,
      seq: 1,
      type: 'concept.upserted',
      recordedAt: iso(t0),
      payload: { concept: { id: 'a', title: 'Alpha', topic: 'general' } },
    });

    acceptedSyncId(
      await graphTx.commit(
        graphRequest(2, {
          kind: 'upsertConcept',
          concept: { id: 'b', title: 'Beta', topic: 'math' },
        }),
      ),
    );
    acceptedSyncId(
      await graphTx.commit(
        graphRequest(3, { kind: 'setPrerequisites', conceptId: 'b', prerequisites: ['a'] }),
      ),
    );
    expect(core.conceptView('b')).toMatchObject({
      unlocked: false,
      unmetPrerequisites: ['a'],
    });
    const planAfterLock = await core.planBackend.read({});
    if (planAfterLock.mode !== 'snapshot') throw new Error('Expected plan snapshot');
    expect(planAfterLock.snapshot.items.map((entry) => entry.value.conceptId)).toEqual(['a']);

    records = await journalRecords(core.journalPath);
    expect(records).toHaveLength(3);
    const framesBeforeRejections = graphFrames.length;

    const cycle = await graphTx.commit(
      graphRequest(4, { kind: 'setPrerequisites', conceptId: 'a', prerequisites: ['b'] }),
    );
    expect(rejectedError(cycle)).toMatchObject({
      code: 'conflict',
      domainCode: 'learning.prerequisite_cycle',
    });
    const hasDependents = await graphTx.commit(
      graphRequest(5, { kind: 'removeConcept', conceptId: 'a' }),
    );
    expect(rejectedError(hasDependents)).toMatchObject({
      code: 'conflict',
      domainCode: 'learning.has_dependents',
    });
    const missingConcept = await attemptsTx.commit(
      attemptRequest(6, { conceptId: 'missing', mode: 'recall', outcome: 'correct' }),
    );
    expect(rejectedError(missingConcept)).toMatchObject({
      code: 'not_found',
      domainCode: 'learning.concept_missing',
    });
    expect(await journalRecords(core.journalPath)).toHaveLength(3);
    expect(graphFrames).toHaveLength(framesBeforeRejections);

    const attemptTime = t0;
    const attemptResult = await attemptsTx.commit(
      attemptRequest(7, {
        conceptId: 'a',
        mode: 'diagnostic',
        outcome: 'correct',
        sessionId: 'session-1',
        selfExplanation: 'Because retrieval confirms it',
        answeredAt: iso(attemptTime - 1000),
      }),
    );
    acceptedSyncId(attemptResult);
    records = await journalRecords(core.journalPath);
    expect(records).toHaveLength(4);
    expect(records[3]).toMatchObject({
      schemaVersion: 1,
      seq: 4,
      type: 'attempt.recorded',
      recordedAt: iso(t0),
      payload: {
        attemptId: 'attempt-1',
        conceptId: 'a',
        mode: 'diagnostic',
        outcome: 'correct',
        sessionId: 'session-1',
        selfExplanation: 'Because retrieval confirms it',
        answeredAt: iso(attemptTime - 1000),
      },
    });
    expect(core.conceptView('a')).toMatchObject({
      mastery: 'mastered',
      masterySource: 'diagnostic',
      stage: 4,
      intervalDays: 21,
      dueAt: iso(t0 + 21 * LEARNING_DAY_MS),
      unlocked: true,
    });
    expect(core.conceptView('b')).toMatchObject({
      unlocked: true,
      unmetPrerequisites: [],
    });
    const planAfterDiagnostic = await core.planBackend.read({});
    if (planAfterDiagnostic.mode !== 'snapshot') throw new Error('Expected plan snapshot');
    expect(planAfterDiagnostic.snapshot.items.map((entry) => entry.value.conceptId)).toEqual(['b']);
    expect(planAfterDiagnostic.snapshot.items[0]?.value).toMatchObject({
      conceptId: 'b',
      reason: 'new',
      topic: 'math',
    });

    nowMs = t0 + 22 * LEARNING_DAY_MS;
    const laterPlan = core.plan();
    expect(laterPlan.items.map((item) => [item.conceptId, item.reason])).toEqual([
      ['a', 'review'],
      ['b', 'new'],
    ]);
    expect(laterPlan.meta.generatedAt).toBe(iso(nowMs));

    unsubscribeGraph();
    unsubscribePlan();
    await core.close();
  });

  test('recomputes relearn, review and demotion behavior from attempts', async () => {
    const dataDir = await tempDataDir();
    let nowMs = t0;
    const { core } = await createCoreHarness(dataDir, { now: () => nowMs });
    await core.commitGraphIntent({
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Alpha' },
    });
    await core.commitGraphIntent({
      kind: 'upsertConcept',
      concept: { id: 'b', title: 'Beta' },
    });
    await core.commitGraphIntent({
      kind: 'setPrerequisites',
      conceptId: 'b',
      prerequisites: ['a'],
    });

    acceptedSyncId(
      await core.commitAttemptsIntent({
        kind: 'recordAttempt',
        attempt: { conceptId: 'b', mode: 'recall', outcome: 'partial' },
      }),
    );
    expect(core.conceptView('b')).toMatchObject({
      mastery: 'learning',
      stage: 0,
      needsReexplanation: true,
      dueAt: iso(t0),
      unlocked: false,
      unmetPrerequisites: ['a'],
    });
    const relearnPlan = core.plan();
    expect(relearnPlan.items.map((item) => [item.conceptId, item.reason])).toEqual([
      ['b', 'relearn'],
      ['a', 'new'],
    ]);
    expect(relearnPlan.items[0]?.unmetPrerequisites).toEqual(['a']);

    nowMs = t0 + 1000;
    acceptedSyncId(
      await core.commitAttemptsIntent({
        kind: 'recordAttempt',
        attempt: { conceptId: 'b', mode: 'recall', outcome: 'correct' },
      }),
    );
    expect(core.conceptView('b')).toMatchObject({
      mastery: 'reviewing',
      stage: 1,
      needsReexplanation: false,
      dueAt: iso(nowMs + LEARNING_DAY_MS),
      unlocked: false,
      unmetPrerequisites: ['a'],
    });
    expect(core.plan().items.map((item) => item.conceptId)).toEqual(['a']);

    nowMs = t0 + 2 * LEARNING_DAY_MS;
    const reviewPlan = core.plan();
    expect(reviewPlan.items.map((item) => [item.conceptId, item.reason])).toEqual([
      ['b', 'review'],
      ['a', 'new'],
    ]);
    expect(reviewPlan.items[0]?.unmetPrerequisites).toEqual([]);

    acceptedSyncId(
      await core.commitAttemptsIntent({
        kind: 'recordAttempt',
        attempt: { conceptId: 'a', mode: 'diagnostic', outcome: 'correct' },
      }),
    );
    expect(core.conceptView('b')).toMatchObject({ unlocked: true, unmetPrerequisites: [] });
    acceptedSyncId(
      await core.commitAttemptsIntent({
        kind: 'recordAttempt',
        attempt: { conceptId: 'a', mode: 'recall', outcome: 'partial' },
      }),
    );
    expect(core.conceptView('a')).toMatchObject({
      mastery: 'learning',
      masterySource: null,
      stage: 0,
      needsReexplanation: true,
      dueAt: iso(nowMs),
    });
    expect(core.conceptView('b')).toMatchObject({
      unlocked: false,
      unmetPrerequisites: ['a'],
    });
    expect(core.plan().items.map((item) => [item.conceptId, item.reason])).toEqual([
      ['a', 'relearn'],
      ['b', 'review'],
    ]);
    await core.close();
  });
});

describe('learning core snapshots, restart and shutdown', () => {
  test('compacts snapshots, replays the journal tail on restart and flushes on close', async () => {
    const dataDir = await tempDataDir();
    const { core } = await createCoreHarness(dataDir, { now: () => t0 });
    await core.commitGraphIntent({
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Alpha' },
    });
    await core.commitAttemptsIntent({
      kind: 'recordAttempt',
      attempt: { conceptId: 'a', mode: 'diagnostic', outcome: 'correct' },
    });
    await core.commitGraphIntent({
      kind: 'upsertConcept',
      concept: { id: 'b', title: 'Beta' },
    });
    const snapshot = await core.compact();
    expect(snapshot.journalSeq).toBe(3);
    await core.commitGraphIntent({
      kind: 'upsertConcept',
      concept: { id: 'c', title: 'Gamma', topic: 'math' },
    });
    const expectedViews = core.conceptViews();
    const expectedPlanItems = core.plan().items;
    await core.close();

    const journal = new LearningJournal({ dataDir });
    const loaded = await journal.load();
    expect(loaded.snapshot?.journalSeq).toBe(3);
    expect(loaded.events).toHaveLength(4);

    const restarted = await createCoreHarness(dataDir, { now: () => t0 });
    expect(restarted.core.journalSeq).toBe(4);
    expect(restarted.core.conceptViews()).toEqual(expectedViews);
    expect(restarted.core.plan().items).toEqual(expectedPlanItems);

    const postClose = await core.commitGraphIntent({
      kind: 'upsertConcept',
      concept: { id: 'late', title: 'Late' },
    });
    expect(rejectedError(postClose).code).toBe('unavailable');
    await restarted.core.close();
  });

  test('ignores a malformed snapshot, rebuilds from the journal and rejects a newer snapshot', async () => {
    const dataDir = await tempDataDir();
    const { core } = await createCoreHarness(dataDir, { now: () => t0 });
    await core.commitGraphIntent({
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Alpha' },
    });
    await core.commitGraphIntent({
      kind: 'upsertConcept',
      concept: { id: 'b', title: 'Beta' },
    });
    await core.compact();
    await core.close();

    const snapshotPath = join(dataDir, 'learning', 'snapshot.json');
    await writeFile(snapshotPath, '{corrupt', 'utf8');
    const errors: Array<{ error: unknown; context: string }> = [];
    const recovered = await createCoreHarness(dataDir, {
      now: () => t0,
      onError: (error, context) => errors.push({ error, context }),
    });
    expect(errors.some((entry) => entry.context.includes('snapshot'))).toBe(true);
    expect(recovered.core.conceptViews().map((view) => view.id)).toEqual(['a', 'b']);
    await recovered.core.close();

    await writeFile(
      snapshotPath,
      JSON.stringify({ schemaVersion: 2, journalSeq: 2, state: { concepts: [] } }),
      'utf8',
    );
    await expect(createCoreHarness(dataDir, { now: () => t0 })).rejects.toBeInstanceOf(
      LearningSchemaError,
    );
  });

  test('writes opportunistic snapshots every configured accepted-event cadence', async () => {
    const dataDir = await tempDataDir();
    const { core } = await createCoreHarness(dataDir, { now: () => t0, snapshotEvery: 2 });
    const snapshotSeq = async (): Promise<number | null> => {
      const loaded = await new LearningJournal({ dataDir }).load();
      return loaded.snapshot?.journalSeq ?? null;
    };

    await core.commitGraphIntent({
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Alpha' },
    });
    expect(await snapshotSeq()).toBeNull();
    await core.commitGraphIntent({
      kind: 'upsertConcept',
      concept: { id: 'b', title: 'Beta' },
    });
    expect(await snapshotSeq()).toBe(2);
    await core.commitGraphIntent({
      kind: 'upsertConcept',
      concept: { id: 'c', title: 'Gamma' },
    });
    expect(await snapshotSeq()).toBe(2);
    await core.commitGraphIntent({
      kind: 'upsertConcept',
      concept: { id: 'd', title: 'Delta' },
    });
    expect(await snapshotSeq()).toBe(4);
    const loaded = await new LearningJournal({ dataDir }).load();
    expect(loaded.snapshot?.state.concepts.map((concept) => concept.id)).toEqual([
      'a',
      'b',
      'c',
      'd',
    ]);
    await core.close();
  });

  test('waits for pending commits before closing', async () => {
    const dataDir = await tempDataDir();
    const { core } = await createCoreHarness(dataDir, { now: () => t0 });
    const pending = core.commitGraphIntent({
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Alpha' },
    });
    const closing = core.close();
    const result = await pending;
    await closing;
    expect(acceptedSyncId(result)).toBeGreaterThan(0);
    const loaded = await new LearningJournal({ dataDir }).load();
    expect(loaded.events).toHaveLength(1);
    expect(loaded.events[0]?.type).toBe('concept.upserted');
  });

  test('refuses journals that replay into invalid graph invariants', async () => {
    const cycleDir = await tempDataDir();
    const cycleWriter = new LearningJournal({ dataDir: cycleDir });
    const events: LearningJournalEvent[] = [
      {
        type: 'concept.upserted',
        payload: { concept: { id: 'a', title: 'A', topic: 'general' } },
      },
      {
        type: 'concept.upserted',
        payload: { concept: { id: 'b', title: 'B', topic: 'general' } },
      },
      {
        type: 'concept.prerequisites_set',
        payload: { conceptId: 'b', prerequisites: ['a'] },
      },
      {
        type: 'concept.prerequisites_set',
        payload: { conceptId: 'a', prerequisites: ['b'] },
      },
    ];
    for (const event of events) await cycleWriter.append(event);
    await cycleWriter.close();
    await expect(createCoreHarness(cycleDir, { now: () => t0 })).rejects.toMatchObject({
      name: 'LearningJournalError',
    });

    const danglingDir = await tempDataDir();
    const danglingWriter = new LearningJournal({ dataDir: danglingDir });
    await danglingWriter.append({
      type: 'concept.upserted',
      payload: { concept: { id: 'a', title: 'A', topic: 'general' } },
    });
    await danglingWriter.append({
      type: 'concept.prerequisites_set',
      payload: { conceptId: 'a', prerequisites: ['ghost'] },
    });
    await danglingWriter.close();
    await expect(createCoreHarness(danglingDir, { now: () => t0 })).rejects.toMatchObject({
      name: 'LearningJournalError',
    });
  });

  test('refreshes the synced plan when time advances without an event and honors planLimit', async () => {
    const dataDir = await tempDataDir();
    let nowMs = t0;
    const { core } = await createCoreHarness(dataDir, { now: () => nowMs, planLimit: 1 });
    await core.commitGraphIntent({
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'A', topic: 'math' },
    });
    await core.commitGraphIntent({
      kind: 'upsertConcept',
      concept: { id: 'b', title: 'B', topic: 'history' },
    });
    await core.commitAttemptsIntent({
      kind: 'recordAttempt',
      attempt: { conceptId: 'a', mode: 'diagnostic', outcome: 'correct' },
    });

    const before = await core.planBackend.read({}, undefined);
    if (before.mode !== 'snapshot') throw new Error('Expected plan snapshot');
    expect(before.snapshot.items.map((item) => item.value.conceptId)).toEqual(['b']);
    expect(before.snapshot.meta).toMatchObject({ limit: 1, remaining: 0 });

    nowMs = t0 + 21 * LEARNING_DAY_MS;
    const after = await core.planBackend.read({}, undefined);
    if (after.mode !== 'snapshot') throw new Error('Expected refreshed plan snapshot');
    expect(after.snapshot.items.map((item) => item.value.conceptId)).toEqual(['a']);
    expect(after.snapshot.items[0]?.value).toMatchObject({ reason: 'review' });
    expect(after.snapshot.meta).toMatchObject({ limit: 1, totalEligible: 2, remaining: 1 });
    await core.close();
  });

  test('acknowledges a committed event when projection publish fails without duplicating retries', async () => {
    const dataDir = await tempDataDir();
    const errors: Array<{ error: unknown; context: string }> = [];
    const { core } = await createCoreHarness(dataDir, {
      now: () => t0,
      onError: (error, context) => errors.push({ error, context }),
    });
    const handler = createSyncTransactionHandler<Record<never, never>, LearningGraphIntent>({
      transaction: { responseType: learningGraphTransaction.responseType },
      authorize: () => undefined,
      commit: (request) => core.commitGraphIntent(request.intent),
      onError: (error) => errors.push({ error, context: 'transaction' }),
    });
    vi.spyOn(core.planBackend, 'notifyChanged').mockRejectedValueOnce(new Error('publish failed'));
    const request = graphRequest(1, {
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'A' },
    });
    const first = await handler.handle(request);
    expect(first.payload).toMatchObject({ status: 'accepted', error: null });
    expect(first.payload.status === 'accepted' ? first.payload.syncId : -1).toBeGreaterThan(0);
    const retry = await handler.handle(request);
    expect(retry.payload).toMatchObject({
      status: 'accepted',
      error: null,
      syncId: first.payload.status === 'accepted' ? first.payload.syncId : -2,
    });
    expect(core.journalSeq).toBe(1);
    expect(core.conceptView('a')).not.toBeNull();
    expect(errors.some((entry) => entry.context === 'projection:publish')).toBe(true);
    handler.close();
    await core.close();
  });

  test('reports malformed journal state on init instead of starting with partial data', async () => {
    const dataDir = await tempDataDir();
    await mkdir(join(dataDir, 'learning'), { recursive: true });
    await writeFile(join(dataDir, 'learning', 'journal.jsonl'), '{broken\n', 'utf8');
    await expect(createCoreHarness(dataDir, { now: () => t0 })).rejects.toMatchObject({
      name: 'LearningJournalError',
    });
  });
});
