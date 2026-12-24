import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { LearningJournalEvent } from '@ophinion/protocol/learning/descriptor';
import { LearningJournalRecordSchema } from '@ophinion/protocol/learning/schemas';
import {
  LearningJournal,
  LearningJournalError,
  LearningSchemaError,
  type LearningSnapshot,
} from './journal.js';
import type { SerializedLearningState } from './model.js';

const iso = (ms: number): string => new Date(ms).toISOString();
const t0 = Date.parse('2026-01-01T00:00:00.000Z');

const dirs: string[] = [];
async function tempDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-learning-journal-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function conceptUpsert(
  id: string,
  title = `Concept ${id}`,
  topic = 'general',
): LearningJournalEvent {
  return { type: 'concept.upserted', payload: { concept: { id, title, topic } } };
}

function prerequisitesSet(conceptId: string, prerequisites: string[]): LearningJournalEvent {
  return { type: 'concept.prerequisites_set', payload: { conceptId, prerequisites } };
}

function attemptRecorded(conceptId: string, attemptId = 'attempt-1'): LearningJournalEvent {
  return {
    type: 'attempt.recorded',
    payload: { attemptId, conceptId, mode: 'recall', outcome: 'correct' },
  };
}

function rawRecord(seq: number, recordedAt = iso(t0), id = `c${seq}`): string {
  return JSON.stringify({
    schemaVersion: 1,
    seq,
    type: 'concept.upserted',
    payload: { concept: { id, title: `Concept ${id}`, topic: 'general' } },
    recordedAt,
  });
}

function rawRecordObject(seq: number): Record<string, unknown> {
  const value: unknown = JSON.parse(rawRecord(seq));
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Expected a record object');
  }
  return Object.fromEntries(Object.entries(value));
}

function validState(id = 'a'): SerializedLearningState {
  return {
    concepts: [
      {
        id,
        title: 'Title',
        topic: 'general',
        prerequisites: [],
        createdAt: iso(t0),
        updatedAt: iso(t0),
        evidence: {
          attemptCount: 0,
          lastAttemptAt: null,
          lastOutcome: null,
          stage: 0,
          dueAt: null,
          needsReexplanation: false,
          masterySource: null,
          diagnosticMastered: false,
          lastDiagnosticOutcome: null,
        },
      },
    ],
  };
}

async function writeJournal(dataDir: string, content: string): Promise<void> {
  await mkdir(join(dataDir, 'learning'), { recursive: true });
  await writeFile(join(dataDir, 'learning', 'journal.jsonl'), content, 'utf8');
}

async function writeSnapshot(dataDir: string, content: string): Promise<void> {
  await mkdir(join(dataDir, 'learning'), { recursive: true });
  await writeFile(join(dataDir, 'learning', 'snapshot.json'), content, 'utf8');
}

