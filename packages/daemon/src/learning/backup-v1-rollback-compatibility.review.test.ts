import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { LearningJournalRecord } from '@ophinion/protocol/learning/descriptor';
import { exportLearningBackupFromStore, restoreLearningBackup } from './backup.js';
import { validateLearningJournal } from './journal.js';
import {
  createInitialState,
  parseSerializedLearningState,
  replayEvents,
  serializeState,
} from './model.js';

const t0 = Date.parse('2026-01-01T00:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();
const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-learning-v1-backup-review-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const legacyConceptLine = JSON.stringify({
  schemaVersion: 1,
  seq: 1,
  type: 'concept.upserted',
  payload: { concept: { id: 'legacy', title: 'Legacy', topic: 'history' } },
  recordedAt: iso(t0),
});

const legacyAttemptLine = JSON.stringify({
  schemaVersion: 1,
  seq: 2,
  type: 'attempt.recorded',
  payload: { attemptId: 'legacy-attempt', conceptId: 'legacy', mode: 'recall', outcome: 'correct' },
  recordedAt: iso(t0 + 1000),
});

describe('pre-migration backup rollback compatibility', () => {
  test('preserves a v1 snapshot schema in an exported and restored pre-migration backup', async () => {
    const source = await tempDir();
    const learningDir = join(source, 'learning');
    await mkdir(learningDir, { recursive: true });
    const firstRecord = JSON.parse(legacyConceptLine) as LearningJournalRecord;
    const legacyState = serializeState(replayEvents([firstRecord], createInitialState()));
    const legacySnapshot = JSON.stringify({
      schemaVersion: 1,
      journalSeq: 1,
      state: legacyState,
    });
    await writeFile(
      join(learningDir, 'journal.jsonl'),
      `${legacyConceptLine}\n${legacyAttemptLine}\n`,
      'utf8',
    );
    await writeFile(join(learningDir, 'snapshot.json'), legacySnapshot, 'utf8');

    const backupDir = join(await tempDir(), 'pre-migration');
    await exportLearningBackupFromStore({
      dataDir: source,
      destination: backupDir,
      exportedAt: iso(t0 + 5000),
    });
    const backupSnapshot = JSON.parse(
      await readFile(join(backupDir, 'learning', 'snapshot.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(backupSnapshot.schemaVersion).toBe(1);
    expect(backupSnapshot.journalSeq).toBe(1);

    const target = await tempDir();
    await restoreLearningBackup({ source: backupDir, dataDir: target });
    const restoredSnapshot = JSON.parse(
      await readFile(join(target, 'learning', 'snapshot.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(restoredSnapshot.schemaVersion).toBe(1);
    expect(restoredSnapshot.journalSeq).toBe(1);
    expect(parseSerializedLearningState(restoredSnapshot.state)).not.toBeNull();
    const restoredJournal = await readFile(join(target, 'learning', 'journal.jsonl'), 'utf8');
    expect(restoredJournal).toBe(`${legacyConceptLine}\n${legacyAttemptLine}\n`);

    const loaded = await validateLearningJournal(target);
    expect(loaded.events.map((event) => event.type)).toEqual([
      'concept.upserted',
      'attempt.recorded',
    ]);
    expect(loaded.snapshot).toMatchObject({ journalSeq: 1, maxSyncId: 0 });
  });

  test('synthesizes a v1 snapshot when a pre-migration store had only a v1 journal', async () => {
    const source = await tempDir();
    const learningDir = join(source, 'learning');
    await mkdir(learningDir, { recursive: true });
    await writeFile(join(learningDir, 'journal.jsonl'), `${legacyConceptLine}\n`, 'utf8');

    const backupDir = join(await tempDir(), 'pre-migration');
    await exportLearningBackupFromStore({
      dataDir: source,
      destination: backupDir,
      exportedAt: iso(t0 + 5000),
    });
    const backupSnapshot = JSON.parse(
      await readFile(join(backupDir, 'learning', 'snapshot.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(backupSnapshot.schemaVersion).toBe(1);
    expect(backupSnapshot.journalSeq).toBe(1);

    const target = await tempDir();
    await restoreLearningBackup({ source: backupDir, dataDir: target });
    const restoredSnapshot = JSON.parse(
      await readFile(join(target, 'learning', 'snapshot.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(restoredSnapshot.schemaVersion).toBe(1);
    expect(restoredSnapshot.journalSeq).toBe(1);
    expect(parseSerializedLearningState(restoredSnapshot.state)).not.toBeNull();

    const loaded = await validateLearningJournal(target);
    expect(loaded.events).toHaveLength(1);
    expect(loaded.events[0]).toMatchObject({
      seq: 1,
      recordedAt: iso(t0),
      type: 'concept.upserted',
    });
  });
});
