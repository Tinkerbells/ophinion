import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  programDocumentDigest,
  validateProgramDocument,
  type ProgramDocument,
  type ProgramDocumentInput,
} from '@ophinion/program';
import {
  LEARNING_DAY_MS,
  LEARNING_PLAN_DEFAULT_LIMIT,
  learningAttemptsTransaction,
  learningGraph,
  learningGraphTransaction,
  learningPlan,
  learningProgramTransaction,
  type AttemptInput,
  type LearningAttemptsIntent,
  type LearningConceptView,
  type LearningGraphIntent,
  type LearningGraphMeta,
  type LearningJournalEvent,
  type LearningPlanItem,
  type LearningPlanMeta,
  type LearningProgramIntent,
} from '@ophinion/protocol/learning/descriptor';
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
  type SyncTransactionCoordinatorOptions,
  type SyncTransactionHandler,
} from '../sync/index.js';
import { restoreLearningBackup } from './backup.js';
import { LearningCore, type LearningCoreOptions } from './core.js';
import { LearningJournal, LearningSchemaError } from './journal.js';
import type {
  LearningGraphBackend,
  LearningPlanBackend,
  LearningRegistrar,
} from './projections.js';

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

function rejectionOf(result: SyncTransactionCommitResult): unknown {
  expect(result.status).toBe('rejected');
  if (result.status !== 'rejected') throw new Error('Expected rejected transaction');
  return result.error;
}

async function journalRecords(path: string): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(path, 'utf8');
  return raw
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('Expected a journal record object');
      }
      return parsed as Record<string, unknown>;
    });
}

