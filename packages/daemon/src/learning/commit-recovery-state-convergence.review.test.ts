import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type {
  LearningAttemptsIntent,
  LearningGraphIntent,
} from '@ophinion/protocol/learning/descriptor';
import type { SyncTransactionRequest } from '@ophinion/protocol/sync/descriptor';
import { LearningCore } from './core.js';
import { LearningJournal } from './journal.js';
import { SyncSequencer } from '../sync/index.js';

const t0 = Date.parse('2026-01-01T00:00:00.000Z');
const dirs: string[] = [];
const graphARequest: SyncTransactionRequest<Record<never, never>, LearningGraphIntent> = {
  requestId: 'graph-1',
  clientId: 'client',
  transactionId: 1,
  args: {},
  intent: {
    kind: 'upsertConcept',
    concept: { id: 'a', title: 'Alpha' },
  },
};
const attemptARequest: SyncTransactionRequest<Record<never, never>, LearningAttemptsIntent> = {
  requestId: 'attempt-2',
  clientId: 'client',
  transactionId: 2,
  args: {},
  intent: {
    kind: 'recordAttempt',
    attempt: { conceptId: 'a', mode: 'recall', outcome: 'correct' },
  },
};

async function tempDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-learning-resync-review-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function createCore(dataDir: string): Promise<LearningCore> {
  const core = new LearningCore({
    dataDir,
    sequencer: new SyncSequencer(),
    now: () => t0,
    snapshotEvery: 0,
    onError: () => {},
  });
  await core.init();
  return core;
}

describe('learning commit recovery state convergence', () => {
  test('applies a durable commit before validating a later attempt when receipt recovery fails', async () => {
    const dataDir = await tempDataDir();
    const core = await createCore(dataDir);
    const originalCommit = LearningJournal.prototype.commitMutation;
    vi.spyOn(LearningJournal.prototype, 'commitMutation').mockImplementationOnce(async function (
      this: LearningJournal,
      input,
    ) {
      await originalCommit.call(this, input);
      throw new Error('acknowledgement lost after durable append');
    });
    vi.spyOn(LearningJournal.prototype, 'recoverCommit').mockRejectedValueOnce(
      new Error('receipt recovery failed'),
    );

    const first = await core.commitGraphTransaction(graphARequest);
    expect(first).toMatchObject({ status: 'rejected', error: { code: 'unavailable' } });
    expect(core.journalSeq).toBe(1);
    expect(core.conceptViews().map((view) => view.id)).toEqual(['a']);

    vi.restoreAllMocks();
    const attempt = await core.commitAttemptsTransaction(attemptARequest);
    expect(attempt).toMatchObject({ status: 'accepted' });
    if (attempt.status !== 'accepted') throw new Error('Expected accepted attempt');
    expect(attempt.syncId).toBe(2);
    expect(core.journalSeq).toBe(2);
    expect(core.conceptView('a')).toMatchObject({
      attemptCount: 1,
      mastery: 'reviewing',
      lastOutcome: 'correct',
    });

    const retry = await core.commitGraphTransaction(graphARequest);
    expect(retry).toMatchObject({ status: 'accepted', syncId: 1 });
    expect(core.journalSeq).toBe(2);
    expect(core.conceptView('a')?.title).toBe('Alpha');
    await core.close();
  });

  test('fails closed while the journal cannot be resynchronized and converges on the next attempt', async () => {
    const dataDir = await tempDataDir();
    const core = await createCore(dataDir);
    const originalCommit = LearningJournal.prototype.commitMutation;
    vi.spyOn(LearningJournal.prototype, 'commitMutation').mockImplementationOnce(async function (
      this: LearningJournal,
      input,
    ) {
      await originalCommit.call(this, input);
      throw new Error('acknowledgement lost after durable append');
    });
    vi.spyOn(LearningJournal.prototype, 'recoverCommit').mockRejectedValueOnce(
      new Error('receipt recovery failed'),
    );
    const loadSpy = vi
      .spyOn(LearningJournal.prototype, 'load')
      .mockRejectedValueOnce(new Error('disk unavailable'))
      .mockRejectedValueOnce(new Error('disk still unavailable'));

    const first = await core.commitGraphTransaction(graphARequest);
    expect(first).toMatchObject({ status: 'rejected', error: { code: 'unavailable' } });
    expect(core.journalSeq).toBe(1);
    expect(core.conceptViews()).toEqual([]);

    const blocked = await core.commitAttemptsTransaction(attemptARequest);
    expect(blocked).toMatchObject({ status: 'rejected', error: { code: 'unavailable' } });
    expect(core.journalSeq).toBe(1);
    expect(core.conceptViews()).toEqual([]);

    loadSpy.mockRestore();
    const attempt = await core.commitAttemptsTransaction(attemptARequest);
    expect(attempt).toMatchObject({ status: 'accepted', syncId: 2 });
    expect(core.journalSeq).toBe(2);
    expect(core.conceptView('a')).toMatchObject({ attemptCount: 1, mastery: 'reviewing' });
    await core.close();
  });

  test('advances applied sequence for refused and retired records without reloading', async () => {
    const dataDir = await tempDataDir();
    const core = await createCore(dataDir);
    const loadSpy = vi.spyOn(LearningJournal.prototype, 'load');
    expect(await core.commitGraphTransaction(graphARequest)).toMatchObject({
      status: 'accepted',
    });
    const refused = await core.commitGraphTransaction({
      requestId: 'refused-3',
      clientId: 'client',
      transactionId: 3,
      args: {},
      intent: { kind: 'removeConcept', conceptId: 'missing' },
    });
    expect(refused).toMatchObject({ status: 'rejected' });
    expect(core.journalSeq).toBe(2);
    expect(await core.commitAttemptsTransaction(attemptARequest)).toMatchObject({
      status: 'accepted',
    });
    expect(loadSpy).not.toHaveBeenCalled();

    loadSpy.mockClear();
    await core.retireSession('session-x');
    expect(core.journalSeq).toBe(4);
    expect(
      await core.commitGraphTransaction({
        requestId: 'graph-5',
        clientId: 'client',
        transactionId: 5,
        args: {},
        intent: { kind: 'upsertConcept', concept: { id: 'b', title: 'Beta' } },
      }),
    ).toMatchObject({ status: 'accepted' });
    expect(loadSpy).not.toHaveBeenCalled();
    expect(
      core
        .conceptViews()
        .map((view) => view.id)
        .sort(),
    ).toEqual(['a', 'b']);
    loadSpy.mockRestore();
    await core.close();
  });
});
