import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, test } from 'vitest';
import {
  learningAttemptsTransaction,
  learningGraphTransaction,
  type AttemptInput,
  type LearningConceptView,
  type LearningGraphIntent,
  type LearningJournalRecord,
} from '@ophinion/protocol/learning/descriptor';
import type {
  SyncCursor,
  SyncErrorEnvelope,
  SyncPageRequest,
  SyncTransactionRequest,
  SyncTransactionResponse,
} from '@ophinion/protocol/sync/descriptor';
import type { RegisterTransactionOptions } from '../runtime/routes.js';
import {
  createSyncTransactionCoordinator,
  SyncSequencer,
  type SyncBackend,
  type SyncReadResult,
  type SyncTransactionCoordinator,
  type SyncTransactionHandler,
} from '../sync/index.js';
import {
  exportLearningBackupFromStore,
  restoreLearningBackup,
  type LearningBackupManifest,
} from './backup.js';
import { LearningCore, type LearningCoreOptions } from './core.js';
import {
  LEARNING_JOURNAL_SCHEMA_VERSION,
  LearningJournal,
  lookupLearningReceipt,
  validateLearningJournal,
  type LearningJournalEntry,
  type LearningJournalLoadResult,
} from './journal.js';
import { replayEvents, serializeState } from './model.js';
import type { LearningRegistrar } from './projections.js';

