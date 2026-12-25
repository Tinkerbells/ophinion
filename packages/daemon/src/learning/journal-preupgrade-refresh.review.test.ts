import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { LearningJournalRecord } from '@ophinion/protocol/learning/descriptor';
import { LearningJournal } from './journal.js';
import { createInitialState, replayEvents, serializeState } from './model.js';

const t0 = Date.parse('2026-01-01T00:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();
const dirs: string[] = [];

async function tempDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-learning-preupgrade-review-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('pre-upgrade backup refresh', () => {
  test('replaces a stale pre-upgrade backup after an older binary appended v1 history', async () => {
    const dataDir = await tempDataDir();
    const learningDir = join(dataDir, 'learning');
    await mkdir(learningDir, { recursive: true });
    const firstRecord: LearningJournalRecord = {
      schemaVersion: 1,
      seq: 1,
      type: 'concept.upserted',
      payload: { concept: { id: 'legacy', title: 'Legacy', topic: 'history' } },
      recordedAt: iso(t0),
    };
    const firstJournal = `${JSON.stringify(firstRecord)}\n`;
    const firstSnapshot = JSON.stringify({
      schemaVersion: 1,
      journalSeq: 1,
      state: serializeState(replayEvents([firstRecord], createInitialState())),
    });
    await writeFile(join(learningDir, 'journal.jsonl'), firstJournal, 'utf8');
    await writeFile(join(learningDir, 'snapshot.json'), firstSnapshot, 'utf8');

    const first = await new LearningJournal({ dataDir, now: () => t0 + 1000 }).load();
    expect(first.preUpgradeBackup?.journalSeq).toBe(1);

    const secondRecord: LearningJournalRecord = {
      schemaVersion: 1,
      seq: 2,
      type: 'attempt.recorded',
      payload: {
        attemptId: 'legacy-attempt',
        conceptId: 'legacy',
        mode: 'recall',
        outcome: 'correct',
      },
      recordedAt: iso(t0 + 2000),
    };
    const updatedJournal = `${firstJournal}${JSON.stringify(secondRecord)}\n`;
    const updatedSnapshot = JSON.stringify({
      schemaVersion: 1,
      journalSeq: 2,
      state: serializeState(replayEvents([firstRecord, secondRecord], createInitialState())),
    });
    await writeFile(join(learningDir, 'journal.jsonl'), updatedJournal, 'utf8');
    await writeFile(join(learningDir, 'snapshot.json'), updatedSnapshot, 'utf8');

    const second = await new LearningJournal({ dataDir, now: () => t0 + 3000 }).load();
    expect(second.migratedFromV1).toBe(true);
    expect(second.lastSeq).toBe(2);
    expect(second.preUpgradeBackup?.journalSeq).toBe(2);
    const backup = second.preUpgradeBackup;
    if (backup === null) throw new Error('Expected a refreshed pre-upgrade backup');
    expect(await readFile(backup.journalPath, 'utf8')).toBe(updatedJournal);
    expect(backup.snapshotPath).not.toBeNull();
    if (backup.snapshotPath === null) throw new Error('Expected a backed-up snapshot');
    expect(await readFile(backup.snapshotPath, 'utf8')).toBe(updatedSnapshot);
  });

  test('keeps the untouched v1 backup when a v2 snapshot is written before v2 history', async () => {
    const dataDir = await tempDataDir();
    const learningDir = join(dataDir, 'learning');
    await mkdir(learningDir, { recursive: true });
    const record: LearningJournalRecord = {
      schemaVersion: 1,
      seq: 1,
      type: 'concept.upserted',
      payload: { concept: { id: 'legacy', title: 'Legacy', topic: 'history' } },
      recordedAt: iso(t0),
    };
    const state = serializeState(replayEvents([record], createInitialState()));
    const v1Journal = `${JSON.stringify(record)}\n`;
    const v1Snapshot = JSON.stringify({ schemaVersion: 1, journalSeq: 1, state });
    await writeFile(join(learningDir, 'journal.jsonl'), v1Journal, 'utf8');
    await writeFile(join(learningDir, 'snapshot.json'), v1Snapshot, 'utf8');

    const first = await new LearningJournal({ dataDir, now: () => t0 }).load();
    const backup = first.preUpgradeBackup;
    if (backup === null) throw new Error('Expected a pre-upgrade backup');
    const backupJournal = await readFile(backup.journalPath, 'utf8');
    const backupSnapshotPath = backup.snapshotPath;
    if (backupSnapshotPath === null) throw new Error('Expected a backed up snapshot');
    const backupSnapshot = await readFile(backupSnapshotPath, 'utf8');
    const manifestBefore = await readFile(backup.manifestPath, 'utf8');

    await writeFile(
      join(learningDir, 'snapshot.json'),
      JSON.stringify({ schemaVersion: 2, journalSeq: 1, maxSyncId: 0, state }),
      'utf8',
    );
    const second = await new LearningJournal({ dataDir, now: () => t0 + 1000 }).load();
    expect(second.preUpgradeBackup).not.toBeNull();
    expect(await readFile(backup.journalPath, 'utf8')).toBe(backupJournal);
    expect(await readFile(backupSnapshotPath, 'utf8')).toBe(backupSnapshot);
    expect(JSON.parse(backupSnapshot)).toMatchObject({ schemaVersion: 1 });
    expect(await readFile(backup.manifestPath, 'utf8')).toBe(manifestBefore);
  });

  test('does not copy a v2 snapshot into a newly created pre-upgrade backup', async () => {
    const dataDir = await tempDataDir();
    const learningDir = join(dataDir, 'learning');
    await mkdir(learningDir, { recursive: true });
    const record: LearningJournalRecord = {
      schemaVersion: 1,
      seq: 1,
      type: 'concept.upserted',
      payload: { concept: { id: 'legacy', title: 'Legacy', topic: 'history' } },
      recordedAt: iso(t0),
    };
    const v1Journal = `${JSON.stringify(record)}\n`;
    const state = serializeState(replayEvents([record], createInitialState()));
    await writeFile(join(learningDir, 'journal.jsonl'), v1Journal, 'utf8');
    await writeFile(
      join(learningDir, 'snapshot.json'),
      JSON.stringify({ schemaVersion: 2, journalSeq: 1, maxSyncId: 0, state }),
      'utf8',
    );

    const loaded = await new LearningJournal({ dataDir, now: () => t0 }).load();
    const backup = loaded.preUpgradeBackup;
    if (backup === null) throw new Error('Expected a pre-upgrade backup');
    expect(await readFile(backup.journalPath, 'utf8')).toBe(v1Journal);
    expect(backup.snapshotPath).toBeNull();
    expect(JSON.parse(await readFile(backup.manifestPath, 'utf8'))).toMatchObject({
      journalSeq: 1,
      snapshotPresent: false,
    });
  });

  test('ignores an uncommitted trailing fragment when refreshing pre-upgrade backups', async () => {
    const dataDir = await tempDataDir();
    const learningDir = join(dataDir, 'learning');
    await mkdir(learningDir, { recursive: true });
    const record: LearningJournalRecord = {
      schemaVersion: 1,
      seq: 1,
      type: 'concept.upserted',
      payload: { concept: { id: 'legacy', title: 'Legacy', topic: 'history' } },
      recordedAt: iso(t0),
    };
    const v1Journal = `${JSON.stringify(record)}\n`;
    const state = serializeState(replayEvents([record], createInitialState()));
    await writeFile(join(learningDir, 'journal.jsonl'), v1Journal, 'utf8');
    await writeFile(
      join(learningDir, 'snapshot.json'),
      JSON.stringify({ schemaVersion: 1, journalSeq: 1, state }),
      'utf8',
    );

    const first = await new LearningJournal({ dataDir, now: () => t0 }).load();
    const backup = first.preUpgradeBackup;
    if (backup === null) throw new Error('Expected a pre-upgrade backup');
    const manifestBefore = await readFile(backup.manifestPath, 'utf8');

    await writeFile(
      join(learningDir, 'journal.jsonl'),
      `${v1Journal}{"schemaVersion":2,"seq":2,"outcome":"accepted"`,
      'utf8',
    );
    const second = await new LearningJournal({ dataDir, now: () => t0 + 1000 }).load();
    expect(second.lastSeq).toBe(1);
    expect(await readFile(backup.journalPath, 'utf8')).toBe(v1Journal);
    expect(await readFile(backup.manifestPath, 'utf8')).toBe(manifestBefore);

    const freshDir = await tempDataDir();
    const freshLearning = join(freshDir, 'learning');
    await mkdir(freshLearning, { recursive: true });
    await writeFile(
      join(freshLearning, 'journal.jsonl'),
      `${v1Journal}{"schemaVersion":2,"seq":2,"outcome":"accepted"`,
      'utf8',
    );
    const fresh = await new LearningJournal({ dataDir: freshDir, now: () => t0 }).load();
    expect(fresh.lastSeq).toBe(1);
    const freshBackup = fresh.preUpgradeBackup;
    if (freshBackup === null) throw new Error('Expected a pre-upgrade backup');
    expect(await readFile(freshBackup.journalPath, 'utf8')).toBe(v1Journal);
    expect(JSON.parse(await readFile(freshBackup.manifestPath, 'utf8'))).toMatchObject({
      journalSeq: 1,
      snapshotPresent: false,
    });
  });
});