async function journalRawLines(path: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return raw.split('\n').filter((line) => line.length > 0);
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

function programRequest(
  transactionId: number,
  document: ProgramDocumentInput,
): SyncTransactionRequest<Record<never, never>, LearningProgramIntent> {
  return {
    requestId: `req-${transactionId}`,
    clientId: 'client',
    transactionId,
    args: {},
    intent: { kind: 'applyProgram', document },
  };
}

const programDocument: ProgramDocumentInput = {
  schemaVersion: 1,
  program: 'frontend-interview',
  concepts: [
    { id: 'scope', title: 'Lexical scope', topic: 'javascript', prerequisites: [] },
    { id: 'closures', title: 'Closures', prerequisites: ['scope'] },
  ],
};

interface CoreHarness {
  core: LearningCore;
  registrar: FakeRegistrar;
  graphTx: RegisterTransactionOptions<unknown, unknown>;
  attemptsTx: RegisterTransactionOptions<unknown, unknown>;
  programTx: RegisterTransactionOptions<unknown, unknown>;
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
  const programTx = registrar.transactions.find(
    (entry) => entry.transaction === learningProgramTransaction,
  );
  if (!graphTx || !attemptsTx || !programTx) {
    throw new Error('Learning transactions were not registered');
  }
  return { core, registrar, graphTx, attemptsTx, programTx };
}

function routeHandler<TIntent>(
  registration: RegisterTransactionOptions<unknown, unknown>,
  errors?: Array<{ error: unknown; context: string }>,
  limits: Partial<SyncTransactionCoordinatorOptions> = {},
): SyncTransactionHandler<Record<never, never>, TIntent> {
  return createSyncTransactionHandler<Record<never, never>, TIntent>({
    ...limits,
    transaction: { responseType: registration.transaction.responseType },
    authorize: () => undefined,
    commit: (request, context) =>
      registration.commit(
        request as unknown as SyncTransactionRequest<unknown, unknown>,
        context,
      ) as SyncTransactionCommitResult | Promise<SyncTransactionCommitResult>,
    ...(registration.resolveReceipt ? { resolveReceipt: registration.resolveReceipt } : {}),
    ...(registration.isSessionRetired
      ? { isSessionRetired: (clientId) => registration.isSessionRetired!(clientId) }
      : {}),
    ...(errors ? { onError: (error) => errors.push({ error, context: 'transaction' }) } : {}),
  });
}

describe('learning core initialization and registration', () => {
  test('initializes empty projections and registers resources plus transactions', async () => {
    const dataDir = await tempDataDir();
    const { core, registrar, graphTx, attemptsTx, programTx } = await createCoreHarness(dataDir, {
      now: () => t0,
    });
    expect(core.initialized).toBe(true);
    expect(core.journalSeq).toBe(0);
    expect(registrar.resources).toHaveLength(2);
    expect(registrar.resources[0]?.resource).toBe(learningGraph);
    expect(registrar.resources[1]?.resource).toBe(learningPlan);
    expect(registrar.transactions.map((entry) => entry.transaction)).toEqual([
      learningGraphTransaction,
      learningAttemptsTransaction,
      learningProgramTransaction,
    ]);
    expect(graphTx.transaction).toBe(learningGraphTransaction);
    expect(attemptsTx.transaction).toBe(learningAttemptsTransaction);
    expect(programTx.transaction).toBe(learningProgramTransaction);

    const registeredGraph = registrar.resources[0]?.backend as LearningGraphBackend;
    const registeredPlan = registrar.resources[1]?.backend as LearningPlanBackend;
    const graphRead = await registeredGraph.read({});
    expect(graphRead.mode).toBe('snapshot');
    if (graphRead.mode === 'snapshot') {
      expect(graphRead.snapshot.items).toEqual([]);
      expect(graphRead.snapshot.meta).toEqual({ total: 0 });
    }
    const planRead = await registeredPlan.read({});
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

  test('serializes registered reads behind in-flight commits', async () => {
    const dataDir = await tempDataDir();
    const { core, registrar } = await createCoreHarness(dataDir, { now: () => t0 });
    const registeredGraph = registrar.resources[0]?.backend as LearningGraphBackend;
    const commit = core.commitGraphTransaction(
      graphRequest(1, { kind: 'upsertConcept', concept: { id: 'a', title: 'Alpha' } }),
    );
    const read = await registeredGraph.read({}, undefined);
    const result = await commit;
    expect(result.status).toBe('accepted');
    if (read.mode !== 'snapshot') throw new Error('Expected graph snapshot');
    expect(read.snapshot.items.map((item) => item.value.id)).toEqual(['a']);
    expect(read.headSyncId).toBeGreaterThan(0);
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
    const { core } = await createCoreHarness(dataDir, {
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

    const upsertA = await core.commitGraphTransaction({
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
      schemaVersion: 2,
      seq: 1,
      outcome: 'accepted',
      syncId: syncIdA,
      maxSyncId: syncIdA,
      recordedAt: iso(t0),
      receipt: { clientId: 'client', transactionId: 1, binding: expect.any(String) },
      events: [
        {
          type: 'concept.upserted',
          payload: { concept: { id: 'a', title: 'Alpha', topic: 'general' } },
        },
      ],
    });

    acceptedSyncId(
      await core.commitGraphTransaction(
        graphRequest(2, {
          kind: 'upsertConcept',
          concept: { id: 'b', title: 'Beta', topic: 'math' },
        }),
      ),
    );
    acceptedSyncId(
      await core.commitGraphTransaction(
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

    const cycle = await core.commitGraphTransaction(
      graphRequest(4, { kind: 'setPrerequisites', conceptId: 'a', prerequisites: ['b'] }),
    );
    expect(rejectedError(cycle)).toMatchObject({
      code: 'conflict',
      domainCode: 'learning.prerequisite_cycle',
    });
    const hasDependents = await core.commitGraphTransaction(
      graphRequest(5, { kind: 'removeConcept', conceptId: 'a' }),
    );
    expect(rejectedError(hasDependents)).toMatchObject({
      code: 'conflict',
      domainCode: 'learning.has_dependents',
    });
    const missingConcept = await core.commitAttemptsTransaction(
      attemptRequest(6, { conceptId: 'missing', mode: 'recall', outcome: 'correct' }),
    );
    expect(rejectedError(missingConcept)).toMatchObject({
      code: 'not_found',
      domainCode: 'learning.concept_missing',
    });
    records = await journalRecords(core.journalPath);
    expect(records).toHaveLength(6);
    expect(records[3]).toMatchObject({
      schemaVersion: 2,
      seq: 4,
      outcome: 'refused',
      syncId: null,
      receipt: { clientId: 'client', transactionId: 4, binding: expect.any(String) },
      events: [],
      error: { code: 'conflict', domainCode: 'learning.prerequisite_cycle' },
    });
    expect(records[5]).toMatchObject({
      schemaVersion: 2,
      seq: 6,
      outcome: 'refused',
      syncId: null,
      error: { code: 'not_found', domainCode: 'learning.concept_missing' },
    });
    expect(graphFrames).toHaveLength(framesBeforeRejections);

    const attemptTime = t0;
    const attemptResult = await core.commitAttemptsTransaction(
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
    expect(records).toHaveLength(7);
    expect(records[6]).toMatchObject({
      schemaVersion: 2,
      seq: 7,
      outcome: 'accepted',
      recordedAt: iso(t0),
      receipt: { clientId: 'client', transactionId: 7, binding: expect.any(String) },
      events: [
        {
          type: 'attempt.recorded',
          payload: {
            attemptId: 'attempt-1',
            conceptId: 'a',
            mode: 'diagnostic',
            outcome: 'correct',
            sessionId: 'session-1',
            selfExplanation: 'Because retrieval confirms it',
            answeredAt: iso(attemptTime - 1000),
          },
        },
      ],
    });
    expect(records[6]?.syncId).toBeTypeOf('number');
    expect(records[6]?.maxSyncId).toBe(records[6]?.syncId);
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
      JSON.stringify({ schemaVersion: 3, journalSeq: 2, state: { concepts: [] } }),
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

  test('acknowledges a committed event with its own position when projection publish fails', async () => {
    const dataDir = await tempDataDir();
    const errors: Array<{ error: unknown; context: string }> = [];
    const sequencer = new SyncSequencer();
    const { core, graphTx } = await createCoreHarness(dataDir, {
      now: () => t0,
      sequencer,
      onError: (error, context) => errors.push({ error, context }),
    });
    const handler = routeHandler<LearningGraphIntent>(graphTx, errors);
    const request = graphRequest(1, {
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'A' },
    });
    vi.spyOn(core.planBackend, 'replaceAll').mockImplementationOnce(async () => {
      sequencer.next();
      throw new Error('publish failed');
    });
    const first = await handler.handle(request);
    expect(first.payload).toMatchObject({ status: 'accepted', error: null, syncId: 1 });
    expect(sequencer.current()).toBe(2);
    const retry = await handler.handle(request);
    expect(retry.payload).toMatchObject({ status: 'accepted', error: null, syncId: 1 });
    expect(core.journalSeq).toBe(1);
    expect(core.committedSyncId).toBe(1);
    expect(core.conceptView('a')).not.toBeNull();
    expect(errors.some((entry) => entry.context === 'projection:publish')).toBe(true);
    const graphRead = await core.graphBackend.read({}, undefined);
    if (graphRead.mode !== 'snapshot') throw new Error('Expected rebuilt graph snapshot');
    expect(graphRead.snapshot.items.map((item) => item.value.id)).toEqual(['a']);
    const planRead = await core.planBackend.read({}, undefined);
    if (planRead.mode !== 'snapshot') throw new Error('Expected rebuilt plan snapshot');
    expect(planRead.snapshot.items.map((item) => item.value.conceptId)).toEqual(['a']);
    const records = await journalRecords(core.journalPath);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ outcome: 'accepted', seq: 1, syncId: 1, maxSyncId: 1 });
    handler.close();
    await core.close();
  });

  test('never publishes newer committed state under an older replayed receipt position', async () => {
    const dataDir = await tempDataDir();
    const errors: Array<{ error: unknown; context: string }> = [];
    const { core, graphTx } = await createCoreHarness(dataDir, {
      now: () => t0,
      onError: (error, context) => errors.push({ error, context }),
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

    vi.spyOn(core.planBackend, 'replaceAll').mockRejectedValue(new Error('publish failed'));
    const requestOne = graphRequest(1, {
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Alpha' },
    });
    const firstHandler = routeHandler<LearningGraphIntent>(graphTx, errors);
    const first = await firstHandler.handle(requestOne);
    expect(first.payload).toMatchObject({ status: 'accepted', error: null, syncId: 1 });
    firstHandler.close();
    expect(errors.some((entry) => entry.context === 'projection:recover')).toBe(true);

    const requestTwo = graphRequest(2, {
      kind: 'upsertConcept',
      concept: { id: 'b', title: 'Beta' },
    });
    const second = await core.commitGraphTransaction(requestTwo);
    expect(second).toMatchObject({ status: 'accepted', syncId: 2 });

    const midGraphRead = await core.graphBackend.read({}, undefined);
    if (midGraphRead.mode !== 'snapshot') throw new Error('Expected invalidated graph snapshot');
    expect(midGraphRead.snapshot.items.map((item) => item.value.id)).toEqual(['a', 'b']);
    expect(midGraphRead.snapshot.items.every((item) => item.syncId === 2)).toBe(true);
    const midPlanRead = await core.planBackend.read({}, undefined);
    if (midPlanRead.mode !== 'snapshot') throw new Error('Expected invalidated plan snapshot');
    expect(midPlanRead.snapshot.items.map((item) => item.value.conceptId).sort()).toEqual([
      'a',
      'b',
    ]);
    expect(midPlanRead.snapshot.items.every((item) => item.syncId === 2)).toBe(true);
    graphFrames.length = 0;
    planFrames.length = 0;

    vi.restoreAllMocks();
    const replayHandler = routeHandler<LearningGraphIntent>(graphTx, errors);
    const replay = await replayHandler.handle(requestOne);
    expect(replay.payload).toMatchObject({ status: 'accepted', error: null, syncId: 1 });
    const allFrames = [...graphFrames, ...planFrames];
    expect(allFrames.length).toBeGreaterThan(0);
    expect(allFrames.every((frame) => frame.syncId === 2)).toBe(true);
    expect(
      graphFrames.some((frame) => frame.event.upserts.some((entry) => entry.value.id === 'b')),
    ).toBe(true);

    const graphRead = await core.graphBackend.read({}, undefined);
    if (graphRead.mode !== 'snapshot') throw new Error('Expected recovered graph snapshot');
    expect(graphRead.snapshot.items.map((item) => item.value.id)).toEqual(['a', 'b']);
    expect(graphRead.snapshot.items.every((item) => item.syncId === 2)).toBe(true);
    expect(graphRead.headSyncId).toBeGreaterThanOrEqual(2);
    const planRead = await core.planBackend.read({}, undefined);
    if (planRead.mode !== 'snapshot') throw new Error('Expected recovered plan snapshot');
    expect(planRead.snapshot.items.map((item) => item.value.conceptId).sort()).toEqual(['a', 'b']);
    expect(planRead.snapshot.items.every((item) => item.syncId === 2)).toBe(true);
    expect(core.journalSeq).toBe(2);
    replayHandler.close();
    unsubscribeGraph();
    unsubscribePlan();
    await core.close();
  });

  test('recovers graph and plan at the committed position on replay after failed recovery', async () => {
    const dataDir = await tempDataDir();
    const errors: Array<{ error: unknown; context: string }> = [];
    const { core, graphTx } = await createCoreHarness(dataDir, {
      now: () => t0,
      onError: (error, context) => errors.push({ error, context }),
    });
    vi.spyOn(core.planBackend, 'replaceAll').mockRejectedValue(new Error('publish failed'));
    const request = graphRequest(1, {
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'A' },
    });
    const firstHandler = routeHandler<LearningGraphIntent>(graphTx, errors);
    const first = await firstHandler.handle(request);
    expect(first.payload).toMatchObject({ status: 'accepted', error: null, syncId: 1 });
    expect(core.journalSeq).toBe(1);
    expect(errors.some((entry) => entry.context === 'projection:publish')).toBe(true);
    expect(errors.some((entry) => entry.context === 'projection:recover')).toBe(true);
    firstHandler.close();

    vi.restoreAllMocks();
    const secondHandler = routeHandler<LearningGraphIntent>(graphTx, errors);
    const retry = await secondHandler.handle(request);
    expect(retry.payload).toMatchObject({ status: 'accepted', error: null, syncId: 1 });
    expect(core.journalSeq).toBe(1);
    const graphRead = await core.graphBackend.read({}, undefined);
    if (graphRead.mode !== 'snapshot') throw new Error('Expected recovered graph snapshot');
    expect(graphRead.snapshot.items.map((item) => item.value.id)).toEqual(['a']);
    expect(graphRead.snapshot.items[0]?.syncId).toBe(1);
    const planRead = await core.planBackend.read({}, undefined);
    if (planRead.mode !== 'snapshot') throw new Error('Expected recovered plan snapshot');
    expect(planRead.snapshot.items.map((item) => item.value.conceptId)).toEqual(['a']);
    expect(planRead.snapshot.items[0]?.syncId).toBe(1);
    secondHandler.close();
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

describe('learning core durable receipts and recovery', () => {
  test('persists graph and attempt receipts, replays after restart and detects conflicting content', async () => {
    const dataDir = await tempDataDir();
    const first = await createCoreHarness(dataDir, { now: () => t0 });
    const graphHandler = routeHandler<LearningGraphIntent>(first.graphTx);
    const attemptsHandler = routeHandler<LearningAttemptsIntent>(first.attemptsTx);
    const graphRequestOne = graphRequest(1, {
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Alpha' },
    });
    const firstGraph = await graphHandler.handle(graphRequestOne);
    expect(firstGraph.payload).toMatchObject({ status: 'accepted', error: null });
    if (firstGraph.payload.status !== 'accepted' || firstGraph.payload.syncId === null) {
      throw new Error('Expected accepted graph transaction');
    }
    const syncIdA = firstGraph.payload.syncId;
    expect(syncIdA).toBeGreaterThan(0);
    const attemptRequestTwo = attemptRequest(2, {
      conceptId: 'a',
      mode: 'recall',
      outcome: 'correct',
    });
    const firstAttempt = await attemptsHandler.handle(attemptRequestTwo);
    expect(firstAttempt.payload).toMatchObject({ status: 'accepted', error: null });
    if (firstAttempt.payload.status !== 'accepted' || firstAttempt.payload.syncId === null) {
      throw new Error('Expected accepted attempt transaction');
    }
    const syncIdB = firstAttempt.payload.syncId;
    expect(syncIdB).toBeGreaterThan(syncIdA);
    graphHandler.close();
    attemptsHandler.close();
    await first.core.close();

    const second = await createCoreHarness(dataDir, { now: () => t0 });
    expect(second.core.journalSeq).toBe(2);
    expect(second.core.committedSyncId).toBe(syncIdB);
    expect(second.core.conceptView('a')).toMatchObject({ attemptCount: 1, mastery: 'reviewing' });
    const replayGraphHandler = routeHandler<LearningGraphIntent>(second.graphTx);
    const replayAttemptsHandler = routeHandler<LearningAttemptsIntent>(second.attemptsTx);
    const replayedGraph = await replayGraphHandler.handle(graphRequestOne);
    expect(replayedGraph.payload).toMatchObject({
      status: 'accepted',
      error: null,
      syncId: syncIdA,
    });
    const replayedAttempt = await replayAttemptsHandler.handle(attemptRequestTwo);
    expect(replayedAttempt.payload).toMatchObject({
      status: 'accepted',
      error: null,
      syncId: syncIdB,
    });
    expect(second.core.journalSeq).toBe(2);
    expect(second.core.conceptView('a')).toMatchObject({ attemptCount: 1, title: 'Alpha' });

    const conflict = await replayGraphHandler.handle(
      graphRequest(1, {
        kind: 'upsertConcept',
        concept: { id: 'a', title: 'Changed' },
      }),
    );
    expect(conflict.payload).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: { code: 'conflict', domainCode: 'sync.transaction_conflict' },
    });
    expect(second.core.journalSeq).toBe(2);
    expect(second.core.conceptView('a')?.title).toBe('Alpha');
    replayGraphHandler.close();
    replayAttemptsHandler.close();
    await second.core.close();
  });

  test('persists definitive refusals separately from accepted positions and replays them after restart', async () => {
    const dataDir = await tempDataDir();
    const first = await createCoreHarness(dataDir, { now: () => t0 });
    const handler = routeHandler<LearningGraphIntent>(first.graphTx);
    const accepted = await handler.handle(
      graphRequest(1, { kind: 'upsertConcept', concept: { id: 'a', title: 'Alpha' } }),
    );
    expect(accepted.payload).toMatchObject({ status: 'accepted', syncId: 1 });
    const refusedRequest = graphRequest(2, { kind: 'removeConcept', conceptId: 'missing' });
    const refused = await handler.handle(refusedRequest);
    expect(refused.payload).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: { code: 'not_found', domainCode: 'learning.concept_missing' },
    });
    const records = await journalRecords(first.core.journalPath);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      outcome: 'accepted',
      seq: 1,
      syncId: 1,
      maxSyncId: 1,
    });
    expect(records[1]).toMatchObject({
      outcome: 'refused',
      seq: 2,
      syncId: null,
      maxSyncId: 1,
      events: [],
      receipt: { clientId: 'client', transactionId: 2 },
      error: { code: 'not_found', domainCode: 'learning.concept_missing' },
    });
    handler.close();
    await first.core.close();

    const second = await createCoreHarness(dataDir, { now: () => t0 });
    expect(second.core.journalSeq).toBe(2);
    expect(second.core.committedSyncId).toBe(1);
    const replayHandler = routeHandler<LearningGraphIntent>(second.graphTx);
    const replayedAccepted = await replayHandler.handle(
      graphRequest(1, { kind: 'upsertConcept', concept: { id: 'a', title: 'Alpha' } }),
    );
    expect(replayedAccepted.payload).toMatchObject({
      status: 'accepted',
      error: null,
      syncId: 1,
    });
    const replayedRefusal = await replayHandler.handle(refusedRequest);
    expect(replayedRefusal.payload).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: { code: 'not_found', domainCode: 'learning.concept_missing' },
    });
    const conflict = await replayHandler.handle(
      graphRequest(2, { kind: 'removeConcept', conceptId: 'a' }),
    );
    expect(conflict.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_conflict' },
    });
    const conflictAccepted = await replayHandler.handle(
      graphRequest(1, { kind: 'removeConcept', conceptId: 'a' }),
    );
    expect(conflictAccepted.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_conflict' },
    });
    expect(second.core.journalSeq).toBe(2);
    expect(second.core.conceptView('a')).not.toBeNull();
    replayHandler.close();
    await second.core.close();
  });

  test('resolves interruption before commit without partial effects and allows retry', async () => {
    const dataDir = await tempDataDir();
    const { core } = await createCoreHarness(dataDir, { now: () => t0 });
    const request = graphRequest(1, {
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Alpha' },
    });
    const spy = vi
      .spyOn(LearningJournal.prototype, 'commitMutation')
      .mockRejectedValueOnce(new Error('crash before commit'));
    const failed = await core.commitGraphTransaction(request);
    expect(rejectionOf(failed)).toMatchObject({ code: 'unavailable' });
    expect(core.journalSeq).toBe(0);
    expect(core.conceptView('a')).toBeNull();
    expect(await journalRawLines(core.journalPath)).toEqual([]);
    spy.mockRestore();

    const retry = await core.commitGraphTransaction(request);
    expect(retry.status).toBe('accepted');
    if (retry.status !== 'accepted') throw new Error('Expected accepted retry');
    expect(retry.syncId).toBeGreaterThan(0);
    expect(core.journalSeq).toBe(1);
    expect(core.conceptView('a')?.title).toBe('Alpha');
    expect(await journalRecords(core.journalPath)).toHaveLength(1);
    await core.close();
  });

  test('resolves an ambiguous commit before acknowledgement by receipt without duplication', async () => {
    const dataDir = await tempDataDir();
    const { core } = await createCoreHarness(dataDir, { now: () => t0 });
    const request = graphRequest(1, {
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Alpha' },
    });
    const original = LearningJournal.prototype.commitMutation;
    const spy = vi
      .spyOn(LearningJournal.prototype, 'commitMutation')
      .mockImplementationOnce(async function (this: LearningJournal, input) {
        await original.call(this, input);
        throw new Error('acknowledgement lost after commit');
      });
    const first = await core.commitGraphTransaction(request);
    expect(first.status).toBe('accepted');
    if (first.status !== 'accepted') throw new Error('Expected accepted ambiguous commit');
    expect(first.syncId).toBeGreaterThan(0);
    expect(core.journalSeq).toBe(1);
    expect(core.conceptView('a')?.title).toBe('Alpha');
    spy.mockRestore();

    const retry = await core.commitGraphTransaction(request);
    expect(retry).toMatchObject({ status: 'accepted', syncId: first.syncId });
    expect(core.journalSeq).toBe(1);
    expect(await journalRecords(core.journalPath)).toHaveLength(1);
    await core.close();
  });

  test('stops after commit before acknowledgement, recovers on restart and resolves the retry once', async () => {
    const dataDir = await tempDataDir();
    const first = await createCoreHarness(dataDir, { now: () => t0 });
    const request = graphRequest(5, {
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Alpha' },
    });
    const original = LearningJournal.prototype.commitMutation;
    const commitSpy = vi
      .spyOn(LearningJournal.prototype, 'commitMutation')
      .mockImplementationOnce(async function (this: LearningJournal, input) {
        await original.call(this, input);
        throw new Error('process stopped before acknowledgement');
      });
    const recoverSpy = vi
      .spyOn(LearningJournal.prototype, 'recoverCommit')
      .mockRejectedValueOnce(new Error('process stopped before recovery'));
    const failed = await first.core.commitGraphTransaction(request);
    expect(rejectionOf(failed)).toMatchObject({ code: 'unavailable' });
    expect(first.core.journalSeq).toBe(1);
    const records = await journalRecords(first.core.journalPath);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      outcome: 'accepted',
      seq: 1,
      receipt: { clientId: 'client', transactionId: 5 },
    });
    const committedSyncId = records[0]?.syncId;
    expect(committedSyncId).toBeTypeOf('number');
    if (typeof committedSyncId !== 'number') throw new Error('Expected a committed sync id');
    commitSpy.mockRestore();
    recoverSpy.mockRestore();
    await first.core.close();

    const second = await createCoreHarness(dataDir, { now: () => t0 });
    expect(second.core.journalSeq).toBe(1);
    expect(second.core.committedSyncId).toBe(committedSyncId);
    expect(second.core.conceptView('a')?.title).toBe('Alpha');
    const handler = routeHandler<LearningGraphIntent>(second.graphTx);
    const retry = await handler.handle(request);
    expect(retry.payload).toMatchObject({
      status: 'accepted',
      error: null,
      syncId: committedSyncId,
    });
    expect(second.core.journalSeq).toBe(1);
    expect(second.core.conceptView('a')).not.toBeNull();
    handler.close();
    await second.core.close();
  });

  test('upgrades a v1 journal, fences old sessions and preserves historical timestamps', async () => {
    const dataDir = await tempDataDir();
    const v1Lines = [
      JSON.stringify({
        schemaVersion: 1,
        seq: 1,
        type: 'concept.upserted',
        payload: { concept: { id: 'legacy', title: 'Legacy', topic: 'history' } },
        recordedAt: iso(t0),
      }),
      JSON.stringify({
        schemaVersion: 1,
        seq: 2,
        type: 'attempt.recorded',
        payload: {
          attemptId: 'legacy-attempt',
          conceptId: 'legacy',
          mode: 'recall',
          outcome: 'correct',
        },
        recordedAt: iso(t0 + 1000),
      }),
    ];
    await mkdir(join(dataDir, 'learning'), { recursive: true });
    await writeFile(join(dataDir, 'learning', 'journal.jsonl'), `${v1Lines.join('\n')}\n`, 'utf8');

    const first = await createCoreHarness(dataDir, { now: () => t0 + 2000 });
    expect(first.core.journalSeq).toBe(2);
    expect(first.core.requiresVersionedSession).toBe(true);
    expect(first.core.conceptView('legacy')).toMatchObject({
      attemptCount: 1,
      mastery: 'reviewing',
    });
    const loaded = await new LearningJournal({ dataDir }).load();
    expect(loaded.requiresVersionedSession).toBe(true);
    expect(loaded.events).toHaveLength(2);
    expect(loaded.events[1]).toMatchObject({
      seq: 2,
      recordedAt: iso(t0 + 1000),
      type: 'attempt.recorded',
      payload: { attemptId: 'legacy-attempt', conceptId: 'legacy' },
    });

    const handler = routeHandler<LearningGraphIntent>(first.graphTx);
    const oldSession = await handler.handle(
      graphRequest(1, { kind: 'upsertConcept', concept: { id: 'b', title: 'B' } }),
    );
    expect(oldSession.payload).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: { code: 'conflict', domainCode: 'sync.transaction_expired' },
    });
    expect(first.core.journalSeq).toBe(2);
    const versionedRequest = {
      ...graphRequest(2, { kind: 'upsertConcept', concept: { id: 'b', title: 'B' } }),
      clientId: 'client:v2',
    };
    const versioned = await handler.handle(versionedRequest);
    expect(versioned.payload).toMatchObject({ status: 'accepted', error: null });
    const versionedSyncId = versioned.payload.status === 'accepted' ? versioned.payload.syncId : -1;
    expect(first.core.journalSeq).toBe(3);
    const linesAfterUpgrade = await journalRawLines(first.core.journalPath);
    expect(linesAfterUpgrade.slice(0, 2)).toEqual(v1Lines);
    expect(JSON.parse(linesAfterUpgrade[2] ?? '{}')).toMatchObject({
      schemaVersion: 2,
      seq: 3,
      outcome: 'accepted',
    });
    handler.close();
    await first.core.close();

    const second = await createCoreHarness(dataDir, { now: () => t0 + 3000 });
    expect(second.core.journalSeq).toBe(3);
    expect(second.core.requiresVersionedSession).toBe(true);
    expect(second.core.conceptView('legacy')).toMatchObject({ attemptCount: 1 });
    expect(second.core.conceptView('b')?.title).toBe('B');
    const replayHandler = routeHandler<LearningGraphIntent>(second.graphTx);
    const oldSessionRetry = await replayHandler.handle(
      graphRequest(3, { kind: 'upsertConcept', concept: { id: 'c', title: 'C' } }),
    );
    expect(oldSessionRetry.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_expired' },
    });
    const versionedRetry = await replayHandler.handle(versionedRequest);
    expect(versionedRetry.payload).toMatchObject({
      status: 'accepted',
      error: null,
      syncId: versionedSyncId,
    });
    expect(await journalRawLines(second.core.journalPath)).toEqual(linesAfterUpgrade);
    replayHandler.close();
    await second.core.close();
  });

  test('completes an interrupted v1 upgrade by repairing the crash tail while keeping the prefix', async () => {
    const dataDir = await tempDataDir();
    const legacyLine = JSON.stringify({
      schemaVersion: 1,
      seq: 1,
      type: 'concept.upserted',
      payload: { concept: { id: 'legacy', title: 'Legacy', topic: 'general' } },
      recordedAt: iso(t0),
    });
    await mkdir(join(dataDir, 'learning'), { recursive: true });
    await writeFile(
      join(dataDir, 'learning', 'journal.jsonl'),
      `${legacyLine}\n{"schemaVersion":2,"seq":2`,
      'utf8',
    );
    const { core } = await createCoreHarness(dataDir, { now: () => t0 + 1000 });
    expect(core.journalSeq).toBe(1);
    expect(core.requiresVersionedSession).toBe(true);
    const accepted = await core.commitGraphTransaction({
      ...graphRequest(1, { kind: 'upsertConcept', concept: { id: 'b', title: 'B' } }),
      clientId: 'fresh:v2',
    });
    expect(accepted.status).toBe('accepted');
    const lines = await journalRawLines(core.journalPath);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(legacyLine);
    expect(JSON.parse(lines[1] ?? '{}')).toMatchObject({
      schemaVersion: 2,
      seq: 2,
      outcome: 'accepted',
    });
    expect(
      core
        .conceptViews()
        .map((view) => view.id)
        .sort(),
    ).toEqual(['b', 'legacy']);
    await core.close();
  });

  test('resolves out-of-order identities, retained receipts through eviction and compaction', async () => {
    const dataDir = await tempDataDir();
    const first = await createCoreHarness(dataDir, { now: () => t0 });
    const handler = routeHandler<LearningGraphIntent>(first.graphTx, undefined, {
      maxCompletedEntries: 1,
    });
    const requestFive = graphRequest(5, {
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'A' },
    });
    const requestTwo = graphRequest(2, {
      kind: 'upsertConcept',
      concept: { id: 'b', title: 'B' },
    });
    const requestNine = graphRequest(9, {
      kind: 'upsertConcept',
      concept: { id: 'c', title: 'C' },
    });
    const acceptedFive = await handler.handle(requestFive);
    const acceptedTwo = await handler.handle(requestTwo);
    const acceptedNine = await handler.handle(requestNine);
    expect(acceptedFive.payload).toMatchObject({ status: 'accepted', syncId: 1 });
    expect(acceptedTwo.payload).toMatchObject({ status: 'accepted', syncId: 2 });
    expect(acceptedNine.payload).toMatchObject({ status: 'accepted', syncId: 3 });
    const replayFive = await handler.handle(requestFive);
    expect(replayFive.payload).toMatchObject({ status: 'accepted', syncId: 1 });
    const replayTwo = await handler.handle(requestTwo);
    expect(replayTwo.payload).toMatchObject({ status: 'accepted', syncId: 2 });
    const conflict = await handler.handle(
      graphRequest(2, { kind: 'upsertConcept', concept: { id: 'b', title: 'Changed' } }),
    );
    expect(conflict.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_conflict' },
    });
    expect(first.core.journalSeq).toBe(3);
    const snapshot = await first.core.compact();
    expect(snapshot.journalSeq).toBe(3);
    expect(snapshot.maxSyncId).toBe(3);
    expect(await journalRawLines(first.core.journalPath)).toHaveLength(3);
    handler.close();
    await first.core.close();

    const second = await createCoreHarness(dataDir, { now: () => t0 });
    expect(second.core.journalSeq).toBe(3);
    expect(second.core.committedSyncId).toBe(3);
    expect(second.core.conceptViews().map((view) => view.id)).toEqual(['a', 'b', 'c']);
    const replayHandler = routeHandler<LearningGraphIntent>(second.graphTx);
    expect((await replayHandler.handle(requestFive)).payload).toMatchObject({
      status: 'accepted',
      syncId: 1,
    });
    expect((await replayHandler.handle(requestTwo)).payload).toMatchObject({
      status: 'accepted',
      syncId: 2,
    });
    expect((await replayHandler.handle(requestNine)).payload).toMatchObject({
      status: 'accepted',
      syncId: 3,
    });
    const changedAfterCompaction = await replayHandler.handle(
      graphRequest(9, { kind: 'upsertConcept', concept: { id: 'c', title: 'Changed' } }),
    );
    expect(changedAfterCompaction.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_conflict' },
    });
    expect(second.core.journalSeq).toBe(3);
    replayHandler.close();
    await second.core.close();
  });

  test('fences retired sessions durably while preserving their existing receipts', async () => {
    const dataDir = await tempDataDir();
    const first = await createCoreHarness(dataDir, { now: () => t0 });
    const firstHandler = routeHandler<LearningGraphIntent>(first.graphTx);
    const retiredRequest = {
      ...graphRequest(1, { kind: 'upsertConcept', concept: { id: 'a', title: 'Alpha' } }),
      clientId: 'session',
    };
    const accepted = await firstHandler.handle(retiredRequest);
    expect(accepted.payload).toMatchObject({ status: 'accepted', syncId: 1 });
    firstHandler.close();
    await first.core.retireSession('session');
    expect(first.core.journalSeq).toBe(2);
    const records = await journalRecords(first.core.journalPath);
    expect(records[1]).toMatchObject({
      schemaVersion: 2,
      seq: 2,
      outcome: 'session_retired',
      events: [],
      syncId: null,
      maxSyncId: 1,
      clientId: 'session',
    });
    await first.core.retireSession('session');
    expect(first.core.journalSeq).toBe(2);
    const firstReplayHandler = routeHandler<LearningGraphIntent>(first.graphTx);
    expect((await firstReplayHandler.handle(retiredRequest)).payload).toMatchObject({
      status: 'accepted',
      syncId: 1,
    });
    const freshRetired = await firstReplayHandler.handle({
      ...graphRequest(2, { kind: 'upsertConcept', concept: { id: 'b', title: 'B' } }),
      clientId: 'session',
    });
    expect(freshRetired.payload).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: { code: 'conflict', domainCode: 'sync.transaction_session_retired' },
    });
    expect(first.core.journalSeq).toBe(2);
    firstReplayHandler.close();
    await first.core.close();

    const second = await createCoreHarness(dataDir, { now: () => t0 });
    expect(second.core.journalSeq).toBe(2);
    const replayHandler = routeHandler<LearningGraphIntent>(second.graphTx);
    expect((await replayHandler.handle(retiredRequest)).payload).toMatchObject({
      status: 'accepted',
      syncId: 1,
    });
    const newWork = await replayHandler.handle({
      ...graphRequest(2, { kind: 'upsertConcept', concept: { id: 'b', title: 'B' } }),
      clientId: 'session',
    });
    expect(newWork.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_session_retired' },
    });
    const changed = await replayHandler.handle({
      ...graphRequest(1, { kind: 'upsertConcept', concept: { id: 'a', title: 'Changed' } }),
      clientId: 'session',
    });
    expect(changed.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_conflict' },
    });
    expect(second.core.journalSeq).toBe(2);
    replayHandler.close();
    await second.core.close();
  });

  test('exports a consistent backup through the command queue and restores replay evidence', async () => {
    const dataDir = await tempDataDir();
    const destination = join(await tempDataDir(), 'backup');
    const restoreDir = await tempDataDir();
    const first = await createCoreHarness(dataDir, { now: () => t0 });
    const graphHandler = routeHandler<LearningGraphIntent>(first.graphTx);
    const attemptsHandler = routeHandler<LearningAttemptsIntent>(first.attemptsTx);
    const graphRequestOne = graphRequest(1, {
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Alpha' },
    });
    const attemptRequestTwo = attemptRequest(2, {
      conceptId: 'a',
      mode: 'diagnostic',
      outcome: 'correct',
    });
    const graphRequestThree = graphRequest(3, {
      kind: 'upsertConcept',
      concept: { id: 'b', title: 'Beta' },
    });
    expect((await graphHandler.handle(graphRequestOne)).payload).toMatchObject({
      status: 'accepted',
      syncId: 1,
    });
    expect((await attemptsHandler.handle(attemptRequestTwo)).payload).toMatchObject({
      status: 'accepted',
      syncId: 2,
    });
    const pendingGraph = first.core.commitGraphTransaction(graphRequestThree);
    const backupPromise = first.core.exportBackup(destination);
    const graphResult = await pendingGraph;
    expect(graphResult).toMatchObject({ status: 'accepted', syncId: 3 });
    const manifest = await backupPromise;
    expect(manifest).toMatchObject({
      formatVersion: 1,
      commitSeq: 3,
      snapshotSeq: 3,
      maxSyncId: 3,
      stateSha256: expect.any(String),
    });
    expect(manifest.files.some((file) => file.path.endsWith('journal.jsonl'))).toBe(true);
    expect(manifest.files.some((file) => file.path.endsWith('snapshot.json'))).toBe(true);
    graphHandler.close();
    attemptsHandler.close();
    await first.core.close();

    const restored = await restoreLearningBackup({ source: destination, dataDir: restoreDir });
    expect(restored).toMatchObject({ commitSeq: 3, snapshotSeq: 3, maxSyncId: 3 });
    const second = await createCoreHarness(restoreDir, { now: () => t0 });
    expect(second.core.journalSeq).toBe(3);
    expect(second.core.committedSyncId).toBe(3);
    expect(second.core.conceptViews().map((view) => view.id)).toEqual(['a', 'b']);
    const replayHandler = routeHandler<LearningGraphIntent>(second.graphTx);
    expect((await replayHandler.handle(graphRequestOne)).payload).toMatchObject({
      status: 'accepted',
      error: null,
      syncId: 1,
    });
    expect((await replayHandler.handle(graphRequestThree)).payload).toMatchObject({
      status: 'accepted',
      error: null,
      syncId: 3,
    });
    const replayAttempts = routeHandler<LearningAttemptsIntent>(second.attemptsTx);
    expect((await replayAttempts.handle(attemptRequestTwo)).payload).toMatchObject({
      status: 'accepted',
      error: null,
      syncId: 2,
    });
    expect(second.core.journalSeq).toBe(3);
    expect(second.core.conceptView('a')).toMatchObject({ attemptCount: 1 });
    replayHandler.close();
    replayAttempts.close();
    await second.core.close();
  });

  test('rejects exportBackup before initialization and after close', async () => {
    const dataDir = await tempDataDir();
    const destination = join(await tempDataDir(), 'backup');
    const core = new LearningCore({ dataDir, sequencer: new SyncSequencer(), snapshotEvery: 0 });
    await expect(core.exportBackup(destination)).rejects.toMatchObject({ code: 'unavailable' });
    await core.init();
    await core.close();
    await expect(core.exportBackup(destination)).rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('learning core program apply', () => {
  test('applies atomically with live updates, provenance, duplicate retry and unchanged reapply', async () => {
    const dataDir = await tempDataDir();
    let nowMs = t0;
    const { core, programTx } = await createCoreHarness(dataDir, { now: () => nowMs });
    const graphFrames: Array<
      SyncLiveFrame<SyncCollectionDelta<LearningConceptView, LearningGraphMeta>>
    > = [];
    const planFrames: Array<
      SyncLiveFrame<SyncCollectionDelta<LearningPlanItem, LearningPlanMeta>>
    > = [];
    core.graphBackend.subscribe({}, (frame) => graphFrames.push(frame));
    core.planBackend.subscribe({}, (frame) => planFrames.push(frame));
    await Promise.all([core.graphBackend.read({}), core.planBackend.read({})]);
    graphFrames.length = 0;
    planFrames.length = 0;

    acceptedSyncId(
      await core.commitGraphTransaction(
        graphRequest(1, {
          kind: 'upsertConcept',
          concept: { id: 'unlisted', title: 'Unlisted', topic: 'math' },
        }),
      ),
    );
    graphFrames.length = 0;
    planFrames.length = 0;

    const handler = routeHandler<LearningProgramIntent>(programTx);
    const request = programRequest(2, programDocument);
    const first = await handler.handle(request);
    if (first.payload.status !== 'accepted' || first.payload.syncId === null) {
      throw new Error('Expected accepted program transaction');
    }
    const syncId = first.payload.syncId;
    expect(first.payload).toMatchObject({ status: 'accepted', error: null });
    expect(graphFrames).toHaveLength(1);
    expect(planFrames).toHaveLength(1);
    expect(graphFrames[0]?.event.upserts.map((entry) => entry.value.id)).toEqual([
      'closures',
      'scope',
    ]);
    expect(graphFrames[0]?.event.upserts[0]?.value).toMatchObject({
      id: 'closures',
      prerequisites: ['scope'],
      unlocked: false,
    });

    const duplicate = await handler.handle(request);
    expect(duplicate.payload).toMatchObject({ status: 'accepted', syncId });
    expect(graphFrames).toHaveLength(1);
    expect(planFrames).toHaveLength(1);

    let records = await journalRecords(core.journalPath);
    expect(records).toHaveLength(2);
    const payload = records[1]?.events as Array<Record<string, unknown>>;
    expect(payload).toEqual([
      {
        type: 'program.applied',
        payload: {
          program: 'frontend-interview',
          digest: programDocumentDigest({
            schemaVersion: 1,
            program: 'frontend-interview',
            concepts: [
              { id: 'scope', title: 'Lexical scope', topic: 'javascript', prerequisites: [] },
              {
                id: 'closures',
                title: 'Closures',
                topic: 'general',
                prerequisites: ['scope'],
              },
            ],
          }),
          concepts: [
            { id: 'scope', title: 'Lexical scope', topic: 'javascript', prerequisites: [] },
            {
              id: 'closures',
              title: 'Closures',
              topic: 'general',
              prerequisites: ['scope'],
            },
          ],
        },
      },
    ]);
    const viewsBeforeReapply = core.conceptViews();
    nowMs = t0 + 5000;
    const unchanged = await core.commitProgramTransaction(programRequest(3, programDocument));
    const unchangedSyncId = acceptedSyncId(unchanged);
    expect(unchangedSyncId).toBe(syncId + 1);
    expect(core.conceptViews()).toEqual(viewsBeforeReapply);
    records = await journalRecords(core.journalPath);
    expect(records).toHaveLength(3);
    expect(records[2]).toMatchObject({
      outcome: 'accepted',
      events: [{ type: 'program.applied', payload: { program: 'frontend-interview' } }],
    });

    const invalid = await handler.handle(
      programRequest(4, {
        schemaVersion: 1,
        program: 'cycle',
        concepts: [
          { id: 'a', title: 'A', prerequisites: ['b'] },
          { id: 'b', title: 'B', prerequisites: ['a'] },
        ],
      }),
    );
    expect(invalid.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'learning.prerequisite_cycle' },
    });
    const viewsAfterRefusal = core.conceptViews();
    expect(viewsAfterRefusal.map((view) => view.id)).toEqual(['closures', 'scope', 'unlisted']);
    expect(core.conceptView('a')).toBeNull();
    expect(core.conceptView('b')).toBeNull();
    records = await journalRecords(core.journalPath);
    expect(records).toHaveLength(4);
    expect(records[3]).toMatchObject({
      outcome: 'refused',
      events: [],
      error: { code: 'conflict', domainCode: 'learning.prerequisite_cycle' },
    });

    const evidence = await core.commitAttemptsIntent({
      kind: 'recordAttempt',
      attempt: { conceptId: 'scope', mode: 'diagnostic', outcome: 'correct' },
    });
    acceptedSyncId(evidence);
    const updatedDocument: ProgramDocumentInput = {
      ...programDocument,
      concepts: [
        { id: 'scope', title: 'Scope updated', topic: 'javascript', prerequisites: [] },
        { id: 'closures', title: 'Closures', prerequisites: ['scope'] },
      ],
    };
    acceptedSyncId(await core.commitProgramTransaction(programRequest(6, updatedDocument)));
    expect(core.conceptView('scope')).toMatchObject({
      title: 'Scope updated',
      mastery: 'mastered',
      attemptCount: 1,
    });
    expect(core.conceptView('unlisted')).toMatchObject({ title: 'Unlisted', topic: 'math' });
    expect(core.conceptView('unlisted')?.attemptCount).toBe(0);
    handler.close();
    await core.close();
  });

  test('replays program provenance through snapshot tail restart and backup restore', async () => {
    const dataDir = await tempDataDir();
    const destination = join(await tempDataDir(), 'backup');
    const restoreDir = await tempDataDir();
    const first = await createCoreHarness(dataDir, { now: () => t0 });
    await first.core.commitProgramTransaction(programRequest(1, programDocument));
    await first.core.compact();
    const changedDocument: ProgramDocumentInput = {
      schemaVersion: 1,
      program: 'frontend-interview',
      concepts: [
        { id: 'scope', title: 'Lexical scope', topic: 'javascript', prerequisites: [] },
        { id: 'closures', title: 'Closures updated', prerequisites: ['scope'] },
        { id: 'hoisting', title: 'Hoisting', prerequisites: ['scope'] },
      ],
    };
    await first.core.commitProgramTransaction(programRequest(2, changedDocument));
    const expectedViews = first.core.conceptViews();
    const expectedPlan = first.core.plan().items;
    await first.core.exportBackup(destination);
    await first.core.close();

    const snapshot = await new LearningJournal({ dataDir }).load();
    expect(snapshot.snapshot?.journalSeq).toBe(1);
    expect(
      snapshot.entries.filter(
        (entry) => entry.outcome === 'accepted' && entry.events[0]?.type === 'program.applied',
      ),
    ).toHaveLength(2);

    const restarted = await createCoreHarness(dataDir, { now: () => t0 });
    expect(restarted.core.conceptViews()).toEqual(expectedViews);
    expect(restarted.core.plan().items).toEqual(expectedPlan);
    await restarted.core.close();

    const restored = await restoreLearningBackup({ source: destination, dataDir: restoreDir });
    expect(restored).toMatchObject({ commitSeq: 2, snapshotSeq: 2, maxSyncId: 2 });
    const restoredCore = await createCoreHarness(restoreDir, { now: () => t0 });
    expect(restoredCore.core.conceptViews()).toEqual(expectedViews);
    const restoredJournal = await new LearningJournal({ dataDir: restoreDir }).load();
    const provenanceEvents = restoredJournal.events.filter(
      (event) => event.type === 'program.applied',
    );
    expect(provenanceEvents).toHaveLength(2);
    expect(provenanceEvents[0]).toMatchObject({
      schemaVersion: 1,
      seq: 1,
      recordedAt: iso(t0),
      type: 'program.applied',
      payload: { program: 'frontend-interview' },
    });
    expect(
      provenanceEvents[1]?.type === 'program.applied' ? provenanceEvents[1].payload.concepts : [],
    ).toContainEqual({
      id: 'hoisting',
      title: 'Hoisting',
      topic: 'general',
      prerequisites: ['scope'],
    });
    await restoredCore.core.close();
  });
});