describe('learning journal persistence', () => {
  test('serializes concurrent appends with monotonic sequences and injected timestamps', async () => {
    const dataDir = await tempDataDir();
    const times = [t0, t0 + 1000, t0 + 2000];
    let clockIndex = 0;
    const journal = new LearningJournal({
      dataDir,
      now: () => times[Math.min(clockIndex++, times.length - 1)] ?? t0,
    });

    const first = journal.append(conceptUpsert('a', 'Alpha'));
    const second = journal.append(prerequisitesSet('a', []));
    const third = journal.append(attemptRecorded('a'));
    const records = await Promise.all([first, second, third]);

    expect(records.map((record) => record.seq)).toEqual([1, 2, 3]);
    expect(records.map((record) => record.recordedAt)).toEqual([
      iso(t0),
      iso(t0 + 1000),
      iso(t0 + 2000),
    ]);
    expect(records[0]).toMatchObject({
      schemaVersion: 1,
      type: 'concept.upserted',
      payload: { concept: { id: 'a', title: 'Alpha', topic: 'general' } },
    });

    const raw = await readFile(journal.journalPath, 'utf8');
    const lines = raw.trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines.map((line) => LearningJournalRecordSchema.parse(JSON.parse(line)).seq)).toEqual([
      1, 2, 3,
    ]);

    const reloaded = new LearningJournal({ dataDir });
    const loaded = await reloaded.load();
    expect(loaded.events).toEqual(records);
    expect(loaded.lastSeq).toBe(3);
    expect(loaded.snapshot).toBeNull();
    expect(loaded.needsSeparator).toBe(false);
  });

  test('ignores an incomplete trailing fragment and repairs it before the next append', async () => {
    const dataDir = await tempDataDir();
    const partial =
      '{"schemaVersion":1,"seq":2,"type":"concept.upserted","payload":{"concept":{"id":"b"';
    await writeJournal(dataDir, `${rawRecord(1)}\n${partial}`);

    const journal = new LearningJournal({ dataDir });
    const loaded = await journal.load();
    expect(loaded.events).toHaveLength(1);
    expect(loaded.events[0]?.seq).toBe(1);
    expect(loaded.lastSeq).toBe(1);
    expect(loaded.needsSeparator).toBe(true);

    const next = await journal.append(conceptUpsert('b', 'Beta'));
    expect(next.seq).toBe(2);
    const raw = await readFile(journal.journalPath, 'utf8');
    expect(raw).toBe(`${rawRecord(1)}\n${JSON.stringify(next)}\n`);
    const reloaded = await new LearningJournal({ dataDir }).load();
    expect(reloaded.events.map((event) => event.seq)).toEqual([1, 2]);
    expect(reloaded.needsSeparator).toBe(false);
  });

  test('repairs a multibyte crash tail using the committed byte offset', async () => {
    const dataDir = await tempDataDir();
    const first = JSON.stringify({
      schemaVersion: 1,
      seq: 1,
      type: 'concept.upserted',
      payload: { concept: { id: 'a', title: 'Équation 😀', topic: 'general' } },
      recordedAt: iso(t0),
    });
    const partial = '{"schemaVersion":1,"seq":2,"payload":{"concept":{"title":"émoji 😀';
    await writeJournal(dataDir, `${first}\n${partial}`);
    const journal = new LearningJournal({ dataDir });
    const loaded = await journal.load();
    expect(loaded.events).toHaveLength(1);
    expect(loaded.events[0]?.payload).toMatchObject({ concept: { title: 'Équation 😀' } });
    await journal.append(conceptUpsert('b', 'Beta'));
    const raw = await readFile(journal.journalPath, 'utf8');
    expect(raw).not.toContain(partial);
    const reloaded = await new LearningJournal({ dataDir }).load();
    expect(reloaded.events).toHaveLength(2);
    expect(reloaded.events[0]?.payload).toMatchObject({ concept: { title: 'Équation 😀' } });
    expect(reloaded.events[1]?.seq).toBe(2);
  });

  test('refuses an unterminated complete record with a sequence gap or duplicate', async () => {
    const gapDir = await tempDataDir();
    await writeJournal(gapDir, rawRecord(2));
    await expect(new LearningJournal({ dataDir: gapDir }).load()).rejects.toMatchObject({
      code: 'sequence',
    });
    const duplicateDir = await tempDataDir();
    await writeJournal(duplicateDir, `${rawRecord(1)}\n${rawRecord(1)}`);
    await expect(new LearningJournal({ dataDir: duplicateDir }).load()).rejects.toMatchObject({
      code: 'sequence',
    });
  });

  test('accepts a complete unterminated trailing record and separates the next append', async () => {
    const dataDir = await tempDataDir();
    await writeJournal(dataDir, rawRecord(1));

    const journal = new LearningJournal({ dataDir });
    const loaded = await journal.load();
    expect(loaded.events).toHaveLength(1);
    expect(loaded.lastSeq).toBe(1);
    expect(loaded.needsSeparator).toBe(true);

    const next = await journal.append(conceptUpsert('b', 'Beta'));
    expect(next.seq).toBe(2);
    const raw = await readFile(journal.journalPath, 'utf8');
    expect(raw).toBe(`${rawRecord(1)}\n${JSON.stringify(next)}\n`);
  });

  test('refuses a malformed newline-terminated record without leaking payload text', async () => {
    const dataDir = await tempDataDir();
    const secret = 'SECRET_PAYLOAD_VALUE';
    await writeJournal(
      dataDir,
      `${rawRecord(1)}\n{"schemaVersion":1,"seq":2,"type":"concept.upserted","payload":{"concept":{"title":"${secret}"}}}\n`,
    );
    const journal = new LearningJournal({ dataDir });
    await expect(journal.load()).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(LearningJournalError);
      expect(error).not.toBeInstanceOf(LearningSchemaError);
      if (!(error instanceof LearningJournalError)) return false;
      expect(error.code).toBe('malformed');
      expect(error.message).toContain(journal.journalPath);
      expect(error.message).toContain('line 2');
      expect(error.message).not.toContain(secret);
      return true;
    });
  });

  test('refuses malformed non-trailing records and sequence gaps', async () => {
    const dataDir = await tempDataDir();
    await writeJournal(dataDir, `${rawRecord(1)}\n{"broken":true\n${rawRecord(2)}\n`);
    const malformed = new LearningJournal({ dataDir });
    await expect(malformed.load()).rejects.toMatchObject({ code: 'malformed' });

    const gapDir = await tempDataDir();
    await writeJournal(gapDir, `${rawRecord(1)}\n${rawRecord(3)}\n`);
    const gap = new LearningJournal({ dataDir: gapDir });
    await expect(gap.load()).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(LearningJournalError);
      if (!(error instanceof LearningJournalError)) return false;
      expect(error.code).toBe('sequence');
      expect(error.message).toContain('sequence gap');
      expect(error.message).toContain('expected 2');
      expect(error.message).toContain('found 3');
      return true;
    });

    const duplicateDir = await tempDataDir();
    await writeJournal(duplicateDir, `${rawRecord(1)}\n${rawRecord(1, iso(t0), 'other')}\n`);
    const duplicate = new LearningJournal({ dataDir: duplicateDir });
    await expect(duplicate.load()).rejects.toMatchObject({ code: 'sequence' });
  });

  test('refuses newer and unknown schema versions in journal records', async () => {
    const dataDir = await tempDataDir();
    const newer = { ...rawRecordObject(1), schemaVersion: 2 };
    await writeJournal(dataDir, `${JSON.stringify(newer)}\n`);
    await expect(new LearningJournal({ dataDir }).load()).rejects.toBeInstanceOf(
      LearningSchemaError,
    );

    const unknownDir = await tempDataDir();
    const unknown = { ...rawRecordObject(1), schemaVersion: 0 };
    await writeJournal(unknownDir, `${JSON.stringify(unknown)}\n`);
    await expect(new LearningJournal({ dataDir: unknownDir }).load()).rejects.toBeInstanceOf(
      LearningSchemaError,
    );
  });

  test('rejects invalid appended events without advancing the sequence', async () => {
    const dataDir = await tempDataDir();
    const journal = new LearningJournal({ dataDir });
    const invalidEvent: unknown = { type: 'unknown', payload: {} };
    await expect(journal.append(invalidEvent as LearningJournalEvent)).rejects.toMatchObject({
      code: 'invalid_event',
    });
    expect(journal.lastSeq).toBe(0);

    const accepted = await journal.append(conceptUpsert('a', 'Alpha'));
    expect(accepted.seq).toBe(1);
  });
});

