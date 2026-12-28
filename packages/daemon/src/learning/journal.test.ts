import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { LearningJournalEvent } from '@ophinion/protocol/learning/descriptor';
import {
  LEARNING_JOURNAL_SCHEMA_VERSION,
  LEARNING_SNAPSHOT_SCHEMA_VERSION,
  LearningJournal,
  LearningJournalError,
  LearningSchemaError,
  lookupLearningReceipt,
  parseLearningJournalLine,
  validateLearningJournal,
  type LearningCommitOutcome,
  type LearningSnapshot,
  type LearningTransactionIdentity,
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

function identity(
  transactionId: number,
  overrides: Partial<LearningTransactionIdentity> = {},
): LearningTransactionIdentity {
  return {
    clientId: 'client-1',
    transactionId,
    binding: `binding-${transactionId}`,
    requestId: `req-${transactionId}`,
    ...overrides,
  };
}

function refusalError() {
  return {
    code: 'conflict' as const,
    message: 'Prerequisite cycle',
    retryable: false,
    domainCode: 'learning.prerequisite_cycle',
  };
}

function acceptedOutcome(outcome: LearningCommitOutcome) {
  if (outcome.status !== 'committed' || outcome.record.outcome !== 'accepted') {
    throw new Error(`Expected a committed accepted record, got ${outcome.status}`);
  }
  return outcome.record;
}

function refusedOutcome(outcome: LearningCommitOutcome) {
  if (outcome.status !== 'committed' || outcome.record.outcome !== 'refused') {
    throw new Error(`Expected a committed refused record, got ${outcome.status}`);
  }
  return outcome.record;
}

async function readLines(path: string): Promise<string[]> {
  const raw = await readFile(path, 'utf8');
  return raw.endsWith('\n') ? raw.slice(0, -1).split('\n') : raw.split('\n');
}

describe('learning journal persistence and local writes', () => {
  test('serializes concurrent local appends with monotonic sequences and persisted sync positions', async () => {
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
    expect(records.map((record) => record.syncId)).toEqual([1, 2, 3]);
    expect(records.map((record) => record.maxSyncId)).toEqual([1, 2, 3]);
    expect(records.map((record) => record.recordedAt)).toEqual([
      iso(t0),
      iso(t0 + 1000),
      iso(t0 + 2000),
    ]);
    expect(records[0]).toMatchObject({
      schemaVersion: LEARNING_JOURNAL_SCHEMA_VERSION,
      outcome: 'accepted',
      receipt: null,
      events: [conceptUpsert('a', 'Alpha')],
    });

    const lines = await readLines(journal.journalPath);
    expect(lines).toHaveLength(3);
    const parsed = lines.map((line) => {
      const result = parseLearningJournalLine(line);
      if (!result.ok) throw new Error(result.message);
      return result.entry;
    });
    expect(
      parsed.map((entry) => [entry.schemaVersion, entry.seq, entry.outcome, entry.maxSyncId]),
    ).toEqual([
      [LEARNING_JOURNAL_SCHEMA_VERSION, 1, 'accepted', 1],
      [LEARNING_JOURNAL_SCHEMA_VERSION, 2, 'accepted', 2],
      [LEARNING_JOURNAL_SCHEMA_VERSION, 3, 'accepted', 3],
    ]);

    const reloaded = new LearningJournal({ dataDir });
    const loaded = await reloaded.load();
    expect(loaded.entries).toEqual(records);
    expect(loaded.events).toEqual(
      records.map((record) => ({
        schemaVersion: 1,
        seq: record.seq,
        recordedAt: record.recordedAt,
        ...record.events[0],
      })),
    );
    expect(loaded.lastSeq).toBe(3);
    expect(loaded.maxSyncId).toBe(3);
    expect(loaded.requiresVersionedSession).toBe(false);
    expect(loaded.migratedFromV1).toBe(false);
    expect(loaded.snapshot).toBeNull();
    expect(loaded.preUpgradeBackup).toBeNull();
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
    expect(loaded.maxSyncId).toBe(0);
    expect(loaded.requiresVersionedSession).toBe(true);
    expect(loaded.needsSeparator).toBe(true);
    expect(loaded.preUpgradeBackup?.journalSeq).toBe(1);

    const next = await journal.append(conceptUpsert('b', 'Beta'));
    expect(next.seq).toBe(2);
    expect(next.syncId).toBe(1);
    const raw = await readFile(journal.journalPath, 'utf8');
    expect(raw).toBe(`${rawRecord(1)}\n${JSON.stringify(next)}\n`);
    const reloaded = await new LearningJournal({ dataDir }).load();
    expect(reloaded.events.map((event) => event.seq)).toEqual([1, 2]);
    expect(reloaded.needsSeparator).toBe(false);
    expect(reloaded.requiresVersionedSession).toBe(true);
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
    const newer = { ...rawRecordObject(1), schemaVersion: 3 };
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

    const malformedV2Dir = await tempDataDir();
    const malformedV2 = { schemaVersion: LEARNING_JOURNAL_SCHEMA_VERSION, seq: 1 };
    await writeJournal(malformedV2Dir, `${JSON.stringify(malformedV2)}\n`);
    await expect(new LearningJournal({ dataDir: malformedV2Dir }).load()).rejects.toMatchObject({
      code: 'malformed',
    });
  });

  test('refuses a legacy v1 record after a v2 envelope', async () => {
    const dataDir = await tempDataDir();
    await writeJournal(dataDir, `${rawRecord(1)}\n`);
    const journal = new LearningJournal({ dataDir, now: () => t0 });
    await journal.append(conceptUpsert('b', 'Beta'));
    const raw = await readFile(journal.journalPath, 'utf8');
    await writeJournal(dataDir, `${raw}${rawRecord(3)}\n`);
    await expect(new LearningJournal({ dataDir }).load()).rejects.toBeInstanceOf(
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
    expect(accepted.syncId).toBe(1);
  });

  test('reads legacy and v2 program.applied records and rejects malformed program events', async () => {
    const programEvent: LearningJournalEvent = {
      type: 'program.applied',
      payload: {
        program: 'frontend-interview',
        digest: 'b'.repeat(64),
        concepts: [
          { id: 'scope', title: 'Lexical scope', topic: 'javascript', prerequisites: [] },
          { id: 'closures', title: 'Closures', topic: 'general', prerequisites: ['scope'] },
        ],
      },
    };
    const legacyDir = await tempDataDir();
    const legacyLine = JSON.stringify({
      schemaVersion: 1,
      seq: 1,
      recordedAt: iso(t0),
      ...programEvent,
    });
    await writeJournal(legacyDir, `${legacyLine}\n`);
    const legacy = await new LearningJournal({ dataDir: legacyDir }).load();
    expect(legacy.entries).toHaveLength(1);
    expect(legacy.entries[0]).toMatchObject({
      schemaVersion: 1,
      outcome: 'legacy',
      events: [programEvent],
    });
    expect(legacy.events[0]).toMatchObject({
      schemaVersion: 1,
      seq: 1,
      recordedAt: iso(t0),
      ...programEvent,
    });

    const v2Dir = await tempDataDir();
    const journal = new LearningJournal({ dataDir: v2Dir, now: () => t0 });
    const record = acceptedOutcome(
      await journal.commitMutation({
        receipt: identity(1),
        events: [programEvent],
        syncId: 1,
      }),
    );
    const reloaded = await new LearningJournal({ dataDir: v2Dir }).load();
    expect(reloaded.entries).toEqual([record]);
    expect(reloaded.events).toEqual([
      { schemaVersion: 1, seq: 1, recordedAt: iso(t0), ...programEvent },
    ]);

    const malformedDir = await tempDataDir();
    const malformedProgram = JSON.stringify({
      schemaVersion: 1,
      seq: 1,
      recordedAt: iso(t0),
      type: 'program.applied',
      payload: {
        program: 'frontend-interview',
        digest: 'not-a-digest',
        concepts: [],
      },
    });
    await writeJournal(malformedDir, `${malformedProgram}\n`);
    await expect(new LearningJournal({ dataDir: malformedDir }).load()).rejects.toMatchObject({
      code: 'malformed',
    });

    const unknownDir = await tempDataDir();
    const unknownEvent = JSON.stringify({
      schemaVersion: 1,
      seq: 1,
      recordedAt: iso(t0),
      type: 'program.deleted',
      payload: { program: 'frontend-interview' },
    });
    await writeJournal(unknownDir, `${unknownEvent}\n`);
    await expect(new LearningJournal({ dataDir: unknownDir }).load()).rejects.toMatchObject({
      code: 'malformed',
    });

    const newerDir = await tempDataDir();
    const newer = {
      schemaVersion: LEARNING_JOURNAL_SCHEMA_VERSION + 1,
      seq: 1,
      recordedAt: iso(t0),
      outcome: 'accepted',
      events: [programEvent],
      syncId: 1,
      maxSyncId: 1,
      receipt: null,
    };
    await writeJournal(newerDir, `${JSON.stringify(newer)}\n`);
    await expect(new LearningJournal({ dataDir: newerDir }).load()).rejects.toBeInstanceOf(
      LearningSchemaError,
    );
  });
});

describe('durable receipts and atomic acceptance', () => {
  test('commits an accepted mutation atomically with its receipt and reserved sync position', async () => {
    const dataDir = await tempDataDir();
    const journal = new LearningJournal({ dataDir, now: () => t0 });
    const receipt = identity(1);
    const outcome = await journal.commitMutation({
      receipt,
      events: [conceptUpsert('a', 'Alpha')],
      syncId: 5,
    });
    const record = acceptedOutcome(outcome);
    expect(record).toMatchObject({
      schemaVersion: LEARNING_JOURNAL_SCHEMA_VERSION,
      seq: 1,
      recordedAt: iso(t0),
      outcome: 'accepted',
      syncId: 5,
      maxSyncId: 5,
      receipt,
    });
    expect(record.events).toEqual([conceptUpsert('a', 'Alpha')]);
    expect(await readLines(journal.journalPath)).toHaveLength(1);

    const reloaded = new LearningJournal({ dataDir });
    const loaded = await reloaded.load();
    expect(loaded.maxSyncId).toBe(5);
    expect(loaded.requiresVersionedSession).toBe(false);
    expect(loaded.entries).toEqual([record]);
    const lookup = await reloaded.lookupReceipt(receipt);
    expect(lookup).toEqual({ status: 'accepted', record });
    const withoutBinding = await reloaded.lookupReceipt({
      clientId: receipt.clientId,
      transactionId: receipt.transactionId,
    });
    expect(withoutBinding).toEqual({ status: 'accepted', record });
    const conflict = await reloaded.lookupReceipt({ ...receipt, binding: 'other-binding' });
    expect(conflict).toEqual({ status: 'conflict', record });
    await expect(
      reloaded.lookupReceipt({ clientId: 'client-1', transactionId: 99 }),
    ).resolves.toEqual({ status: 'missing' });
  });

  test('replays an accepted receipt across restart without writing a second record', async () => {
    const dataDir = await tempDataDir();
    const journal = new LearningJournal({ dataDir, now: () => t0 });
    const receipt = identity(1);
    const first = acceptedOutcome(
      await journal.commitMutation({
        receipt,
        events: [conceptUpsert('a', 'Alpha')],
        syncId: 5,
      }),
    );
    await journal.close();

    const restarted = new LearningJournal({ dataDir, now: () => t0 + 1000 });
    const replay = await restarted.commitMutation({
      receipt,
      events: [conceptUpsert('a', 'Different')],
      syncId: 9,
    });
    expect(replay).toEqual({ status: 'replayed', record: first });
    const conflict = await restarted.commitMutation({
      receipt: { ...receipt, binding: 'changed-binding' },
      events: [conceptUpsert('a', 'Alpha')],
      syncId: 10,
    });
    expect(conflict).toEqual({ status: 'conflict', record: first });
    expect(await readLines(restarted.journalPath)).toHaveLength(1);
    expect(restarted.maxSyncId).toBe(5);
  });

  test('persists max sync id for local core writes and enforces monotonic positions', async () => {
    const dataDir = await tempDataDir();
    const journal = new LearningJournal({ dataDir, now: () => t0 });
    const first = acceptedOutcome(
      await journal.commitMutation({
        receipt: null,
        events: [conceptUpsert('a', 'Alpha')],
        syncId: 4,
      }),
    );
    expect(first).toMatchObject({ receipt: null, syncId: 4, maxSyncId: 4 });
    await expect(
      journal.commitMutation({
        receipt: null,
        events: [conceptUpsert('b', 'Beta')],
        syncId: 4,
      }),
    ).rejects.toMatchObject({ code: 'sequence' });
    await expect(
      journal.commitMutation({
        receipt: null,
        events: [conceptUpsert('b', 'Beta')],
        syncId: 3,
      }),
    ).rejects.toMatchObject({ code: 'sequence' });

    const gap = acceptedOutcome(
      await journal.commitMutation({
        receipt: null,
        events: [conceptUpsert('b', 'Beta')],
        syncId: 10,
      }),
    );
    expect(gap.maxSyncId).toBe(10);
    const reloaded = await new LearningJournal({ dataDir }).load();
    expect(reloaded.maxSyncId).toBe(10);
    const nextLocal = await new LearningJournal({ dataDir }).append(conceptUpsert('c', 'Gamma'));
    expect(nextLocal.syncId).toBe(11);
    expect(nextLocal.maxSyncId).toBe(11);
  });

  test('commits definitive refusals separately from accepted sync positions', async () => {
    const dataDir = await tempDataDir();
    const journal = new LearningJournal({ dataDir, now: () => t0 });
    const accepted = acceptedOutcome(
      await journal.commitMutation({
        receipt: identity(1),
        events: [conceptUpsert('a', 'Alpha')],
        syncId: 3,
      }),
    );
    const refusedReceipt = identity(2);
    const refused = refusedOutcome(
      await journal.commitRefusal({ receipt: refusedReceipt, error: refusalError() }),
    );
    expect(refused).toMatchObject({
      schemaVersion: LEARNING_JOURNAL_SCHEMA_VERSION,
      seq: 2,
      outcome: 'refused',
      events: [],
      syncId: null,
      maxSyncId: 3,
      receipt: refusedReceipt,
      error: refusalError(),
    });
    expect(journal.maxSyncId).toBe(3);
    expect(await readLines(journal.journalPath)).toHaveLength(2);

    const replay = await journal.commitRefusal({
      receipt: refusedReceipt,
      error: refusalError(),
    });
    expect(replay).toEqual({ status: 'replayed', record: refused });
    const conflict = await journal.commitRefusal({
      receipt: { ...refusedReceipt, binding: 'other' },
      error: refusalError(),
    });
    expect(conflict).toEqual({ status: 'conflict', record: refused });
    const acceptedReplay = await journal.commitRefusal({
      receipt: identity(1),
      error: refusalError(),
    });
    expect(acceptedReplay).toEqual({ status: 'replayed', record: accepted });
    const refusedReplay = await journal.commitMutation({
      receipt: refusedReceipt,
      events: [conceptUpsert('b', 'Beta')],
      syncId: 4,
    });
    expect(refusedReplay).toEqual({ status: 'replayed', record: refused });
    expect(await readLines(journal.journalPath)).toHaveLength(2);

    const reloaded = new LearningJournal({ dataDir });
    await expect(reloaded.lookupReceipt(refusedReceipt)).resolves.toEqual({
      status: 'refused',
      record: refused,
    });
    const nextAccepted = acceptedOutcome(
      await reloaded.commitMutation({
        receipt: identity(3),
        events: [conceptUpsert('b', 'Beta')],
        syncId: 4,
      }),
    );
    expect(nextAccepted.maxSyncId).toBe(4);
  });

  test('flattens multi-event mutations with shared seq and recordedAt', async () => {
    const dataDir = await tempDataDir();
    const journal = new LearningJournal({ dataDir, now: () => t0 });
    const events = [conceptUpsert('a', 'Alpha'), prerequisitesSet('a', [])];
    const record = acceptedOutcome(
      await journal.commitMutation({
        receipt: identity(1),
        events,
        syncId: 1,
      }),
    );
    expect(record.events).toEqual(events);
    const loaded = await new LearningJournal({ dataDir }).load();
    expect(loaded.events).toHaveLength(2);
    expect(loaded.events[0]).toMatchObject({
      schemaVersion: 1,
      seq: record.seq,
      recordedAt: record.recordedAt,
      ...events[0],
    });
    expect(loaded.events[1]).toMatchObject({
      schemaVersion: 1,
      seq: record.seq,
      recordedAt: record.recordedAt,
      ...events[1],
    });
  });

  test('rejects malformed receipts, events, errors and sync positions without writing', async () => {
    const dataDir = await tempDataDir();
    const journal = new LearningJournal({ dataDir });
    await expect(
      journal.commitMutation({
        receipt: identity(1),
        events: [],
        syncId: 1,
      }),
    ).rejects.toMatchObject({ code: 'invalid_event' });
    await expect(
      journal.commitMutation({
        receipt: identity(1),
        events: [{ type: 'unknown', payload: {} } as unknown as LearningJournalEvent],
        syncId: 1,
      }),
    ).rejects.toMatchObject({ code: 'invalid_event' });
    await expect(
      journal.commitMutation({
        receipt: { clientId: '', transactionId: 1, binding: 'b' },
        events: [conceptUpsert('a')],
        syncId: 1,
      }),
    ).rejects.toMatchObject({ code: 'invalid_receipt' });
    await expect(
      journal.commitMutation({
        receipt: identity(1),
        events: [conceptUpsert('a')],
        syncId: -1,
      }),
    ).rejects.toMatchObject({ code: 'invalid_event' });
    await expect(
      journal.commitRefusal({
        receipt: { clientId: 'client-1', transactionId: -1, binding: 'b' },
        error: refusalError(),
      }),
    ).rejects.toMatchObject({ code: 'invalid_receipt' });
    await expect(
      journal.commitRefusal({
        receipt: identity(1),
        error: { code: 'not-a-code', message: 'x', retryable: false } as never,
      }),
    ).rejects.toMatchObject({ code: 'invalid_event' });
    expect(journal.lastSeq).toBe(0);
    expect(journal.maxSyncId).toBe(0);
  });

  test('repairs a partial v2 crash tail and keeps committed receipts readable', async () => {
    const dataDir = await tempDataDir();
    const journal = new LearningJournal({ dataDir, now: () => t0 });
    const receipt = identity(1);
    const first = acceptedOutcome(
      await journal.commitMutation({
        receipt,
        events: [conceptUpsert('a', 'Équation 😀')],
        syncId: 2,
      }),
    );
    await journal.close();
    const valid = await readFile(journal.journalPath, 'utf8');
    const partial = '{"schemaVersion":2,"seq":2,"outcome":"accepted","events":[{"type":"concept';
    await writeJournal(dataDir, `${valid}${partial}`);

    const recovered = new LearningJournal({ dataDir, now: () => t0 });
    const loaded = await recovered.load();
    expect(loaded.entries).toEqual([first]);
    expect(loaded.lastSeq).toBe(1);
    expect(loaded.maxSyncId).toBe(2);
    expect(loaded.needsSeparator).toBe(true);
    await expect(recovered.lookupReceipt(receipt)).resolves.toEqual({
      status: 'accepted',
      record: first,
    });
    const next = acceptedOutcome(
      await recovered.commitMutation({
        receipt: identity(2),
        events: [conceptUpsert('b', 'Beta')],
        syncId: 3,
      }),
    );
    expect(next.seq).toBe(2);
    const raw = await readFile(recovered.journalPath, 'utf8');
    expect(raw).not.toContain(partial);
    const reloaded = await new LearningJournal({ dataDir }).load();
    expect(reloaded.entries.map((entry) => entry.seq)).toEqual([1, 2]);
    expect(reloaded.needsSeparator).toBe(false);
  });

  test('resolves an ambiguous commit by identity on fresh disk recovery', async () => {
    const dataDir = await tempDataDir();
    const committed = new LearningJournal({ dataDir, now: () => t0 });
    const stale = new LearningJournal({ dataDir, now: () => t0 });
    await stale.load();
    const receipt = identity(7);
    const record = acceptedOutcome(
      await committed.commitMutation({
        receipt,
        events: [conceptUpsert('a', 'Alpha')],
        syncId: 12,
      }),
    );
    const recovered = await stale.recoverCommit(receipt);
    expect(recovered).toEqual({ status: 'accepted', record });
    const retry = await stale.commitMutation({
      receipt,
      events: [conceptUpsert('a', 'Alpha')],
      syncId: 13,
    });
    expect(retry).toEqual({ status: 'replayed', record });
    expect(await readLines(committed.journalPath)).toHaveLength(1);

    const secondReceipt = identity(8);
    const second = acceptedOutcome(
      await committed.commitMutation({
        receipt: secondReceipt,
        events: [conceptUpsert('b', 'Beta')],
        syncId: 14,
      }),
    );
    expect(stale.maxSyncId).toBe(12);
    await stale.reload();
    expect(stale.maxSyncId).toBe(14);
    await expect(stale.lookupReceipt(secondReceipt)).resolves.toEqual({
      status: 'accepted',
      record: second,
    });
  });

  test('bounds the hot receipt cache and rebuilds lookups from the retained journal', async () => {
    const dataDir = await tempDataDir();
    const journal = new LearningJournal({ dataDir, now: () => t0, receiptCacheSize: 1 });
    const receipts = [identity(1), identity(2), identity(3)];
    const records = [];
    for (const [index, receipt] of receipts.entries()) {
      records.push(
        acceptedOutcome(
          await journal.commitMutation({
            receipt,
            events: [conceptUpsert(`c${index}`, `Concept ${index}`)],
            syncId: index + 1,
          }),
        ),
      );
    }
    for (const [index, receipt] of receipts.entries()) {
      await expect(journal.lookupReceipt(receipt)).resolves.toEqual({
        status: 'accepted',
        record: records[index],
      });
    }
    await journal.close();
    const reloaded = new LearningJournal({ dataDir, receiptCacheSize: 1 });
    for (const [index, receipt] of receipts.entries()) {
      await expect(reloaded.lookupReceipt(receipt)).resolves.toEqual({
        status: 'accepted',
        record: records[index],
      });
    }
  });

  test('direct-reads evicted Unicode records by offset across CRLF line endings and appends', async () => {
    const dataDir = await tempDataDir();
    const journal = new LearningJournal({ dataDir, now: () => t0 });
    const firstReceipt = identity(1);
    const secondReceipt = identity(2);
    const first = acceptedOutcome(
      await journal.commitMutation({
        receipt: firstReceipt,
        events: [conceptUpsert('a', 'Équation 😀')],
        syncId: 1,
      }),
    );
    const second = acceptedOutcome(
      await journal.commitMutation({
        receipt: secondReceipt,
        events: [conceptUpsert('b', '日本語')],
        syncId: 2,
      }),
    );
    await journal.close();
    const raw = await readFile(journal.journalPath, 'utf8');
    await writeJournal(dataDir, raw.replace(/\n/g, '\r\n'));

    const loaded = new LearningJournal({ dataDir, receiptCacheSize: 1 });
    const result = await loaded.load();
    expect(result.entries).toEqual([first, second]);
    await expect(loaded.lookupReceipt(firstReceipt)).resolves.toEqual({
      status: 'accepted',
      record: first,
    });
    await expect(loaded.lookupReceipt(secondReceipt)).resolves.toEqual({
      status: 'accepted',
      record: second,
    });
    await expect(loaded.lookupReceipt(firstReceipt)).resolves.toEqual({
      status: 'accepted',
      record: first,
    });

    const thirdReceipt = identity(3);
    const third = acceptedOutcome(
      await loaded.commitMutation({
        receipt: thirdReceipt,
        events: [conceptUpsert('c', 'Über')],
        syncId: 3,
      }),
    );
    await expect(loaded.lookupReceipt(thirdReceipt)).resolves.toEqual({
      status: 'accepted',
      record: third,
    });
    await expect(loaded.lookupReceipt(firstReceipt)).resolves.toEqual({
      status: 'accepted',
      record: first,
    });
    const reloaded = await new LearningJournal({ dataDir }).load();
    expect(reloaded.entries).toEqual([first, second, third]);
  });

  test('answers misses and retirement checks from the index without scanning or reading the log', async () => {
    const dataDir = await tempDataDir();
    const journal = new LearningJournal({ dataDir, now: () => t0 });
    await journal.commitMutation({
      receipt: identity(1),
      events: [conceptUpsert('a', 'Équation 😀')],
      syncId: 1,
    });
    await journal.commitSessionRetired({ clientId: 'retired-client' });
    await journal.close();

    const loaded = new LearningJournal({ dataDir });
    await loaded.load();
    const hiddenPath = join(dataDir, 'learning', 'journal.hidden');
    await rename(loaded.journalPath, hiddenPath);
    await mkdir(loaded.journalPath);

    await expect(
      loaded.lookupReceipt({ clientId: 'client-1', transactionId: 99 }),
    ).resolves.toEqual({ status: 'missing' });
    await expect(
      loaded.lookupReceipt({ clientId: 'retired-client', transactionId: 5 }),
    ).resolves.toEqual({ status: 'retired', clientId: 'retired-client' });
    await expect(loaded.isSessionRetired('retired-client')).resolves.toBe(true);
    await expect(loaded.isSessionRetired('client-1')).resolves.toBe(false);
    await expect(loaded.lookupReceipt(identity(1))).rejects.toMatchObject({ code: 'io' });
  });
});

describe('session retirement fences', () => {
  test('persists session fences, resolves existing receipts and rejects new ones', async () => {
    const dataDir = await tempDataDir();
    const journal = new LearningJournal({ dataDir, now: () => t0 });
    const prior = acceptedOutcome(
      await journal.commitMutation({
        receipt: identity(1, { clientId: 'old-session' }),
        events: [conceptUpsert('a')],
        syncId: 1,
      }),
    );
    const retired = await journal.commitSessionRetired({
      clientId: 'old-session',
      reason: 'migration',
    });
    expect(retired).toMatchObject({
      schemaVersion: LEARNING_JOURNAL_SCHEMA_VERSION,
      seq: 2,
      outcome: 'session_retired',
      clientId: 'old-session',
      reason: 'migration',
      syncId: null,
      maxSyncId: 1,
    });
    const again = await journal.commitSessionRetired({ clientId: 'old-session' });
    expect(again).toEqual(retired);
    expect(await readLines(journal.journalPath)).toHaveLength(2);
    await expect(journal.isSessionRetired('old-session')).resolves.toBe(true);
    await expect(journal.isSessionRetired('other-session')).resolves.toBe(false);
    await expect(
      journal.lookupReceipt({ clientId: 'old-session', transactionId: 1, binding: 'binding-1' }),
    ).resolves.toEqual({ status: 'accepted', record: prior });
    await expect(
      journal.lookupReceipt({ clientId: 'old-session', transactionId: 2 }),
    ).resolves.toEqual({ status: 'retired', clientId: 'old-session' });
    await expect(
      journal.commitMutation({
        receipt: identity(2, { clientId: 'old-session' }),
        events: [conceptUpsert('b')],
        syncId: 2,
      }),
    ).resolves.toEqual({ status: 'retired', clientId: 'old-session' });
    await expect(
      journal.commitRefusal({
        receipt: identity(3, { clientId: 'old-session' }),
        error: refusalError(),
      }),
    ).resolves.toEqual({ status: 'retired', clientId: 'old-session' });
    expect(await readLines(journal.journalPath)).toHaveLength(2);

    const reloaded = new LearningJournal({ dataDir });
    await expect(reloaded.load()).resolves.toMatchObject({ lastSeq: 2, maxSyncId: 1 });
    await expect(reloaded.isSessionRetired('old-session')).resolves.toBe(true);
    await expect(
      reloaded.lookupReceipt({ clientId: 'old-session', transactionId: 2 }),
    ).resolves.toEqual({ status: 'retired', clientId: 'old-session' });
    const fresh = acceptedOutcome(
      await reloaded.commitMutation({
        receipt: identity(4, { clientId: 'new-session' }),
        events: [conceptUpsert('c')],
        syncId: 2,
      }),
    );
    expect(fresh.seq).toBe(3);
    expect(fresh.maxSyncId).toBe(2);
  });
});

describe('v1 migration, pre-upgrade backup and version guards', () => {
  test('snapshots the untouched v1 store before the first v2 write and preserves the prefix', async () => {
    const dataDir = await tempDataDir();
    const v1Journal = `${rawRecord(1, iso(t0), 'a')}\n${rawRecord(2, iso(t0 + 500), 'b')}\n`;
    const v1Snapshot = JSON.stringify({
      schemaVersion: 1,
      journalSeq: 1,
      state: validState('a'),
    });
    await writeJournal(dataDir, v1Journal);
    await writeSnapshot(dataDir, v1Snapshot);

    const journal = new LearningJournal({ dataDir, now: () => t0 + 2000 });
    const loaded = await journal.load();
    expect(loaded.migratedFromV1).toBe(true);
    expect(loaded.requiresVersionedSession).toBe(true);
    expect(loaded.events.map((event) => [event.seq, event.recordedAt])).toEqual([
      [1, iso(t0)],
      [2, iso(t0 + 500)],
    ]);
    expect(loaded.maxSyncId).toBe(0);
    expect(loaded.snapshot).toEqual({
      schemaVersion: LEARNING_SNAPSHOT_SCHEMA_VERSION,
      journalSeq: 1,
      maxSyncId: 0,
      state: validState('a'),
    });
    const backup = loaded.preUpgradeBackup;
    expect(backup).not.toBeNull();
    if (backup === null) throw new Error('Expected pre-upgrade backup');
    expect(await readFile(backup.journalPath, 'utf8')).toBe(v1Journal);
    expect(backup.snapshotPath).not.toBeNull();
    if (backup.snapshotPath === null) throw new Error('Expected backed up snapshot');
    expect(await readFile(backup.snapshotPath, 'utf8')).toBe(v1Snapshot);
    expect(JSON.parse(await readFile(backup.manifestPath, 'utf8')) as unknown).toMatchObject({
      schemaVersion: 1,
      journalSeq: 2,
      snapshotPresent: true,
    });
    expect(await readFile(journal.journalPath, 'utf8')).toBe(v1Journal);

    const receipt = identity(1);
    const committed = acceptedOutcome(
      await journal.commitMutation({
        receipt,
        events: [conceptUpsert('c')],
        syncId: 1,
      }),
    );
    expect(committed.seq).toBe(3);
    const raw = await readFile(journal.journalPath, 'utf8');
    expect(raw.startsWith(v1Journal)).toBe(true);
    expect(await readFile(backup.journalPath, 'utf8')).toBe(v1Journal);
    expect(await readFile(backup.snapshotPath, 'utf8')).toBe(v1Snapshot);

    const restarted = new LearningJournal({ dataDir });
    const reloaded = await restarted.load();
    expect(reloaded.requiresVersionedSession).toBe(true);
    expect(reloaded.migratedFromV1).toBe(true);
    expect(reloaded.preUpgradeBackup).toEqual(backup);
    expect(reloaded.maxSyncId).toBe(1);
    await expect(restarted.lookupReceipt(receipt)).resolves.toEqual({
      status: 'accepted',
      record: committed,
    });
  });

  test('reuses an existing pre-upgrade backup across interrupted upgrades', async () => {
    const dataDir = await tempDataDir();
    const v1Journal = `${rawRecord(1)}\n`;
    await writeJournal(dataDir, v1Journal);

    const first = await new LearningJournal({ dataDir, now: () => t0 }).load();
    const backup = first.preUpgradeBackup;
    if (backup === null) throw new Error('Expected pre-upgrade backup');
    const manifestBefore = await readFile(backup.manifestPath, 'utf8');
    const secondJournal = new LearningJournal({ dataDir, now: () => t0 + 5000 });
    const second = await secondJournal.load();
    expect(second.preUpgradeBackup).toEqual(backup);
    expect(await readFile(backup.manifestPath, 'utf8')).toBe(manifestBefore);
    expect(await readFile(backup.journalPath, 'utf8')).toBe(v1Journal);

    await secondJournal.append(conceptUpsert('b', 'Beta'));
    const third = await new LearningJournal({ dataDir, now: () => t0 + 9000 }).load();
    expect(third.requiresVersionedSession).toBe(true);
    expect(third.preUpgradeBackup).toEqual(backup);
    expect(await readFile(backup.journalPath, 'utf8')).toBe(v1Journal);
    expect(await readFile(backup.manifestPath, 'utf8')).toBe(manifestBefore);
  });

  test('fresh stores do not require versioned sessions or pre-upgrade backups', async () => {
    const dataDir = await tempDataDir();
    const journal = new LearningJournal({ dataDir });
    const loaded = await journal.load();
    expect(loaded.requiresVersionedSession).toBe(false);
    expect(loaded.migratedFromV1).toBe(false);
    expect(loaded.preUpgradeBackup).toBeNull();
    expect(loaded.entries).toEqual([]);
  });

  test('accepts a legacy v1 snapshot and ignores malformed, stale and ahead snapshots', async () => {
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

    await writeSnapshot(
      dataDir,
      JSON.stringify({ schemaVersion: 1, journalSeq: 1, state: validState('a') }),
    );
    const legacy = await new LearningJournal({ dataDir, onError }).load();
    expect(legacy.snapshot).toEqual({
      schemaVersion: LEARNING_SNAPSHOT_SCHEMA_VERSION,
      journalSeq: 1,
      maxSyncId: 0,
      state: validState('a'),
    });
  });

  test('refuses newer snapshot and journal schema versions before mutation', async () => {
    const dataDir = await tempDataDir();
    await writeJournal(dataDir, `${rawRecord(1)}\n`);
    await writeSnapshot(
      dataDir,
      JSON.stringify({ schemaVersion: 3, journalSeq: 1, maxSyncId: 0, state: validState() }),
    );
    await expect(new LearningJournal({ dataDir }).load()).rejects.toBeInstanceOf(
      LearningSchemaError,
    );
    const entries = await readdir(join(dataDir, 'learning'));
    expect(entries).not.toContain('pre-upgrade');

    const journalDir = await tempDataDir();
    const newer = { ...rawRecordObject(1), schemaVersion: LEARNING_JOURNAL_SCHEMA_VERSION + 1 };
    await writeJournal(journalDir, `${JSON.stringify(newer)}\n`);
    await expect(new LearningJournal({ dataDir: journalDir }).load()).rejects.toBeInstanceOf(
      LearningSchemaError,
    );
  });
});

describe('learning snapshots and positions', () => {
  test('writes v2 atomic snapshots with max sync position and loads snapshot plus tail', async () => {
    const dataDir = await tempDataDir();
    const journal = new LearningJournal({ dataDir, now: () => t0 });
    await journal.append(conceptUpsert('a', 'Alpha'));
    await journal.append(prerequisitesSet('a', []));
    await journal.append(conceptUpsert('b', 'Beta'));

    const snapshot = await journal.writeSnapshot(1, validState('a'));
    expect(snapshot).toMatchObject({
      schemaVersion: LEARNING_SNAPSHOT_SCHEMA_VERSION,
      journalSeq: 1,
      maxSyncId: 3,
    });
    const entries = await readdir(join(dataDir, 'learning'));
    expect(entries.filter((entry) => entry.includes('.tmp-'))).toEqual([]);

    const boundary = await journal.writeSnapshot(2, validState('a'), 2);
    expect(boundary.maxSyncId).toBe(2);
    await expect(journal.writeSnapshot(2, validState('a'), 4)).rejects.toMatchObject({
      code: 'invalid_snapshot',
    });

    const second = await journal.writeSnapshot(2, validState('a'));
    expect(second.journalSeq).toBe(2);
    expect(second.maxSyncId).toBe(3);
    const entriesAfter = await readdir(join(dataDir, 'learning'));
    expect(entriesAfter.filter((entry) => entry.includes('.tmp-'))).toEqual([]);

    const reloaded = new LearningJournal({ dataDir });
    const loaded = await reloaded.load();
    expect(loaded.snapshot).toEqual(second);
    expect(loaded.events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(loaded.lastSeq).toBe(3);
    expect(loaded.maxSyncId).toBe(3);
  });

  test('preserves receipts across compaction and reloads from the retained journal', async () => {
    const dataDir = await tempDataDir();
    const journal = new LearningJournal({ dataDir, now: () => t0 });
    const accepted = acceptedOutcome(
      await journal.commitMutation({
        receipt: identity(1),
        events: [conceptUpsert('a')],
        syncId: 1,
      }),
    );
    const refused = refusedOutcome(
      await journal.commitRefusal({ receipt: identity(2), error: refusalError() }),
    );
    await journal.writeSnapshot(2, validState('a'), 1);
    await journal.close();

    const lines = await readLines(journal.journalPath);
    expect(lines).toHaveLength(2);
    const reloaded = new LearningJournal({ dataDir });
    const loaded = await reloaded.load();
    expect(loaded.snapshot?.journalSeq).toBe(2);
    expect(loaded.snapshot?.maxSyncId).toBe(1);
    await expect(reloaded.lookupReceipt(identity(1))).resolves.toEqual({
      status: 'accepted',
      record: accepted,
    });
    await expect(reloaded.lookupReceipt(identity(2))).resolves.toEqual({
      status: 'refused',
      record: refused,
    });
  });

  test('ignores snapshot max sync position ahead of the journal and validates snapshot bounds', async () => {
    const dataDir = await tempDataDir();
    await writeJournal(dataDir, `${rawRecord(1)}\n`);
    const warnings: string[] = [];
    await writeSnapshot(
      dataDir,
      JSON.stringify({
        schemaVersion: LEARNING_SNAPSHOT_SCHEMA_VERSION,
        journalSeq: 1,
        maxSyncId: 5,
        state: validState(),
      }),
    );
    const ahead = await new LearningJournal({
      dataDir,
      onError: (error) => warnings.push(String(error)),
    }).load();
    expect(ahead.snapshot).toBeNull();
    expect(ahead.warnings[0]).toContain('ahead of the journal sync position');

    const journal = new LearningJournal({ dataDir });
    await journal.append(conceptUpsert('a', 'Alpha'));
    await expect(journal.writeSnapshot(3, validState())).rejects.toMatchObject({
      code: 'invalid_snapshot',
    });
    await expect(journal.writeSnapshot(-1, validState())).rejects.toMatchObject({
      code: 'invalid_snapshot',
    });
    const malformedState: unknown = { concepts: [{ id: 'a' }] };
    await expect(
      journal.writeSnapshot(2, malformedState as LearningSnapshot['state']),
    ).rejects.toMatchObject({ code: 'invalid_snapshot' });
  });
});

describe('journal validation and read-only receipt lookup', () => {
  test('validates clean stores without writing or migrating', async () => {
    const v1Dir = await tempDataDir();
    const v1Journal = `${rawRecord(1)}\n${rawRecord(2)}\n`;
    await writeJournal(v1Dir, v1Journal);
    const validated = await validateLearningJournal(v1Dir);
    expect(validated.entries).toHaveLength(2);
    expect(validated.requiresVersionedSession).toBe(true);
    expect(validated.maxSyncId).toBe(0);
    expect(validated.preUpgradeBackup).toBeNull();
    expect(await readdir(join(v1Dir, 'learning'))).toEqual(['journal.jsonl']);
    await expect(
      readFile(join(v1Dir, 'learning', 'pre-upgrade', 'v1', 'manifest.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    const v2Dir = await tempDataDir();
    const journal = new LearningJournal({ dataDir: v2Dir, now: () => t0 });
    const receipt = identity(1);
    const record = acceptedOutcome(
      await journal.commitMutation({
        receipt,
        events: [conceptUpsert('a')],
        syncId: 3,
      }),
    );
    const refused = refusedOutcome(
      await journal.commitRefusal({ receipt: identity(2), error: refusalError() }),
    );
    const validatedV2 = await validateLearningJournal(v2Dir);
    expect(validatedV2.entries).toEqual([record, refused]);
    expect(validatedV2.maxSyncId).toBe(3);
    await expect(validateLearningJournal(v2Dir)).resolves.toMatchObject({ lastSeq: 2 });
    await expect(
      lookupLearningReceipt(v2Dir, {
        clientId: receipt.clientId,
        transactionId: 1,
        binding: 'binding-1',
      }),
    ).resolves.toEqual({ status: 'accepted', record });
    await expect(
      lookupLearningReceipt(v2Dir, { clientId: 'client-1', transactionId: 2 }),
    ).resolves.toEqual({ status: 'refused', record: refused });
    await expect(
      lookupLearningReceipt(v2Dir, { clientId: 'client-1', transactionId: 9 }),
    ).resolves.toEqual({ status: 'missing' });
    expect(await readLines(journal.journalPath)).toHaveLength(2);
  });

  test('rejects unterminated tails, duplicate receipts and malformed v2 envelopes during validation', async () => {
    const fragmentDir = await tempDataDir();
    await writeJournal(fragmentDir, `${rawRecord(1)}\n{"schemaVersion":2,"seq":2`);
    await expect(validateLearningJournal(fragmentDir)).rejects.toMatchObject({
      code: 'malformed',
    });

    const unterminatedDir = await tempDataDir();
    await writeJournal(unterminatedDir, rawRecord(1));
    await expect(validateLearningJournal(unterminatedDir)).rejects.toMatchObject({
      code: 'malformed',
    });

    const duplicateDir = await tempDataDir();
    const journal = new LearningJournal({ dataDir: duplicateDir, now: () => t0 });
    const first = acceptedOutcome(
      await journal.commitMutation({
        receipt: identity(1),
        events: [conceptUpsert('a')],
        syncId: 1,
      }),
    );
    await journal.close();
    const duplicate = {
      ...first,
      seq: first.seq + 1,
      syncId: 2,
      maxSyncId: 2,
    };
    await writeJournal(duplicateDir, `${JSON.stringify(first)}\n${JSON.stringify(duplicate)}\n`);
    await expect(validateLearningJournal(duplicateDir)).rejects.toMatchObject({
      code: 'malformed',
    });
    await expect(new LearningJournal({ dataDir: duplicateDir }).load()).rejects.toMatchObject({
      code: 'malformed',
    });
  });
});

describe('learning journal flush and close', () => {
  test('flushes pending commits and rejects later operations after close', async () => {
    const dataDir = await tempDataDir();
    const journal = new LearningJournal({ dataDir, now: () => t0 });
    const pending = journal.commitMutation({
      receipt: identity(1),
      events: [conceptUpsert('a', 'Alpha')],
      syncId: 1,
    });
    const closing = journal.close();
    const [outcome] = await Promise.all([pending, closing]);
    expect(acceptedOutcome(outcome).seq).toBe(1);

    const raw = await readFile(journal.journalPath, 'utf8');
    expect(raw.trimEnd().split('\n')).toHaveLength(1);
    await expect(
      journal.commitMutation({
        receipt: identity(2),
        events: [conceptUpsert('b', 'Beta')],
        syncId: 2,
      }),
    ).rejects.toMatchObject({ code: 'closed' });
    await expect(
      journal.commitRefusal({ receipt: identity(2), error: refusalError() }),
    ).rejects.toMatchObject({ code: 'closed' });
    await expect(journal.append(conceptUpsert('b', 'Beta'))).rejects.toMatchObject({
      code: 'closed',
    });
    await expect(journal.writeSnapshot(1, validState())).rejects.toMatchObject({ code: 'closed' });
    await expect(journal.load()).rejects.toMatchObject({ code: 'closed' });
    await expect(
      journal.lookupReceipt({ clientId: 'client-1', transactionId: 1 }),
    ).rejects.toMatchObject({ code: 'closed' });
    await expect(journal.isSessionRetired('client-1')).rejects.toMatchObject({ code: 'closed' });
    await expect(journal.close()).resolves.toBeUndefined();
  });

  test('flush waits for queued commits and snapshot writes', async () => {
    const dataDir = await tempDataDir();
    const journal = new LearningJournal({ dataDir, now: () => t0 });
    await journal.append(conceptUpsert('a', 'Alpha'));
    const pendingSnapshot = journal.writeSnapshot(1, validState());
    const pendingCommit = journal.commitMutation({
      receipt: identity(1),
      events: [conceptUpsert('b', 'Beta')],
      syncId: 2,
    });
    await journal.flush();
    const [snapshot, outcome] = await Promise.all([pendingSnapshot, pendingCommit]);
    expect(snapshot.journalSeq).toBe(1);
    expect(acceptedOutcome(outcome).seq).toBe(2);
    expect(journal.maxSyncId).toBe(2);
  });
});
