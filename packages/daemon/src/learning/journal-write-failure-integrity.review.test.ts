import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type * as FsPromises from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { LearningJournal } from './journal.js';
import { createInitialState, replayEvents } from './model.js';

const t0 = Date.parse('2026-01-01T00:00:00.000Z');
const dirs: string[] = [];

const fsHook = vi.hoisted(() => ({
  failWritePath: null as string | null,
  failSyncPath: null as string | null,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  const open = (async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args);
    const path = String(args[0]);
    return new Proxy(handle, {
      get(target, property) {
        if (property === 'writeFile') {
          return async (...writeArgs: Parameters<FileHandle['writeFile']>) => {
            if (fsHook.failWritePath !== null && path.includes(fsHook.failWritePath)) {
              fsHook.failWritePath = null;
              throw new Error('injected journal write failure');
            }
            return target.writeFile(...writeArgs);
          };
        }
        if (property === 'sync') {
          return async () => {
            if (fsHook.failSyncPath !== null && path.includes(fsHook.failSyncPath)) {
              fsHook.failSyncPath = null;
              throw new Error('injected journal sync failure');
            }
            await target.sync();
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as FileHandle;
  }) as typeof actual.open;
  return { ...actual, open };
});

async function tempDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-journal-write-failure-review-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  fsHook.failWritePath = null;
  fsHook.failSyncPath = null;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const firstIdentity = { clientId: 'client-1', transactionId: 1, binding: 'binding-1' };
const secondIdentity = { clientId: 'client-1', transactionId: 2, binding: 'binding-2' };

function conceptEvent(id: string, title: string) {
  return {
    type: 'concept.upserted' as const,
    payload: { concept: { id, title, topic: 'general' } },
  };
}

describe('journal write failure state integrity', () => {
  test('does not advance sequence or index when an append fails before writing', async () => {
    const dataDir = await tempDataDir();
    const journal = new LearningJournal({ dataDir, now: () => t0, onError: () => {} });
    await journal.commitMutation({
      receipt: firstIdentity,
      events: [conceptEvent('a', 'Alpha')],
      syncId: 1,
    });
    fsHook.failWritePath = 'journal.jsonl';

    await expect(
      journal.commitMutation({
        receipt: secondIdentity,
        events: [conceptEvent('b', 'Beta')],
        syncId: 2,
      }),
    ).rejects.toMatchObject({ name: 'LearningJournalError', code: 'io' });
    expect(journal.lastSeq).toBe(1);
    expect(journal.maxSyncId).toBe(1);
    expect(journal.loaded).toBe(false);

    await expect(journal.lookupReceipt(secondIdentity)).resolves.toEqual({ status: 'missing' });
    expect(journal.loaded).toBe(true);
    expect(journal.lastSeq).toBe(1);
    expect(journal.maxSyncId).toBe(1);

    const committed = await journal.commitMutation({
      receipt: secondIdentity,
      events: [conceptEvent('b', 'Beta')],
      syncId: 2,
    });
    expect(committed).toMatchObject({ status: 'committed', record: { seq: 2, syncId: 2 } });
    await journal.close();

    const reopened = new LearningJournal({ dataDir });
    const loaded = await reopened.load();
    expect(loaded.entries.map((entry) => entry.seq)).toEqual([1, 2]);
    await expect(reopened.lookupReceipt(firstIdentity)).resolves.toMatchObject({
      status: 'accepted',
      record: { seq: 1, syncId: 1 },
    });
    await expect(reopened.lookupReceipt(secondIdentity)).resolves.toMatchObject({
      status: 'accepted',
      record: { seq: 2, syncId: 2 },
    });
  });

  test('recovers a durable record after sync failure without duplicating or dropping it', async () => {
    const dataDir = await tempDataDir();
    const journal = new LearningJournal({ dataDir, now: () => t0, onError: () => {} });
    await journal.commitMutation({
      receipt: firstIdentity,
      events: [conceptEvent('a', 'Alpha')],
      syncId: 1,
    });
    fsHook.failSyncPath = 'journal.jsonl';

    await expect(
      journal.commitMutation({
        receipt: secondIdentity,
        events: [conceptEvent('b', 'Beta')],
        syncId: 2,
      }),
    ).rejects.toMatchObject({ name: 'LearningJournalError', code: 'io' });
    expect(journal.loaded).toBe(false);
    expect(journal.lastSeq).toBe(1);
    expect(journal.maxSyncId).toBe(1);

    await expect(journal.lookupReceipt(secondIdentity)).resolves.toMatchObject({
      status: 'accepted',
      record: { seq: 2, syncId: 2 },
    });
    expect(journal.lastSeq).toBe(2);
    expect(journal.maxSyncId).toBe(2);

    const retry = await journal.commitMutation({
      receipt: secondIdentity,
      events: [conceptEvent('b', 'Beta')],
      syncId: 2,
    });
    expect(retry).toMatchObject({ status: 'replayed', record: { seq: 2, syncId: 2 } });
    await journal.close();

    const reopened = new LearningJournal({ dataDir });
    const loaded = await reopened.load();
    expect(loaded.entries.map((entry) => entry.seq)).toEqual([1, 2]);
    const state = replayEvents(loaded.events, createInitialState());
    expect(Array.from(state.concepts.keys()).sort()).toEqual(['a', 'b']);
  });
});