describe('learning snapshots', () => {
  test('writes atomic snapshots and loads snapshot plus journal tail', async () => {
    const dataDir = await tempDataDir();
    const journal = new LearningJournal({ dataDir, now: () => t0 });
    await journal.append(conceptUpsert('a', 'Alpha'));
    await journal.append(prerequisitesSet('a', []));
    await journal.append(conceptUpsert('b', 'Beta'));

    const snapshot = await journal.writeSnapshot(1, validState('a'));
    expect(snapshot).toMatchObject({ schemaVersion: 1, journalSeq: 1 });
    const entries = await readdir(join(dataDir, 'learning'));
    expect(entries.filter((entry) => entry.includes('.tmp-'))).toEqual([]);

    const second = await journal.writeSnapshot(2, validState('a'));
    expect(second.journalSeq).toBe(2);
    const entriesAfter = await readdir(join(dataDir, 'learning'));
    expect(entriesAfter.filter((entry) => entry.includes('.tmp-'))).toEqual([]);

    const reloaded = new LearningJournal({ dataDir });
    const loaded = await reloaded.load();
    expect(loaded.snapshot).toEqual(second);
    expect(loaded.events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(loaded.lastSeq).toBe(3);
  });

  test('ignores malformed, stale and ahead v1 snapshots and reports warnings', async () => {
    const dataDir = await tempDataDir();
    await writeJournal(dataDir, `${rawRecord(1)}\n`);
    const warnings: Array<{ error: unknown; context: string }> = [];
    const onError = (error: unknown, context: string): void => {
      warnings.push({ error, context });
    };

    await writeSnapshot(dataDir, '{not json');
    const malformed = await new LearningJournal({ dataDir, onError }).load();
    expect(malformed.snapshot).toBeNull();
    expect(malformed.events).toHaveLength(1);
    expect(malformed.warnings).toHaveLength(1);
    expect(warnings.at(-1)?.context).toBe('snapshot:ignored');

    await writeSnapshot(
      dataDir,
      JSON.stringify({ schemaVersion: 1, journalSeq: 5, state: validState() }),
    );
    const ahead = await new LearningJournal({ dataDir, onError }).load();
    expect(ahead.snapshot).toBeNull();
    expect(ahead.warnings[0]).toContain('ahead of the journal tail');

    const invalidState = {
      concepts: [{ ...validState('a').concepts[0], prerequisites: ['missing'] }],
    };
    await writeSnapshot(
      dataDir,
      JSON.stringify({ schemaVersion: 1, journalSeq: 1, state: invalidState }),
    );
    const badState = await new LearningJournal({ dataDir, onError }).load();
    expect(badState.snapshot).toBeNull();
    expect(badState.warnings[0]).toContain('malformed state');

    const cyclicState = {
      concepts: [
        { ...validState('a').concepts[0], id: 'a', prerequisites: ['b'] },
        { ...validState('b').concepts[0], id: 'b', prerequisites: ['a'] },
      ],
    };
    await writeSnapshot(
      dataDir,
      JSON.stringify({ schemaVersion: 1, journalSeq: 1, state: cyclicState }),
    );
    const cyclic = await new LearningJournal({ dataDir, onError }).load();
    expect(cyclic.snapshot).toBeNull();
  });

  test('refuses a newer snapshot schema version', async () => {
    const dataDir = await tempDataDir();
    await writeJournal(dataDir, `${rawRecord(1)}\n`);
    await writeSnapshot(
      dataDir,
      JSON.stringify({ schemaVersion: 2, journalSeq: 1, state: validState() }),
    );
    await expect(new LearningJournal({ dataDir }).load()).rejects.toBeInstanceOf(
      LearningSchemaError,
    );
  });

  test('validates snapshot sequence bounds and state before writing', async () => {
    const dataDir = await tempDataDir();
    const journal = new LearningJournal({ dataDir });
    await journal.append(conceptUpsert('a', 'Alpha'));
    await expect(journal.writeSnapshot(2, validState())).rejects.toMatchObject({
      code: 'invalid_snapshot',
    });
    await expect(journal.writeSnapshot(-1, validState())).rejects.toMatchObject({
      code: 'invalid_snapshot',
    });
    const malformedState: unknown = { concepts: [{ id: 'a' }] };
    await expect(
      journal.writeSnapshot(1, malformedState as LearningSnapshot['state']),
    ).rejects.toMatchObject({
      code: 'invalid_snapshot',
    });
  });
});

describe('learning journal flush and close', () => {
  test('flushes pending appends and rejects later writes after close', async () => {
    const dataDir = await tempDataDir();
    const journal = new LearningJournal({ dataDir, now: () => t0 });
    const pending = journal.append(conceptUpsert('a', 'Alpha'));
    const closing = journal.close();
    const [record] = await Promise.all([pending, closing]);
    expect(record.seq).toBe(1);

    const raw = await readFile(journal.journalPath, 'utf8');
    expect(raw.trimEnd().split('\n')).toHaveLength(1);
    await expect(journal.append(conceptUpsert('b', 'Beta'))).rejects.toMatchObject({
      code: 'closed',
    });
    await expect(journal.writeSnapshot(1, validState())).rejects.toMatchObject({ code: 'closed' });
    await expect(journal.load()).rejects.toMatchObject({ code: 'closed' });
    await expect(journal.close()).resolves.toBeUndefined();
  });

  test('flush waits for queued appends and snapshot writes', async () => {
    const dataDir = await tempDataDir();
    const journal = new LearningJournal({ dataDir, now: () => t0 });
    await journal.append(conceptUpsert('a', 'Alpha'));
    const pendingSnapshot = journal.writeSnapshot(1, validState());
    const pendingAppend = journal.append(conceptUpsert('b', 'Beta'));
    await journal.flush();
    const [snapshot, record] = await Promise.all([pendingSnapshot, pendingAppend]);
    expect(snapshot.journalSeq).toBe(1);
    expect(record.seq).toBe(2);
  });
});
