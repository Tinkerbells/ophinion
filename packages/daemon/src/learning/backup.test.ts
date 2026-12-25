import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, test } from 'vitest';
import {
  learningAttemptsTransaction,
  learningGraphTransaction,
  type AttemptInput,
  type LearningGraphIntent,
} from '@ophinion/protocol/learning/descriptor';
import type { SyncTransactionRequest } from '@ophinion/protocol/sync/descriptor';
import type { RegisterTransactionOptions } from '../runtime/routes.js';
import {
  SyncDomainError,
  SyncSequencer,
  transactionBindingFingerprint,
  type SyncTransactionCommitContext,
  type SyncTransactionCommitResult,
} from '../sync/index.js';
import {
  LEARNING_BACKUP_STORE_DIR,
  LearningBackupError,
  exportLearningBackupFromStore,
  restoreLearningBackup,
  type LearningBackupManifest,
} from './backup.js';
import { LearningCore, type LearningCoreOptions } from './core.js';
import {
  LEARNING_JOURNAL_SCHEMA_VERSION,
  LEARNING_SNAPSHOT_SCHEMA_VERSION,
  LearningJournal,
  lookupLearningReceipt,
  validateLearningJournal,
} from './journal.js';
import type { LearningRegistrar } from './projections.js';

const t0 = Date.parse('2026-01-01T00:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

const dirs: string[] = [];
async function tempDir(prefix = 'ophinion-learning-backup-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function fakeRegistrar(
  transactions: Array<RegisterTransactionOptions<unknown, unknown>>,
): LearningRegistrar {
  return {
    registerResource: () => undefined,
    registerTransaction: (options) => {
      transactions.push(options as unknown as RegisterTransactionOptions<unknown, unknown>);
    },
  };
}

interface CoreHarness {
  core: LearningCore;
  graphTx: RegisterTransactionOptions<Record<never, never>, LearningGraphIntent>;
  attemptsTx: RegisterTransactionOptions<
    Record<never, never>,
    { kind: 'recordAttempt'; attempt: AttemptInput }
  >;
}

async function createCoreHarness(
  dataDir: string,
  now: () => number,
  options: Partial<LearningCoreOptions> = {},
): Promise<CoreHarness> {
  let attemptCounter = 0;
  const coreOptions: LearningCoreOptions = {
    dataDir,
    sequencer: new SyncSequencer(),
    now,
    snapshotEvery: 0,
    idFactory: () => `attempt-${++attemptCounter}`,
    onError: () => {},
    ...options,
  };
  const core = new LearningCore(coreOptions);
  await core.init();
  const transactions: Array<RegisterTransactionOptions<unknown, unknown>> = [];
  core.register(fakeRegistrar(transactions));
  const graphTx = transactions.find((entry) => entry.transaction === learningGraphTransaction);
  const attemptsTx = transactions.find(
    (entry) => entry.transaction === learningAttemptsTransaction,
  );
  if (!graphTx || !attemptsTx) throw new Error('Learning transactions were not registered');
  return {
    core,
    graphTx: graphTx as unknown as CoreHarness['graphTx'],
    attemptsTx: attemptsTx as unknown as CoreHarness['attemptsTx'],
  };
}

function graphRequest(
  clientId: string,
  transactionId: number,
  intent: LearningGraphIntent,
): SyncTransactionRequest<Record<never, never>, LearningGraphIntent> {
  return { requestId: `req-${transactionId}`, clientId, transactionId, args: {}, intent };
}

function attemptRequest(
  clientId: string,
  transactionId: number,
  attempt: AttemptInput,
): SyncTransactionRequest<Record<never, never>, { kind: 'recordAttempt'; attempt: AttemptInput }> {
  return {
    requestId: `req-${transactionId}`,
    clientId,
    transactionId,
    args: {},
    intent: { kind: 'recordAttempt', attempt },
  };
}

function contextFor(
  route: string,
  request: { clientId: string; transactionId: number; args: unknown; intent: unknown },
): SyncTransactionCommitContext {
  return {
    identity: { clientId: request.clientId, transactionId: request.transactionId },
    route,
    binding: transactionBindingFingerprint({
      route,
      baseSyncId: null,
      args: request.args,
      intent: request.intent,
    }),
  };
}

function acceptedSyncId(result: SyncTransactionCommitResult): number {
  expect(result.status).toBe('accepted');
  if (result.status !== 'accepted') throw new Error('Expected accepted transaction');
  return result.syncId;
}

function rejectedError(
  result: SyncTransactionCommitResult,
): SyncDomainError | { code: string; message: string } {
  expect(result.status).toBe('rejected');
  if (result.status !== 'rejected') throw new Error('Expected rejected transaction');
  return result.error;
}

async function commitGraph(
  harness: CoreHarness,
  clientId: string,
  transactionId: number,
  intent: LearningGraphIntent,
): Promise<SyncTransactionCommitResult> {
  const request = graphRequest(clientId, transactionId, intent);
  return harness.graphTx.commit(
    request,
    contextFor(learningGraphTransaction.responseType, request),
  );
}

async function commitAttempt(
  harness: CoreHarness,
  clientId: string,
  transactionId: number,
  attempt: AttemptInput,
): Promise<SyncTransactionCommitResult> {
  const request = attemptRequest(clientId, transactionId, attempt);
  return harness.attemptsTx.commit(
    request,
    contextFor(learningAttemptsTransaction.responseType, request),
  );
}

function tickingClock(start = t0, step = 1000): () => number {
  let current = start;
  return () => {
    const value = current;
    current += step;
    return value;
  };
}

async function rewriteManifest(
  backupDir: string,
  mutate: (manifest: Record<string, unknown>) => void,
): Promise<void> {
  const path = join(backupDir, 'manifest.json');
  const raw = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  mutate(raw);
  await writeFile(path, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
}

async function replaceBackupFile(
  backupDir: string,
  relativePath: string,
  transform: (content: string) => string,
): Promise<void> {
  const path = join(backupDir, LEARNING_BACKUP_STORE_DIR, ...relativePath.split('/'));
  const content = transform(await readFile(path, 'utf8'));
  const bytes = Buffer.from(content, 'utf8');
  await writeFile(path, bytes);
  const sha = createHash('sha256').update(bytes).digest('hex');
  await rewriteManifest(backupDir, (manifest) => {
    const files = manifest.files;
    if (!Array.isArray(files)) throw new Error('Expected manifest files');
    for (const entry of files) {
      if (
        typeof entry === 'object' &&
        entry !== null &&
        'path' in entry &&
        entry.path === relativePath
      ) {
        Object.assign(entry, { bytes: bytes.length, sha256: sha });
      }
    }
  });
}

async function existingStoreBytes(dataDir: string): Promise<string> {
  return readFile(join(dataDir, LEARNING_BACKUP_STORE_DIR, 'journal.jsonl'), 'utf8');
}

async function freshTarget(prefix: string): Promise<string> {
  return join(await tempDir(prefix), 'fresh-data');
}

async function assertNoRestoreArtifacts(dataDir: string): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(dataDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  expect(entries).toEqual([]);
}

async function assertRestoreRejects(
  backupDir: string,
  target: string,
  code: LearningBackupError['code'],
): Promise<void> {
  await expect(restoreLearningBackup({ source: backupDir, dataDir: target })).rejects.toMatchObject(
    { name: 'LearningBackupError', code },
  );
}

async function validBackup(): Promise<{
  backupDir: string;
  source: string;
  manifest: LearningBackupManifest;
}> {
  const source = await tempDir('ophinion-backup-src-');
  const harness = await createCoreHarness(source, tickingClock());
  acceptedSyncId(
    await commitGraph(harness, 'client-a:v2', 1, {
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Alpha' },
    }),
  );
  acceptedSyncId(
    await commitAttempt(harness, 'client-a:v2', 2, {
      conceptId: 'a',
      mode: 'recall',
      outcome: 'correct',
    }),
  );
  const backupDir = join(await tempDir('ophinion-backup-holder-'), 'backup');
  const manifest = await harness.core.exportBackup(backupDir);
  await harness.core.close();
  return { backupDir, source, manifest };
}

describe('learning backup export and clean restore', () => {
  test('restores snapshot plus journal tail into a fresh installation', async () => {
    const source = await tempDir('ophinion-backup-snapshot-');
    const clock = tickingClock();
    const harness = await createCoreHarness(source, clock);
    acceptedSyncId(
      await commitGraph(harness, 'client-a:v2', 1, {
        kind: 'upsertConcept',
        concept: { id: 'a', title: 'Alpha' },
      }),
    );
    acceptedSyncId(
      await commitGraph(harness, 'client-a:v2', 2, {
        kind: 'upsertConcept',
        concept: { id: 'b', title: 'Beta', topic: 'math' },
      }),
    );
    acceptedSyncId(
      await commitAttempt(harness, 'client-a:v2', 3, {
        conceptId: 'a',
        mode: 'recall',
        outcome: 'correct',
      }),
    );
    await harness.core.compact();
    acceptedSyncId(
      await commitGraph(harness, 'client-a:v2', 4, {
        kind: 'setPrerequisites',
        conceptId: 'b',
        prerequisites: ['a'],
      }),
    );
    acceptedSyncId(
      await commitAttempt(harness, 'client-a:v2', 5, {
        conceptId: 'a',
        mode: 'explain',
        outcome: 'partial',
        selfExplanation: 'because',
      }),
    );
    const expectedViews = harness.core.conceptViews();
    await harness.core.close();
    const sourceLoaded = await validateLearningJournal(source);
    const sourceAttempts = sourceLoaded.events.filter((event) => event.type === 'attempt.recorded');

    const backupDir = join(await tempDir('ophinion-backup-holder-'), 'backup');
    const manifest = await exportLearningBackupFromStore({
      dataDir: source,
      destination: backupDir,
      exportedAt: iso(t0 + 100_000),
      label: 'pre-migration',
    });
    expect(manifest).toMatchObject({
      commitSeq: 5,
      snapshotSeq: 3,
      schemaVersion: LEARNING_JOURNAL_SCHEMA_VERSION,
      label: 'pre-migration',
    });
    expect(manifest.maxSyncId).toBeGreaterThan(0);
    expect(manifest.files.map((file) => file.path)).toEqual(
      expect.arrayContaining(['journal.jsonl', 'snapshot.json']),
    );

    // Restore without the original working directory: only the backup survives.
    await rm(source, { recursive: true, force: true });
    const target = join(await tempDir('ophinion-backup-install-'), 'fresh-data');
    const restored = await restoreLearningBackup({ source: backupDir, dataDir: target });
    expect(restored).toMatchObject({
      commitSeq: 5,
      snapshotSeq: 3,
      maxSyncId: manifest.maxSyncId,
      lastSeq: 5,
      cursorResetRequired: true,
    });

    const loaded = await validateLearningJournal(target);
    expect(loaded.snapshot).toMatchObject({
      schemaVersion: LEARNING_SNAPSHOT_SCHEMA_VERSION,
      journalSeq: 3,
    });
    expect(loaded.snapshot?.maxSyncId).toBeLessThanOrEqual(manifest.maxSyncId);
    expect(loaded.lastSeq).toBe(5);
    expect(loaded.entries).toHaveLength(5);
    const attempts = loaded.events.filter((event) => event.type === 'attempt.recorded');
    expect(attempts).toHaveLength(2);
    expect(attempts.map((event) => event.recordedAt)).toEqual(
      sourceAttempts.map((event) => event.recordedAt),
    );
    expect(attempts.map((event) => event.seq)).toEqual([3, 5]);

    const reopened = new LearningCore({
      dataDir: target,
      sequencer: new SyncSequencer(),
      now: tickingClock(t0 + 10_000),
      snapshotEvery: 0,
      onError: () => {},
    });
    await reopened.init();
    expect(reopened.conceptViews()).toEqual(expectedViews);
    expect(reopened.conceptView('a')?.attemptCount).toBe(2);
    await reopened.close();
  });

  test('backups and restores an empty store', async () => {
    const source = await tempDir('ophinion-backup-empty-');
    const harness = await createCoreHarness(source, tickingClock());
    const backupDir = join(await tempDir('ophinion-backup-holder-'), 'backup');
    const manifest = await harness.core.exportBackup(backupDir);
    expect(manifest).toMatchObject({ commitSeq: 0, snapshotSeq: 0, maxSyncId: 0 });
    await harness.core.close();

    const target = join(await tempDir('ophinion-backup-install-'), 'fresh');
    const restored = await restoreLearningBackup({ source: backupDir, dataDir: target });
    expect(restored.commitSeq).toBe(0);
    const loaded = await validateLearningJournal(target);
    expect(loaded.lastSeq).toBe(0);
    expect(loaded.entries).toEqual([]);
    expect(loaded.snapshot).toMatchObject({ journalSeq: 0, maxSyncId: 0 });

    const reopened = await createCoreHarness(target, tickingClock());
    acceptedSyncId(
      await commitGraph(reopened, 'client-b:v2', 1, {
        kind: 'upsertConcept',
        concept: { id: 'new', title: 'New' },
      }),
    );
    expect(reopened.core.journalSeq).toBe(1);
    await reopened.core.close();
  });

  test('preserves accepted and refused outcomes across restore for duplicate replay', async () => {
    const source = await tempDir('ophinion-backup-receipts-');
    const harness = await createCoreHarness(source, tickingClock());
    const acceptedRequest = graphRequest('client-a:v2', 1, {
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Alpha' },
    });
    const acceptedSyncIdValue = acceptedSyncId(
      await harness.graphTx.commit(
        acceptedRequest,
        contextFor(learningGraphTransaction.responseType, acceptedRequest),
      ),
    );
    const attemptSyncIdValue = acceptedSyncId(
      await commitAttempt(harness, 'client-a:v2', 2, {
        conceptId: 'a',
        mode: 'recall',
        outcome: 'correct',
      }),
    );
    const refusedRequest = graphRequest('client-a:v2', 3, {
      kind: 'removeConcept',
      conceptId: 'missing',
    });
    const refused = await harness.graphTx.commit(
      refusedRequest,
      contextFor(learningGraphTransaction.responseType, refusedRequest),
    );
    const refusedError = rejectedError(refused);

    const backupDir = join(await tempDir('ophinion-backup-holder-'), 'backup');
    const manifest = await harness.core.exportBackup(backupDir);
    expect(manifest.commitSeq).toBe(3);
    await harness.core.close();

    const target = join(await tempDir('ophinion-backup-install-'), 'restored');
    await restoreLearningBackup({ source: backupDir, dataDir: target });

    const acceptedLookup = await lookupLearningReceipt(target, {
      clientId: 'client-a:v2',
      transactionId: 1,
    });
    if (acceptedLookup.status !== 'accepted') {
      throw new Error(`Expected accepted receipt, got ${acceptedLookup.status}`);
    }
    expect(acceptedLookup.record).toMatchObject({
      outcome: 'accepted',
      syncId: acceptedSyncIdValue,
      receipt: { clientId: 'client-a:v2', transactionId: 1 },
    });

    const refusedLookup = await lookupLearningReceipt(target, {
      clientId: 'client-a:v2',
      transactionId: 3,
    });
    if (refusedLookup.status !== 'refused') {
      throw new Error(`Expected refused receipt, got ${refusedLookup.status}`);
    }
    expect(refusedLookup.record).toMatchObject({ outcome: 'refused' });

    const restored = await createCoreHarness(target, tickingClock());
    const duplicate = await restored.graphTx.commit(
      acceptedRequest,
      contextFor(learningGraphTransaction.responseType, acceptedRequest),
    );
    expect(duplicate).toEqual({ status: 'accepted', syncId: acceptedSyncIdValue });
    expect(restored.core.journalSeq).toBe(3);

    const retryRefusal = await restored.graphTx.commit(
      refusedRequest,
      contextFor(learningGraphTransaction.responseType, refusedRequest),
    );
    expect(rejectedError(retryRefusal)).toMatchObject({
      code: refusedError.code,
      message: refusedError.message,
    });
    expect(restored.core.journalSeq).toBe(3);

    const changedRequest = graphRequest('client-a:v2', 1, {
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Changed' },
    });
    const conflict = await restored.graphTx.commit(
      changedRequest,
      contextFor(learningGraphTransaction.responseType, changedRequest),
    );
    expect(rejectedError(conflict)).toMatchObject({ code: 'conflict' });
    expect(restored.core.journalSeq).toBe(3);
    expect(restored.core.conceptView('a')?.title).toBe('Alpha');
    expect(restored.core.committedSyncId).toBeGreaterThanOrEqual(
      Math.max(acceptedSyncIdValue, attemptSyncIdValue),
    );
    await restored.core.close();
  });

  test('restores a pre-migration backup into a clean data directory after a failed upgrade', async () => {
    const source = await tempDir('ophinion-backup-rollback-');
    const learningDir = join(source, LEARNING_BACKUP_STORE_DIR);
    await mkdir(learningDir, { recursive: true });
    const legacyLines = [
      {
        schemaVersion: 1,
        seq: 1,
        type: 'concept.upserted',
        payload: { concept: { id: 'legacy', title: 'Legacy', topic: 'general' } },
        recordedAt: iso(t0),
      },
      {
        schemaVersion: 1,
        seq: 2,
        type: 'attempt.recorded',
        payload: {
          attemptId: 'old-attempt',
          conceptId: 'legacy',
          mode: 'recall',
          outcome: 'correct',
        },
        recordedAt: iso(t0 + 1000),
      },
    ];
    const originalJournal = `${legacyLines.map((line) => JSON.stringify(line)).join('\n')}\n`;
    await writeFile(join(learningDir, 'journal.jsonl'), originalJournal, 'utf8');
    const legacyStore = new LearningJournal({ dataDir: source, onError: () => {} });
    await legacyStore.load();
    await legacyStore.close();
    const preUpgradeDir = join(learningDir, 'pre-upgrade', 'v1');
    expect(await readFile(join(preUpgradeDir, 'journal.jsonl'), 'utf8')).toBe(originalJournal);

    const preMigration = join(await tempDir('ophinion-backup-holder-'), 'pre-migration');
    const manifest = await exportLearningBackupFromStore({
      dataDir: source,
      destination: preMigration,
      label: 'pre-migration',
    });
    expect(manifest).toMatchObject({ commitSeq: 2, snapshotSeq: 2, maxSyncId: 0 });
    expect(manifest.schemaVersion).toBe(LEARNING_JOURNAL_SCHEMA_VERSION);
    const backupJournal = await readFile(
      join(preMigration, LEARNING_BACKUP_STORE_DIR, 'journal.jsonl'),
      'utf8',
    );
    expect(backupJournal).toBe(originalJournal);
    expect(manifest.files.map((file) => file.path)).toEqual(
      expect.arrayContaining(['pre-upgrade/v1/journal.jsonl', 'pre-upgrade/v1/manifest.json']),
    );

    // Simulate a partially completed forward migration that left the store unusable.
    await writeFile(
      join(learningDir, 'journal.jsonl'),
      `${originalJournal}{"schemaVersion":2,"seq":3,"outcome":"accepted"`,
      'utf8',
    );
    await writeFile(join(learningDir, 'snapshot.json'), '{"schemaVersion":2,', 'utf8');
    await expect(validateLearningJournal(source)).rejects.toBeInstanceOf(Error);

    const rollbackTarget = await freshTarget('ophinion-backup-rollback-target-');
    const restored = await restoreLearningBackup({
      source: preMigration,
      dataDir: rollbackTarget,
    });
    expect(restored).toMatchObject({ commitSeq: 2, snapshotSeq: 2, maxSyncId: 0 });
    expect(
      await readFile(join(rollbackTarget, LEARNING_BACKUP_STORE_DIR, 'journal.jsonl'), 'utf8'),
    ).toBe(originalJournal);
    const loaded = await validateLearningJournal(rollbackTarget);
    expect(loaded.lastSeq).toBe(2);
    expect(loaded.events.map((event) => event.recordedAt)).toEqual([iso(t0), iso(t0 + 1000)]);
    expect(loaded.events.map((event) => event.type)).toEqual([
      'concept.upserted',
      'attempt.recorded',
    ]);
    // The backup stays untouched for repeated rollback.
    expect(
      await readFile(join(preMigration, LEARNING_BACKUP_STORE_DIR, 'journal.jsonl'), 'utf8'),
    ).toBe(originalJournal);
    expect(
      await readFile(
        join(rollbackTarget, LEARNING_BACKUP_STORE_DIR, 'pre-upgrade', 'v1', 'journal.jsonl'),
        'utf8',
      ),
    ).toBe(originalJournal);
  });
});

describe('learning backup validation and recovery boundaries', () => {
  test('refuses unsupported backup format and schema versions without mutating the target', async () => {
    const { backupDir } = await validBackup();
    const target = await freshTarget('ophinion-backup-version-target-');

    const formatCopy = join(await tempDir('ophinion-backup-fmt-'), 'copy');
    await cp(backupDir, formatCopy, { recursive: true });
    await rewriteManifest(formatCopy, (manifest) => {
      manifest.formatVersion = 2;
    });
    await assertRestoreRejects(formatCopy, target, 'unsupported_version');
    await assertNoRestoreArtifacts(target);

    const newerSchema = join(await tempDir('ophinion-backup-schema-new-'), 'copy');
    await cp(backupDir, newerSchema, { recursive: true });
    await rewriteManifest(newerSchema, (manifest) => {
      manifest.schemaVersion = LEARNING_JOURNAL_SCHEMA_VERSION + 1;
    });
    await assertRestoreRejects(newerSchema, target, 'unsupported_version');
    await assertNoRestoreArtifacts(target);

    const olderSchema = join(await tempDir('ophinion-backup-schema-old-'), 'copy');
    await cp(backupDir, olderSchema, { recursive: true });
    await rewriteManifest(olderSchema, (manifest) => {
      manifest.schemaVersion = 0;
    });
    await assertRestoreRejects(olderSchema, target, 'unsupported_version');
    await assertNoRestoreArtifacts(target);

    const newerSnapshot = join(await tempDir('ophinion-backup-snap-new-'), 'copy');
    await cp(backupDir, newerSnapshot, { recursive: true });
    await replaceBackupFile(newerSnapshot, 'snapshot.json', (content) => {
      const raw = JSON.parse(content) as Record<string, unknown>;
      raw.schemaVersion = LEARNING_SNAPSHOT_SCHEMA_VERSION + 1;
      return JSON.stringify(raw);
    });
    await assertRestoreRejects(newerSnapshot, target, 'unsupported_version');
    await assertNoRestoreArtifacts(target);

    const newerJournal = join(await tempDir('ophinion-backup-journal-new-'), 'copy');
    await cp(backupDir, newerJournal, { recursive: true });
    await replaceBackupFile(newerJournal, 'journal.jsonl', (content) => {
      const lines = content.trimEnd().split('\n');
      const last = JSON.parse(lines[lines.length - 1] ?? '{}') as Record<string, unknown>;
      last.schemaVersion = LEARNING_JOURNAL_SCHEMA_VERSION + 1;
      lines[lines.length - 1] = JSON.stringify(last);
      return `${lines.join('\n')}\n`;
    });
    await assertRestoreRejects(newerJournal, target, 'unsupported_version');
    await assertNoRestoreArtifacts(target);
  });

  test('refuses to restore over an existing learning directory', async () => {
    const { backupDir } = await validBackup();
    const target = await tempDir('ophinion-backup-existing-');
    const targetHarness = await createCoreHarness(target, tickingClock());
    acceptedSyncId(
      await commitGraph(targetHarness, 'client-z:v2', 1, {
        kind: 'upsertConcept',
        concept: { id: 'keep', title: 'Keep' },
      }),
    );
    await targetHarness.core.close();
    const original = await existingStoreBytes(target);

    await assertRestoreRejects(backupDir, target, 'target_exists');
    expect(await existingStoreBytes(target)).toBe(original);
    expect((await validateLearningJournal(target)).lastSeq).toBe(1);
    expect((await readdir(target)).filter((name) => name.startsWith('.restore-'))).toEqual([]);

    const emptyTarget = await tempDir('ophinion-backup-empty-learning-');
    await mkdir(join(emptyTarget, LEARNING_BACKUP_STORE_DIR), { recursive: true });
    await assertRestoreRejects(backupDir, emptyTarget, 'target_exists');
    expect(await readdir(join(emptyTarget, LEARNING_BACKUP_STORE_DIR))).toEqual([]);
    expect((await readdir(emptyTarget)).filter((name) => name.startsWith('.restore-'))).toEqual([]);
  });

  test('rejects corrupted or incomplete backups without leaving restore artifacts', async () => {
    const { backupDir } = await validBackup();
    const target = await freshTarget('ophinion-backup-corrupt-target-');

    const corruptJournal = join(await tempDir('ophinion-backup-corrupt-journal-'), 'copy');
    await cp(backupDir, corruptJournal, { recursive: true });
    const journalPath = join(corruptJournal, LEARNING_BACKUP_STORE_DIR, 'journal.jsonl');
    await writeFile(journalPath, `${await readFile(journalPath, 'utf8')} `, 'utf8');
    await assertRestoreRejects(corruptJournal, target, 'inconsistent');
    await assertNoRestoreArtifacts(target);

    const corruptState = join(await tempDir('ophinion-backup-corrupt-state-'), 'copy');
    await cp(backupDir, corruptState, { recursive: true });
    await rewriteManifest(corruptState, (manifest) => {
      manifest.stateSha256 = 'f'.repeat(64);
    });
    await assertRestoreRejects(corruptState, target, 'inconsistent');
    await assertNoRestoreArtifacts(target);

    const missingFile = join(await tempDir('ophinion-backup-missing-'), 'copy');
    await cp(backupDir, missingFile, { recursive: true });
    await rm(join(missingFile, LEARNING_BACKUP_STORE_DIR, 'snapshot.json'));
    await assertRestoreRejects(missingFile, target, 'io');
    await assertNoRestoreArtifacts(target);

    const traversal = join(await tempDir('ophinion-backup-traversal-'), 'copy');
    await cp(backupDir, traversal, { recursive: true });
    await rewriteManifest(traversal, (manifest) => {
      const files = manifest.files;
      if (!Array.isArray(files)) throw new Error('Expected manifest files');
      files.push({ path: '../escape.json', bytes: 0, sha256: '0'.repeat(64) });
    });
    await assertRestoreRejects(traversal, target, 'malformed');
    await assertNoRestoreArtifacts(target);
  });

  test('measures receipt size and recovery time on a bounded fixture', async () => {
    const source = await tempDir('ophinion-backup-measure-');
    const harness = await createCoreHarness(source, tickingClock(t0, 10));
    let transactionId = 0;
    for (let index = 0; index < 60; index += 1) {
      acceptedSyncId(
        await commitGraph(harness, 'client-m:v2', ++transactionId, {
          kind: 'upsertConcept',
          concept: { id: `c${index}`, title: `Concept ${index}` },
        }),
      );
    }
    for (let index = 0; index < 40; index += 1) {
      acceptedSyncId(
        await commitAttempt(harness, 'client-m:v2', ++transactionId, {
          conceptId: `c${index % 60}`,
          mode: 'recall',
          outcome: 'correct',
        }),
      );
    }
    const backupDir = join(await tempDir('ophinion-backup-holder-'), 'bounded');
    const manifest = await harness.core.exportBackup(backupDir);
    await harness.core.close();
    expect(manifest.commitSeq).toBe(100);

    const journalEntry = manifest.files.find((file) => file.path === 'journal.jsonl');
    expect(journalEntry).toBeDefined();
    const bytesPerReceipt = (journalEntry?.bytes ?? 0) / manifest.commitSeq;
    expect(bytesPerReceipt).toBeGreaterThan(0);
    expect(bytesPerReceipt).toBeLessThan(4096);

    const target = join(await tempDir('ophinion-backup-install-'), 'bounded');
    const restoreStart = performance.now();
    const restored = await restoreLearningBackup({ source: backupDir, dataDir: target });
    const restoreMs = performance.now() - restoreStart;
    expect(restored.commitSeq).toBe(100);
    expect(restoreMs).toBeLessThan(5000);

    const initStart = performance.now();
    const reopened = await createCoreHarness(target, tickingClock());
    const initMs = performance.now() - initStart;
    expect(reopened.core.conceptViews()).toHaveLength(60);
    expect(reopened.core.journalSeq).toBe(100);
    expect(initMs).toBeLessThan(5000);
    await reopened.core.close();

    console.info(
      `[learning-backup] records=${manifest.commitSeq} bytesPerReceipt=${bytesPerReceipt.toFixed(1)} restoreMs=${restoreMs.toFixed(1)} initMs=${initMs.toFixed(1)}`,
    );
  });
});