const t0 = Date.parse('2026-01-01T00:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

const dirs: string[] = [];
async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function tickingClock(start = t0, step = 1000): () => number {
  let current = start;
  return () => {
    const value = current;
    current += step;
    return value;
  };
}

async function withWatchdog<T>(
  label: string,
  timeoutMs: number,
  run: (mark: (phase: string) => void) => Promise<T>,
): Promise<T> {
  let phase = 'start';
  let rejectDeadline!: (reason?: unknown) => void;
  const deadline = new Promise<never>((_, reject) => {
    rejectDeadline = reject;
  });
  const timer = setTimeout(() => {
    rejectDeadline(new Error(`${label} exceeded ${timeoutMs}ms during: ${phase}`));
  }, timeoutMs);
  timer.unref();
  try {
    return await Promise.race([
      run((next) => {
        phase = next;
      }),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

class FakeRegistrar implements LearningRegistrar {
  readonly transactions: Array<RegisterTransactionOptions<unknown, unknown>> = [];

  registerResource(): void {}

  registerTransaction<TArgs, TIntent>(options: RegisterTransactionOptions<TArgs, TIntent>): void {
    this.transactions.push(options as unknown as RegisterTransactionOptions<unknown, unknown>);
  }
}

function registrationFor<TIntent>(
  registrar: FakeRegistrar,
  transaction: unknown,
): RegisterTransactionOptions<Record<never, never>, TIntent> {
  const found = registrar.transactions.find((entry) => entry.transaction === transaction);
  if (!found) throw new Error('Learning transaction was not registered');
  return found as unknown as RegisterTransactionOptions<Record<never, never>, TIntent>;
}

type AttemptsIntent = { kind: 'recordAttempt'; attempt: AttemptInput };
type GraphRequest = SyncTransactionRequest<Record<never, never>, LearningGraphIntent>;
type AttemptsRequest = SyncTransactionRequest<Record<never, never>, AttemptsIntent>;

function createRouteHandler<TIntent>(
  coordinator: SyncTransactionCoordinator,
  registration: RegisterTransactionOptions<Record<never, never>, TIntent>,
): SyncTransactionHandler<Record<never, never>, TIntent> {
  return coordinator.createHandler<Record<never, never>, TIntent>({
    transaction: registration.transaction,
    authorize: () => undefined,
    commit: (request, context) => registration.commit(request, context),
    ...(registration.resolveReceipt ? { resolveReceipt: registration.resolveReceipt } : {}),
    ...(registration.isSessionRetired ? { isSessionRetired: registration.isSessionRetired } : {}),
  });
}

interface Harness {
  core: LearningCore;
  graphHandler: SyncTransactionHandler<Record<never, never>, LearningGraphIntent>;
  attemptsHandler: SyncTransactionHandler<Record<never, never>, AttemptsIntent>;
  close(): Promise<void>;
}

async function openHarness(
  dataDir: string,
  now: () => number,
  options: Partial<LearningCoreOptions> = {},
): Promise<Harness> {
  let attemptCounter = 0;
  const core = new LearningCore({
    dataDir,
    sequencer: new SyncSequencer(),
    now,
    snapshotEvery: 0,
    idFactory: () => `attempt-${++attemptCounter}`,
    onError: () => {},
    ...options,
  });
  const coordinator = createSyncTransactionCoordinator();
  try {
    await core.init();
    const registrar = new FakeRegistrar();
    core.register(registrar);
    const graphHandler = createRouteHandler(
      coordinator,
      registrationFor(registrar, learningGraphTransaction),
    );
    const attemptsHandler = createRouteHandler(
      coordinator,
      registrationFor(registrar, learningAttemptsTransaction),
    );
    return {
      core,
      graphHandler,
      attemptsHandler,
      close: async () => {
        graphHandler.close();
        attemptsHandler.close();
        coordinator.close();
        await core.close();
      },
    };
  } catch (error) {
    coordinator.close();
    await core.close().catch(() => undefined);
    throw error;
  }
}

function graphRequest(
  clientId: string,
  transactionId: number,
  intent: LearningGraphIntent,
): GraphRequest {
  return {
    requestId: `req-${clientId}-${transactionId}`,
    clientId,
    transactionId,
    args: {},
    intent,
  };
}

function attemptsRequest(
  clientId: string,
  transactionId: number,
  attempt: AttemptInput,
): AttemptsRequest {
  return {
    requestId: `req-${clientId}-${transactionId}`,
    clientId,
    transactionId,
    args: {},
    intent: { kind: 'recordAttempt', attempt },
  };
}

async function sendGraph(
  harness: Harness,
  request: GraphRequest,
): Promise<SyncTransactionResponse> {
  return (await harness.graphHandler.handle(request)).payload;
}

async function sendAttempts(
  harness: Harness,
  request: AttemptsRequest,
): Promise<SyncTransactionResponse> {
  return (await harness.attemptsHandler.handle(request)).payload;
}

function expectAccepted(response: SyncTransactionResponse): number {
  expect(response).toMatchObject({ status: 'accepted', error: null });
  if (response.status !== 'accepted' || response.syncId === null) {
    throw new Error(`Expected accepted response, got ${response.status}`);
  }
  return response.syncId;
}

function expectRejected(response: SyncTransactionResponse): SyncErrorEnvelope {
  expect(response).toMatchObject({ status: 'rejected', syncId: null });
  if (response.error === null) throw new Error('Expected a structured rejection error');
  return response.error;
}

async function snapshotCursor<TArgs, TSnapshot, TDelta, TLive, TPage extends SyncPageRequest>(
  backend: SyncBackend<TArgs, TSnapshot, TDelta, TLive, TPage>,
  args: TArgs,
): Promise<{ cursor: SyncCursor; result: SyncReadResult<TSnapshot, TDelta> }> {
  const result = await backend.read(args);
  if (result.mode !== 'snapshot') throw new Error(`Expected snapshot, got ${result.mode}`);
  return { cursor: { epoch: result.epoch, afterSyncId: result.headSyncId }, result };
}

function entryAt(loaded: LearningJournalLoadResult, seq: number): LearningJournalEntry {
  const entry = loaded.entries.find((candidate) => candidate.seq === seq);
  if (!entry) throw new Error(`Missing journal entry ${seq}`);
  return entry;
}

function parsedLine(line: string): Record<string, unknown> {
  const value: unknown = JSON.parse(line);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Expected a journal record object');
  }
  return value as Record<string, unknown>;
}

interface RestoreScenario {
  source: string;
  backupDir: string;
  manifest: LearningBackupManifest;
  cutoffLoaded: LearningJournalLoadResult;
  cutoffViews: LearningConceptView[];
  cutoffJournalRaw: string;
  cutoffGraphCursor: SyncCursor;
  cutoffPlanCursor: SyncCursor;
  firstRequest: GraphRequest;
  secondRequest: AttemptsRequest;
  thirdRequest: GraphRequest;
  firstSyncId: number;
  secondSyncId: number;
  refusal: SyncErrorEnvelope;
  postCutoffRequest: GraphRequest;
}

async function buildRestoreScenario(): Promise<RestoreScenario> {
  const source = await tempDir('ophinion-recovery-restore-src-');
  const backupDir = join(await tempDir('ophinion-recovery-backup-holder-'), 'backup');
  const harness = await openHarness(source, tickingClock());
  try {
    const firstRequest = graphRequest('client-a:v2', 1, {
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Alpha' },
    });
    const secondRequest = attemptsRequest('client-a:v2', 2, {
      conceptId: 'a',
      mode: 'recall',
      outcome: 'correct',
    });
    const thirdRequest = graphRequest('client-a:v2', 3, {
      kind: 'removeConcept',
      conceptId: 'missing',
    });
    const firstSyncId = expectAccepted(await sendGraph(harness, firstRequest));
    expect(firstSyncId).toBe(1);
    await harness.core.compact();
    const secondSyncId = expectAccepted(await sendAttempts(harness, secondRequest));
    expect(secondSyncId).toBe(2);
    const refusal = expectRejected(await sendGraph(harness, thirdRequest));
    expect(refusal.domainCode).toBe('learning.concept_missing');

    await harness.core.flush();
    const manifest = await exportLearningBackupFromStore({
      dataDir: source,
      destination: backupDir,
      exportedAt: iso(t0 + 100_000),
      label: 'cutoff-snapshot-tail',
    });
    const cutoffLoaded = await validateLearningJournal(source);
    const cutoffViews = harness.core.conceptViews();
    const cutoffJournalRaw = await readFile(join(source, 'learning', 'journal.jsonl'), 'utf8');
    const cutoffGraphCursor = (await snapshotCursor(harness.core.graphBackend, {})).cursor;
    const cutoffPlanCursor = (await snapshotCursor(harness.core.planBackend, {})).cursor;
    expect(manifest).toMatchObject({ commitSeq: 3, snapshotSeq: 1, maxSyncId: 2 });
    expect(manifest.commitSeq).toBe(cutoffLoaded.lastSeq);
    expect(manifest.snapshotSeq).toBe(cutoffLoaded.snapshot?.journalSeq);
    expect(manifest.maxSyncId).toBe(cutoffLoaded.maxSyncId);

    const postCutoffRequest = graphRequest('client-a:v2', 10, {
      kind: 'upsertConcept',
      concept: { id: 'b', title: 'Beta' },
    });
    expect(expectAccepted(await sendGraph(harness, postCutoffRequest))).toBe(3);
    expect(
      expectAccepted(
        await sendAttempts(
          harness,
          attemptsRequest('client-a:v2', 11, {
            conceptId: 'b',
            mode: 'recall',
            outcome: 'correct',
          }),
        ),
      ),
    ).toBe(4);
    expect(harness.core.journalSeq).toBe(5);
    expect(harness.core.conceptView('b')?.title).toBe('Beta');

    return {
      source,
      backupDir,
      manifest,
      cutoffLoaded,
      cutoffViews,
      cutoffJournalRaw,
      cutoffGraphCursor,
      cutoffPlanCursor,
      firstRequest,
      secondRequest,
      thirdRequest,
      firstSyncId,
      secondSyncId,
      refusal,
      postCutoffRequest,
    };
  } finally {
    await harness.close();
  }
}

describe('learning backup restore and migration rollback recovery', () => {
  test(
    'restores a clean root at the cutoff with receipt replay and a stale cursor reset',
    { timeout: 20_000 },
    async () => {
      await withWatchdog('backup restore recovery', 15_000, async (mark) => {
        mark('build source backup and post-cutoff history');
        const scenario = await buildRestoreScenario();
        await rm(scenario.source, { recursive: true, force: true });

        mark('restore backup into clean root');
        const target = join(await tempDir('ophinion-recovery-restore-target-'), 'fresh-data');
        const restoreStarted = performance.now();
        const restored = await restoreLearningBackup({
          source: scenario.backupDir,
          dataDir: target,
        });
        const restoreDurationMs = performance.now() - restoreStarted;
        console.info(
          `[learning-recovery] restore cutoffSeq=${restored.commitSeq} snapshotSeq=${restored.snapshotSeq} maxSyncId=${restored.maxSyncId} durationMs=${restoreDurationMs.toFixed(1)}`,
        );

        expect(restored).toMatchObject({
          manifest: scenario.manifest,
          commitSeq: scenario.manifest.commitSeq,
          snapshotSeq: scenario.manifest.snapshotSeq,
          maxSyncId: scenario.manifest.maxSyncId,
          lastSeq: scenario.cutoffLoaded.lastSeq,
          cursorResetRequired: true,
        });
        expect(await readFile(join(target, 'learning', 'journal.jsonl'), 'utf8')).toBe(
          scenario.cutoffJournalRaw,
        );
        expect((await readdir(target)).filter((name) => name.startsWith('.restore-'))).toEqual([]);

        mark('compare restored cutoff and replay evidence');
        const restoredLoaded = await validateLearningJournal(target);
        expect(restoredLoaded.lastSeq).toBe(scenario.cutoffLoaded.lastSeq);
        expect(restoredLoaded.maxSyncId).toBe(scenario.cutoffLoaded.maxSyncId);
        expect(restoredLoaded.entries).toEqual(scenario.cutoffLoaded.entries);
        expect(restoredLoaded.events).toEqual(scenario.cutoffLoaded.events);
        expect(restoredLoaded.snapshot).toEqual(scenario.cutoffLoaded.snapshot);

        const acceptedFirst = entryAt(scenario.cutoffLoaded, 1);
        const acceptedSecond = entryAt(scenario.cutoffLoaded, 2);
        const refusedThird = entryAt(scenario.cutoffLoaded, 3);
        expect(acceptedFirst.outcome).toBe('accepted');
        expect(acceptedSecond.outcome).toBe('accepted');
        expect(refusedThird.outcome).toBe('refused');
        await expect(
          lookupLearningReceipt(target, { clientId: 'client-a:v2', transactionId: 1 }),
        ).resolves.toEqual({ status: 'accepted', record: acceptedFirst });
        await expect(
          lookupLearningReceipt(target, { clientId: 'client-a:v2', transactionId: 2 }),
        ).resolves.toEqual({ status: 'accepted', record: acceptedSecond });
        await expect(
          lookupLearningReceipt(target, { clientId: 'client-a:v2', transactionId: 3 }),
        ).resolves.toEqual({ status: 'refused', record: refusedThird });
        await expect(
          lookupLearningReceipt(target, { clientId: 'client-a:v2', transactionId: 10 }),
        ).resolves.toEqual({ status: 'missing' });
        await expect(
          lookupLearningReceipt(target, { clientId: 'client-a:v2', transactionId: 11 }),
        ).resolves.toEqual({ status: 'missing' });
        expect(
          restoredLoaded.events.some(
            (event) => event.type === 'concept.upserted' && event.payload.concept.id === 'b',
          ),
        ).toBe(false);

        const restoredHarness = await openHarness(target, tickingClock(t0 + 50_000));
        try {
          mark('replay cutoff receipts through the sync handler');
          expect(restoredHarness.core.journalSeq).toBe(scenario.cutoffLoaded.lastSeq);
          expect(restoredHarness.core.committedSyncId).toBe(scenario.cutoffLoaded.maxSyncId);
          expect(restoredHarness.core.conceptViews()).toEqual(scenario.cutoffViews);
          expect(restoredHarness.core.conceptView('b')).toBeNull();

          const restoredJournalPath = join(target, 'learning', 'journal.jsonl');
          const beforeReplay = await readFile(restoredJournalPath, 'utf8');
          expect(expectAccepted(await sendGraph(restoredHarness, scenario.firstRequest))).toBe(
            scenario.firstSyncId,
          );
          expect(expectAccepted(await sendAttempts(restoredHarness, scenario.secondRequest))).toBe(
            scenario.secondSyncId,
          );
          expect(expectRejected(await sendGraph(restoredHarness, scenario.thirdRequest))).toEqual(
            scenario.refusal,
          );
          const changedRequest = graphRequest('client-a:v2', 1, {
            kind: 'upsertConcept',
            concept: { id: 'a', title: 'Changed' },
          });
          expect(expectRejected(await sendGraph(restoredHarness, changedRequest))).toMatchObject({
            code: 'conflict',
            domainCode: 'sync.transaction_conflict',
          });
          expect(restoredHarness.core.journalSeq).toBe(scenario.cutoffLoaded.lastSeq);
          expect(await readFile(restoredJournalPath, 'utf8')).toBe(beforeReplay);
          expect(restoredHarness.core.conceptView('a')?.title).toBe('Alpha');

          mark('verify stale cursors force a full snapshot reset');
          const staleGraph = await restoredHarness.core.graphBackend.read(
            {},
            scenario.cutoffGraphCursor,
          );
          expect(staleGraph).toMatchObject({
            mode: 'snapshot',
            reason: 'epoch_changed',
            headSyncId: scenario.cutoffLoaded.maxSyncId,
          });
          expect(staleGraph.epoch).not.toBe(scenario.cutoffGraphCursor.epoch);
          if (staleGraph.mode !== 'snapshot') throw new Error('Expected graph snapshot reset');
          expect(staleGraph.snapshot.items.map((entry) => entry.value.id)).toEqual(['a']);
          const stalePlan = await restoredHarness.core.planBackend.read(
            {},
            scenario.cutoffPlanCursor,
          );
          expect(stalePlan).toMatchObject({
            mode: 'snapshot',
            reason: 'epoch_changed',
            headSyncId: scenario.cutoffLoaded.maxSyncId,
          });
          expect(stalePlan.epoch).not.toBe(scenario.cutoffPlanCursor.epoch);

          mark('apply a post-cutoff identity freshly after restore');
          const restoredGraphCursor = (await snapshotCursor(restoredHarness.core.graphBackend, {}))
            .cursor;
          const postCutoffSyncId = expectAccepted(
            await sendGraph(restoredHarness, scenario.postCutoffRequest),
          );
          expect(postCutoffSyncId).toBe(scenario.cutoffLoaded.maxSyncId + 1);
          expect(restoredHarness.core.journalSeq).toBe(scenario.cutoffLoaded.lastSeq + 1);
          expect(restoredHarness.core.conceptView('b')?.title).toBe('Beta');
          const changes = await restoredHarness.core.graphBackend.read({}, restoredGraphCursor);
          expect(changes).toMatchObject({ mode: 'changes', headSyncId: postCutoffSyncId });
          if (changes.mode !== 'changes') throw new Error('Expected incremental graph changes');
          expect(changes.delta.upserts.map((entry) => entry.value.id)).toContain('b');
          await expect(
            lookupLearningReceipt(target, { clientId: 'client-a:v2', transactionId: 10 }),
          ).resolves.toMatchObject({
            status: 'accepted',
            record: { seq: 4, syncId: postCutoffSyncId },
          });
        } finally {
          await restoredHarness.close();
        }
      });
    },
  );

  test(
    'rolls back an interrupted v1 migration to the previous format with cutoff evidence',
    { timeout: 20_000 },
    async () => {
      await withWatchdog('v1 migration rollback recovery', 15_000, async (mark) => {
        mark('write legacy v1 store and take pre-migration backup');
        const legacySource = await tempDir('ophinion-recovery-v1-source-');
        const legacyEvents: LearningJournalRecord[] = [
          {
            schemaVersion: 1,
            seq: 1,
            type: 'concept.upserted',
            payload: { concept: { id: 'legacy', title: 'Legacy', topic: 'history' } },
            recordedAt: iso(t0),
          },
          {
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
          },
        ];
        const legacyLines = legacyEvents.map((event) => JSON.stringify(event));
        const legacyJournalRaw = `${legacyLines.join('\n')}\n`;
        const legacySnapshotRaw = JSON.stringify({
          schemaVersion: 1,
          journalSeq: 1,
          state: serializeState(replayEvents(legacyEvents.slice(0, 1))),
        });
        const legacyDir = join(legacySource, 'learning');
        await mkdir(legacyDir, { recursive: true });
        await writeFile(join(legacyDir, 'journal.jsonl'), legacyJournalRaw, 'utf8');
        await writeFile(join(legacyDir, 'snapshot.json'), legacySnapshotRaw, 'utf8');

        const legacyJournal = new LearningJournal({
          dataDir: legacySource,
          now: () => t0 + 2000,
          onError: () => {},
        });
        const initialLoad = await legacyJournal.load().finally(() => legacyJournal.close());
        expect(initialLoad.migratedFromV1).toBe(true);
        expect(initialLoad.requiresVersionedSession).toBe(true);
        expect(initialLoad.lastSeq).toBe(2);
        expect(initialLoad.maxSyncId).toBe(0);
        expect(initialLoad.snapshot?.journalSeq).toBe(1);
        expect(initialLoad.preUpgradeBackup).not.toBeNull();
        const preUpgradeDir = join(legacyDir, 'pre-upgrade', 'v1');
        expect(await readFile(join(preUpgradeDir, 'journal.jsonl'), 'utf8')).toBe(legacyJournalRaw);
        expect(await readFile(join(preUpgradeDir, 'snapshot.json'), 'utf8')).toBe(
          legacySnapshotRaw,
        );

        const preMigrationDir = join(
          await tempDir('ophinion-recovery-premigration-holder-'),
          'pre-migration',
        );
        const manifest = await exportLearningBackupFromStore({
          dataDir: legacySource,
          destination: preMigrationDir,
          exportedAt: iso(t0 + 5000),
          label: 'pre-migration-v1',
        });
        expect(manifest).toMatchObject({
          schemaVersion: LEARNING_JOURNAL_SCHEMA_VERSION,
          commitSeq: initialLoad.lastSeq,
          snapshotSeq: initialLoad.snapshot?.journalSeq,
          maxSyncId: initialLoad.maxSyncId,
          label: 'pre-migration-v1',
        });

        mark('run a forward migration and leave a torn crash tail');
        const migration = await openHarness(legacySource, () => t0 + 3000);
        let legacyViews: LearningConceptView[];
        let staleGraphCursor: SyncCursor;
        let stalePlanCursor: SyncCursor;
        try {
          legacyViews = migration.core.conceptViews();
          expect(migration.core.requiresVersionedSession).toBe(true);
          expect(migration.core.conceptView('legacy')).toMatchObject({
            attemptCount: 1,
            mastery: 'reviewing',
          });
          expect(
            expectAccepted(
              await sendGraph(
                migration,
                graphRequest('migration:v2', 1, {
                  kind: 'upsertConcept',
                  concept: { id: 'migrated', title: 'Migrated' },
                }),
              ),
            ),
          ).toBe(1);
          expect(migration.core.journalSeq).toBe(3);
          expect(migration.core.conceptView('migrated')?.title).toBe('Migrated');
          staleGraphCursor = (await snapshotCursor(migration.core.graphBackend, {})).cursor;
          stalePlanCursor = (await snapshotCursor(migration.core.planBackend, {})).cursor;
        } finally {
          await migration.close();
        }
        const migratedJournal = await readFile(join(legacyDir, 'journal.jsonl'), 'utf8');
        expect(migratedJournal.startsWith(legacyJournalRaw)).toBe(true);
        await writeFile(
          join(legacyDir, 'journal.jsonl'),
          `${migratedJournal}{"schemaVersion":2,"seq":4,"outcome":"accepted"`,
          'utf8',
        );
        await writeFile(join(legacyDir, 'snapshot.json'), '{"schemaVersion":2,', 'utf8');
        await expect(validateLearningJournal(legacySource)).rejects.toMatchObject({
          name: 'LearningJournalError',
          code: 'malformed',
        });
        expect(await readFile(join(preMigrationDir, 'learning', 'journal.jsonl'), 'utf8')).toBe(
          legacyJournalRaw,
        );

        mark('restore the pre-migration backup into a clean root');
        const rollbackTarget = join(
          await tempDir('ophinion-recovery-rollback-target-'),
          'rollback-data',
        );
        const restoreStarted = performance.now();
        const restored = await restoreLearningBackup({
          source: preMigrationDir,
          dataDir: rollbackTarget,
        });
        const restoreDurationMs = performance.now() - restoreStarted;
        console.info(
          `[learning-recovery] rollback cutoffSeq=${restored.commitSeq} snapshotSeq=${restored.snapshotSeq} maxSyncId=${restored.maxSyncId} durationMs=${restoreDurationMs.toFixed(1)}`,
        );
        expect(restored).toMatchObject({
          manifest,
          commitSeq: initialLoad.lastSeq,
          snapshotSeq: initialLoad.snapshot?.journalSeq,
          maxSyncId: initialLoad.maxSyncId,
          lastSeq: initialLoad.lastSeq,
          cursorResetRequired: true,
        });
        expect(await readFile(join(rollbackTarget, 'learning', 'journal.jsonl'), 'utf8')).toBe(
          legacyJournalRaw,
        );
        expect(
          await readFile(
            join(rollbackTarget, 'learning', 'pre-upgrade', 'v1', 'journal.jsonl'),
            'utf8',
          ),
        ).toBe(legacyJournalRaw);
        expect(
          await readFile(
            join(rollbackTarget, 'learning', 'pre-upgrade', 'v1', 'snapshot.json'),
            'utf8',
          ),
        ).toBe(legacySnapshotRaw);

        mark('compare rollback cutoff, journal replay and cursors');
        const restoredLoaded = await validateLearningJournal(rollbackTarget);
        expect(restoredLoaded.lastSeq).toBe(initialLoad.lastSeq);
        expect(restoredLoaded.maxSyncId).toBe(initialLoad.maxSyncId);
        expect(restoredLoaded.entries).toEqual(initialLoad.entries);
        expect(restoredLoaded.events).toEqual(initialLoad.events);
        expect(restoredLoaded.events.map((event) => event.recordedAt)).toEqual([
          iso(t0),
          iso(t0 + 1000),
        ]);
        expect(restoredLoaded.events.map((event) => event.type)).toEqual([
          'concept.upserted',
          'attempt.recorded',
        ]);
        expect(restoredLoaded.snapshot).toEqual(initialLoad.snapshot);

        const restoredHarness = await openHarness(rollbackTarget, () => t0 + 3000);
        try {
          expect(restoredHarness.core.journalSeq).toBe(initialLoad.lastSeq);
          expect(restoredHarness.core.committedSyncId).toBe(initialLoad.maxSyncId);
          expect(restoredHarness.core.requiresVersionedSession).toBe(true);
          expect(restoredHarness.core.conceptViews()).toEqual(legacyViews);
          expect(restoredHarness.core.conceptView('migrated')).toBeNull();

          const staleGraph = await restoredHarness.core.graphBackend.read({}, staleGraphCursor);
          expect(staleGraph).toMatchObject({
            mode: 'snapshot',
            reason: 'epoch_changed',
            headSyncId: initialLoad.maxSyncId,
          });
          expect(staleGraph.epoch).not.toBe(staleGraphCursor.epoch);
          if (staleGraph.mode !== 'snapshot') throw new Error('Expected graph snapshot reset');
          expect(staleGraph.snapshot.items.map((entry) => entry.value.id)).toEqual(['legacy']);
          const stalePlan = await restoredHarness.core.planBackend.read({}, stalePlanCursor);
          expect(stalePlan).toMatchObject({
            mode: 'snapshot',
            reason: 'epoch_changed',
            headSyncId: initialLoad.maxSyncId,
          });
          expect(stalePlan.epoch).not.toBe(stalePlanCursor.epoch);
          if (stalePlan.mode !== 'snapshot') throw new Error('Expected plan snapshot reset');
          expect(stalePlan.snapshot.items.map((entry) => entry.value.conceptId)).not.toContain(
            'migrated',
          );

          const restoredGraphCursor = (await snapshotCursor(restoredHarness.core.graphBackend, {}))
            .cursor;
          const oldSession = await sendGraph(
            restoredHarness,
            graphRequest('legacy-client', 1, {
              kind: 'upsertConcept',
              concept: { id: 'blocked', title: 'Blocked' },
            }),
          );
          expect(expectRejected(oldSession)).toMatchObject({
            code: 'conflict',
            domainCode: 'sync.transaction_expired',
          });
          expect(restoredHarness.core.journalSeq).toBe(2);

          const afterRequest = graphRequest('restored:v2', 1, {
            kind: 'upsertConcept',
            concept: { id: 'after-rollback', title: 'After rollback' },
          });
          const afterSyncId = expectAccepted(await sendGraph(restoredHarness, afterRequest));
          expect(afterSyncId).toBe(1);
          expect(restoredHarness.core.journalSeq).toBe(3);
          expect(restoredHarness.core.conceptView('migrated')).toBeNull();
          expect(restoredHarness.core.conceptView('after-rollback')?.title).toBe('After rollback');

          const journalPath = join(rollbackTarget, 'learning', 'journal.jsonl');
          const committedRaw = await readFile(journalPath, 'utf8');
          const lines = committedRaw.split('\n').filter((line) => line.length > 0);
          expect(lines.slice(0, 2)).toEqual(legacyLines);
          expect(lines).toHaveLength(3);
          expect(parsedLine(lines[2] ?? '')).toMatchObject({
            schemaVersion: LEARNING_JOURNAL_SCHEMA_VERSION,
            seq: 3,
            outcome: 'accepted',
            syncId: afterSyncId,
            receipt: { clientId: 'restored:v2', transactionId: 1 },
          });

          const replay = await sendGraph(restoredHarness, afterRequest);
          expect(expectAccepted(replay)).toBe(afterSyncId);
          expect(restoredHarness.core.journalSeq).toBe(3);
          expect(await readFile(journalPath, 'utf8')).toBe(committedRaw);
          const conflict = await sendGraph(
            restoredHarness,
            graphRequest('restored:v2', 1, {
              kind: 'upsertConcept',
              concept: { id: 'after-rollback', title: 'Changed' },
            }),
          );
          expect(expectRejected(conflict)).toMatchObject({
            code: 'conflict',
            domainCode: 'sync.transaction_conflict',
          });
          expect(await readFile(journalPath, 'utf8')).toBe(committedRaw);

          const changes = await restoredHarness.core.graphBackend.read({}, restoredGraphCursor);
          expect(changes).toMatchObject({ mode: 'changes', headSyncId: afterSyncId });
          if (changes.mode !== 'changes') throw new Error('Expected incremental graph changes');
          expect(changes.delta.upserts.map((entry) => entry.value.id)).toContain('after-rollback');
          const afterLoaded = await validateLearningJournal(rollbackTarget);
          const receipt = await lookupLearningReceipt(rollbackTarget, {
            clientId: 'restored:v2',
            transactionId: 1,
          });
          expect(receipt).toEqual({ status: 'accepted', record: entryAt(afterLoaded, 3) });
        } finally {
          await restoredHarness.close();
        }
      });
    },
  );
});