test('reviewed program apply enforces its reviewed graph fingerprint inside the writer', async () => {
  const dataDir = await tempDataDir();
  const { core } = await createCoreHarness(dataDir, { now: () => t0 });
  try {
    await core.commitGraphIntent({
      kind: 'upsertConcept',
      concept: { id: 'scope', title: 'Lexical scope', topic: 'javascript' },
    });
    const document = {
      schemaVersion: 1 as const,
      program: 'frontend-interview',
      concepts: [
        { id: 'scope', title: 'Lexical scope', topic: 'javascript', prerequisites: [] },
        { id: 'closures', title: 'Closures', topic: 'javascript', prerequisites: ['scope'] },
      ],
    };
    const parsed = validateProgramDocument(document);
    if (!parsed.ok) throw new Error('Expected valid program document');
    const normalized: ProgramDocument = parsed.document;
    const reviewedFingerprint = core.programReviewFingerprint(normalized);
    const accepted = await core.commitReviewedProgramIntent(
      { kind: 'applyProgram', document },
      reviewedFingerprint,
    );
    expect(acceptedSyncId(accepted)).toBeGreaterThan(0);
    expect(core.conceptView('closures')).toMatchObject({ title: 'Closures' });

    const reviewedAgain = core.programReviewFingerprint(normalized);
    const changedDocument = {
      ...document,
      concepts: [
        { id: 'scope', title: 'Scope updated', topic: 'javascript', prerequisites: [] },
        { id: 'closures', title: 'Closures', topic: 'javascript', prerequisites: ['scope'] },
      ],
    };
    const changedParsed = validateProgramDocument(changedDocument);
    if (!changedParsed.ok) throw new Error('Expected valid changed document');
    const changedFingerprint = core.programReviewFingerprint(changedParsed.document);
    expect(changedFingerprint).not.toBe(reviewedAgain);

    await core.commitGraphIntent({
      kind: 'upsertConcept',
      concept: { id: 'scope', title: 'Edited manually', topic: 'javascript' },
    });
    const beforeSeq = core.journalSeq;
    const refused = await core.commitReviewedProgramIntent(
      { kind: 'applyProgram', document: changedDocument },
      changedFingerprint,
    );
    expect(rejectedError(refused)).toMatchObject({
      code: 'conflict',
      domainCode: 'learning.program_drift',
    });
    expect(core.journalSeq).toBe(beforeSeq);
    expect(core.conceptView('scope')?.title).toBe('Edited manually');
    expect(core.conceptView('closures')?.title).toBe('Closures');

    const invalid = await core.commitReviewedProgramIntent(
      { kind: 'applyProgram', document: changedDocument },
      'not-a-fingerprint',
    );
    expect(rejectedError(invalid)).toMatchObject({ code: 'invalid_request' });
  } finally {
    await core.close();
  }
});
