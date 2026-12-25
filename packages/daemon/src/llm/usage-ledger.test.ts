import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { TaskRecord, TaskUsage } from '@ophinion/protocol/llm/descriptor';
import {
  TaskStore,
  canonicalJson,
  hashTaskPayload,
  nodeTaskStoreFs,
  sha256Hex,
  type TaskStoreErrorContext,
  type TaskStoreErrorReporter,
  type TaskStoreFs,
} from './task-store.js';
import {
  UnsupportedUsageLedgerSchemaVersionError,
  UsageLedger,
  UsageLedgerUnavailableError,
  usageDeltaKey,
} from './usage-ledger.js';
import { localDayKey } from './usage.js';

type TaskStoreOpenFlags = 'a' | 'w' | 'r';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-usage-ledger-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function dayMs(year: number, month: number, day: number, hour = 12): number {
  return new Date(year, month - 1, day, hour, 0, 0, 0).getTime();
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function makeUsage(costUsd: number | null, costKnown = true): TaskUsage {
  return {
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    costUsd,
    costKnown,
  };
}

const DAY_ONE = dayMs(2026, 1, 15);
const DAY_TWO = dayMs(2026, 1, 16);
const DAY_ONE_KEY = localDayKey(DAY_ONE);
const DAY_TWO_KEY = localDayKey(DAY_TWO);

function fsError(message: string, code: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

class FailAppendFs implements TaskStoreFs {
  failAppends = false;

  mkdir(path: string, options: { recursive: true }): Promise<void> {
    return nodeTaskStoreFs.mkdir(path, options);
  }

  readFile(path: string, encoding: 'utf8'): Promise<string> {
    return nodeTaskStoreFs.readFile(path, encoding);
  }

  async open(path: string, flags: TaskStoreOpenFlags) {
    const handle = await nodeTaskStoreFs.open(path, flags);
    if (flags !== 'a') return handle;
    return {
      writeFile: (data: string, encoding: 'utf8') => {
        if (this.failAppends) return Promise.reject(fsError('no space left', 'ENOSPC'));
        return handle.writeFile(data, encoding);
      },
      sync: () => handle.sync(),
      close: () => handle.close(),
    };
  }

  rename(oldPath: string, newPath: string): Promise<void> {
    return nodeTaskStoreFs.rename(oldPath, newPath);
  }

  unlink(path: string): Promise<void> {
    return nodeTaskStoreFs.unlink(path);
  }
}

class FailSyncAfterWriteFs implements TaskStoreFs {
  failSync = false;

  mkdir(path: string, options: { recursive: true }): Promise<void> {
    return nodeTaskStoreFs.mkdir(path, options);
  }

  readFile(path: string, encoding: 'utf8'): Promise<string> {
    return nodeTaskStoreFs.readFile(path, encoding);
  }

  async open(path: string, flags: TaskStoreOpenFlags) {
    const handle = await nodeTaskStoreFs.open(path, flags);
    if (flags !== 'a') return handle;
    return {
      writeFile: (data: string, encoding: 'utf8') => handle.writeFile(data, encoding),
      sync: () => {
        if (this.failSync) return Promise.reject(fsError('sync failed', 'EIO'));
        return handle.sync();
      },
      close: () => handle.close(),
    };
  }

  rename(oldPath: string, newPath: string): Promise<void> {
    return nodeTaskStoreFs.rename(oldPath, newPath);
  }

  unlink(path: string): Promise<void> {
    return nodeTaskStoreFs.unlink(path);
  }
}

class PartialAppendFailFs implements TaskStoreFs {
  failNextAppend = false;

  mkdir(path: string, options: { recursive: true }): Promise<void> {
    return nodeTaskStoreFs.mkdir(path, options);
  }

  readFile(path: string, encoding: 'utf8'): Promise<string> {
    return nodeTaskStoreFs.readFile(path, encoding);
  }

  async open(path: string, flags: TaskStoreOpenFlags) {
    const handle = await nodeTaskStoreFs.open(path, flags);
    if (flags !== 'a') return handle;
    return {
      writeFile: async (data: string, encoding: 'utf8') => {
        if (this.failNextAppend) {
          this.failNextAppend = false;
          await handle.writeFile(data.slice(0, 24), encoding);
          throw fsError('partial write failed', 'EIO');
        }
        return handle.writeFile(data, encoding);
      },
      sync: () => handle.sync(),
      close: () => handle.close(),
    };
  }

  rename(oldPath: string, newPath: string): Promise<void> {
    return nodeTaskStoreFs.rename(oldPath, newPath);
  }

  unlink(path: string): Promise<void> {
    return nodeTaskStoreFs.unlink(path);
  }
}

class FaultUsageFs implements TaskStoreFs {
  failUsageAppend = false;
  failSync = false;
  failOutboxWrites = false;
  appendAttempts = 0;

  constructor(private readonly inner: TaskStoreFs = nodeTaskStoreFs) {}

  mkdir(path: string, options: { recursive: true }): Promise<void> {
    return this.inner.mkdir(path, options);
  }

  readFile(path: string, encoding: 'utf8'): Promise<string> {
    return this.inner.readFile(path, encoding);
  }

  readdir(path: string): Promise<string[]> {
    if (!this.inner.readdir) return Promise.reject(fsError('ENOENT', 'ENOENT'));
    return this.inner.readdir(path);
  }

  async open(path: string, flags: TaskStoreOpenFlags) {
    if (flags === 'a' && path.endsWith('usage.log')) {
      this.appendAttempts += 1;
      if (this.failUsageAppend) {
        return {
          writeFile: () => Promise.reject(fsError('usage append failed', 'EIO')),
          sync: () => Promise.resolve(),
          close: () => Promise.resolve(),
        };
      }
      const handle = await this.inner.open(path, flags);
      return {
        writeFile: (data: string, encoding: 'utf8') => handle.writeFile(data, encoding),
        sync: () => {
          if (this.failSync) return Promise.reject(fsError('usage sync failed', 'EIO'));
          return handle.sync();
        },
        close: () => handle.close(),
      };
    }
    if (flags === 'w' && this.failOutboxWrites && path.includes('usage-outbox')) {
      return {
        writeFile: () => Promise.reject(fsError('outbox write failed', 'EIO')),
        sync: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
    }
    return this.inner.open(path, flags);
  }

  rename(oldPath: string, newPath: string): Promise<void> {
    return this.inner.rename(oldPath, newPath);
  }

  unlink(path: string): Promise<void> {
    return this.inner.unlink(path);
  }
}

class SpyFs implements TaskStoreFs {
  opens: Array<{ path: string; flags: string }> = [];
  renames: Array<{ from: string; to: string }> = [];
  syncCalls = 0;

  mkdir(path: string, options: { recursive: true }): Promise<void> {
    return nodeTaskStoreFs.mkdir(path, options);
  }

  readFile(path: string, encoding: 'utf8'): Promise<string> {
    return nodeTaskStoreFs.readFile(path, encoding);
  }

  async open(path: string, flags: TaskStoreOpenFlags) {
    this.opens.push({ path, flags });
    const handle = await nodeTaskStoreFs.open(path, flags);
    return {
      writeFile: (data: string, encoding: 'utf8') => handle.writeFile(data, encoding),
      sync: () => {
        this.syncCalls += 1;
        return handle.sync();
      },
      close: () => handle.close(),
    };
  }

  rename(oldPath: string, newPath: string): Promise<void> {
    this.renames.push({ from: oldPath, to: newPath });
    return nodeTaskStoreFs.rename(oldPath, newPath);
  }

  unlink(path: string): Promise<void> {
    return nodeTaskStoreFs.unlink(path);
  }
}

function collectingReporter(): {
  reporter: TaskStoreErrorReporter;
  errors: Array<{ error: unknown; context: TaskStoreErrorContext }>;
} {
  const errors: Array<{ error: unknown; context: TaskStoreErrorContext }> = [];
  return {
    reporter: (error, context) => errors.push({ error, context }),
    errors,
  };
}

function makeTask(overrides: Partial<TaskRecord> & { id: string }): TaskRecord {
  const request = overrides.request ?? {
    purpose: 'grading',
    messages: [{ role: 'user', content: `task ${overrides.id}` }],
  };
  return {
    callerId: 'caller-1',
    idempotencyKey: `key-${overrides.id}`,
    payloadHash: hashTaskPayload(request),
    purpose: 'grading',
    request,
    routeSnapshot: {
      configId: 'config-1',
      providerType: 'openai-compatible',
      model: 'model-1',
      toolPolicy: { preapproved: [], unmatched: 'deny' },
      fallbacks: [],
    },
    budget: { maxWallMs: 60_000 },
    deadlineAt: iso(DAY_ONE + 60_000),
    status: 'queued',
    attempts: 0,
    createdAt: iso(DAY_ONE),
    startedAt: null,
    finishedAt: null,
    result: null,
    error: null,
    usage: null,
    toolCalls: { total: 0, events: [] },
    permissionSummary: { requested: 0, allowed: 0, denied: 0, timedOut: 0 },
    workspaceId: null,
    schemaVersion: 2,
    ...overrides,
  };
}

function v2Line(kind: string, payload: unknown): string {
  const checksum = sha256Hex(canonicalJson({ v: 2, kind, payload }));
  return JSON.stringify({ v: 2, kind, checksum, payload });
}

function deltaLine(
  taskId: string,
  costUsd: number | null,
  options: { attempt?: number; call?: string; periodKey?: string } = {},
): string {
  const attempt = options.attempt ?? 1;
  const call = options.call ?? 'turn-1';
  const payload = {
    key: usageDeltaKey(taskId, attempt, call),
    taskId,
    attempt,
    call,
    periodKey: options.periodKey ?? DAY_ONE_KEY,
    costUsd,
    costKnown: costUsd !== null,
    inputTokens: 1,
    outputTokens: 1,
    totalTokens: 2,
    recordedAt: iso(DAY_ONE),
  };
  return JSON.stringify({
    v: 1,
    kind: 'delta',
    checksum: sha256Hex(canonicalJson({ v: 1, kind: 'delta', payload })),
    payload,
  });
}

describe('UsageLedger settlement', () => {
  test('deduplicates by task, attempt and call and keeps unknown independent of known spend', async () => {
    const dataDir = await makeTempDir();
    const ledger = new UsageLedger({ dataDir, clock: () => DAY_ONE });
    await ledger.load();
    const first = await ledger.settleUsageDelta({
      taskId: 'task-a',
      attempt: 1,
      call: 'turn-1',
      usage: makeUsage(0.25),
      nowMs: DAY_ONE,
    });
    expect(first).toMatchObject({
      applied: true,
      duplicate: false,
      periodKey: DAY_ONE_KEY,
      knownSpendUsd: 0.25,
      unknownCostCalls: 0,
      incomplete: false,
    });
    const duplicate = await ledger.settleUsageDelta({
      taskId: 'task-a',
      attempt: 1,
      call: 'turn-1',
      usage: makeUsage(0.25),
      nowMs: DAY_ONE,
    });
    expect(duplicate).toMatchObject({
      applied: false,
      duplicate: true,
      knownSpendUsd: 0.25,
      unknownCostCalls: 0,
    });
    expect(duplicate.key).toBe(usageDeltaKey('task-a', 1, 'turn-1'));

    const unknown = await ledger.settleUsageDelta({
      taskId: 'task-a',
      attempt: 1,
      call: 'turn-2',
      usage: makeUsage(null, false),
      nowMs: DAY_ONE,
    });
    expect(unknown).toMatchObject({
      applied: true,
      knownSpendUsd: 0.25,
      unknownCostCalls: 1,
    });

    const attemptTwo = await ledger.settleUsageDelta({
      taskId: 'task-a',
      attempt: 2,
      call: 'turn-1',
      usage: makeUsage(0),
      nowMs: DAY_ONE,
    });
    expect(attemptTwo).toMatchObject({
      applied: true,
      knownSpendUsd: 0.25,
      unknownCostCalls: 1,
    });
    expect(ledger.settledKeyCount).toBe(3);
  });

  test('keeps daily totals per local day and rolls over without carrying spend', async () => {
    const dataDir = await makeTempDir();
    let now = DAY_ONE;
    const ledger = new UsageLedger({ dataDir, clock: () => now });
    await ledger.load();
    await ledger.settleUsageDelta({
      taskId: 'task-a',
      attempt: 1,
      call: 'turn-1',
      usage: makeUsage(1.5),
    });
    await ledger.settleUsageDelta({
      taskId: 'task-b',
      attempt: 1,
      call: 'turn-1',
      usage: makeUsage(null, false),
    });
    expect(await ledger.admit(DAY_ONE)).toEqual({
      periodKey: DAY_ONE_KEY,
      knownSpendUsd: 1.5,
      unknownCostCalls: 1,
      incomplete: false,
    });

    now = DAY_TWO;
    expect(await ledger.admit(DAY_TWO)).toEqual({
      periodKey: DAY_TWO_KEY,
      knownSpendUsd: 0,
      unknownCostCalls: 0,
      incomplete: false,
    });
    const secondDay = await ledger.settleUsageDelta({
      taskId: 'task-c',
      attempt: 1,
      call: 'turn-1',
      usage: makeUsage(0.5),
    });
    expect(secondDay).toMatchObject({ periodKey: DAY_TWO_KEY, knownSpendUsd: 0.5 });
    expect(ledger.getPeriod(DAY_ONE_KEY)).toMatchObject({
      knownSpendUsd: 1.5,
      unknownCostCalls: 1,
    });

    const reopened = new UsageLedger({ dataDir, clock: () => now });
    await reopened.load();
    expect(await reopened.admit(DAY_TWO)).toMatchObject({ knownSpendUsd: 0.5 });
    expect(reopened.getPeriod(DAY_ONE_KEY)).toMatchObject({
      knownSpendUsd: 1.5,
      unknownCostCalls: 1,
    });
  });

  test('replays persisted deltas once across restart and ignores duplicates after reload', async () => {
    const dataDir = await makeTempDir();
    const first = new UsageLedger({ dataDir, clock: () => DAY_ONE });
    await first.load();
    await first.settleUsageDelta({
      taskId: 'task-a',
      attempt: 1,
      call: 'turn-1',
      usage: makeUsage(0.3),
    });
    await first.flush();

    const second = new UsageLedger({
      dataDir,
      clock: () => DAY_ONE,
      reporter: () => undefined,
    });
    await second.load();
    expect(await second.admit(DAY_ONE)).toMatchObject({
      knownSpendUsd: 0.3,
      unknownCostCalls: 0,
    });
    const replay = await second.settleUsageDelta({
      taskId: 'task-a',
      attempt: 1,
      call: 'turn-1',
      usage: makeUsage(0.3),
    });
    expect(replay).toMatchObject({ applied: false, duplicate: true, knownSpendUsd: 0.3 });
    expect(second.settledKeyCount).toBe(1);
  });

  test('admission waits for queued settlements and serializes settlement writes', async () => {
    const dataDir = await makeTempDir();
    const ledger = new UsageLedger({ dataDir, clock: () => DAY_ONE });
    await ledger.load();
    const settlements = [
      ledger.settleUsageDelta({
        taskId: 'task-a',
        attempt: 1,
        call: 'turn-1',
        usage: makeUsage(0.4),
        nowMs: DAY_ONE,
      }),
      ledger.settleUsageDelta({
        taskId: 'task-b',
        attempt: 1,
        call: 'turn-1',
        usage: makeUsage(null, false),
        nowMs: DAY_ONE,
      }),
    ];
    const admitted = await ledger.admit(DAY_ONE);
    expect(admitted).toEqual({
      periodKey: DAY_ONE_KEY,
      knownSpendUsd: 0.4,
      unknownCostCalls: 1,
      incomplete: false,
    });
    const results = await Promise.all(settlements);
    expect(results.map((entry) => entry.applied)).toEqual([true, true]);
  });

  test('fails closed on write failure until reload reconciles and dedupes the retry', async () => {
    const dataDir = await makeTempDir();
    const fs = new FailAppendFs();
    const reporter = collectingReporter();
    const ledger = new UsageLedger({
      dataDir,
      fs,
      reporter: reporter.reporter,
      clock: () => DAY_ONE,
    });
    await ledger.load();
    await ledger.settleUsageDelta({
      taskId: 'task-a',
      attempt: 1,
      call: 'turn-1',
      usage: makeUsage(0.2),
    });

    fs.failAppends = true;
    await expect(
      ledger.settleUsageDelta({
        taskId: 'task-a',
        attempt: 1,
        call: 'turn-2',
        usage: makeUsage(0.2),
      }),
    ).rejects.toMatchObject({
      code: 'usage_ledger_unavailable',
      reason: 'persistence',
    });
    expect(ledger.isDegraded).toBe(true);
    expect(ledger.period(DAY_ONE)).toMatchObject({
      knownSpendUsd: 0.2,
      degraded: true,
    });
    await expect(ledger.admit(DAY_ONE)).rejects.toMatchObject({ reason: 'degraded' });
    expect(reporter.errors.some((entry) => entry.context.operation === 'usage-append')).toBe(true);

    fs.failAppends = false;
    await ledger.reload();
    expect(ledger.isDegraded).toBe(false);
    expect(await ledger.admit(DAY_ONE)).toMatchObject({ knownSpendUsd: 0.2 });
    const retried = await ledger.settleUsageDelta({
      taskId: 'task-a',
      attempt: 1,
      call: 'turn-2',
      usage: makeUsage(0.2),
    });
    expect(retried).toMatchObject({ applied: true, knownSpendUsd: 0.4 });
  });

  test('reconciles a write whose sync failed without double counting on retry', async () => {
    const dataDir = await makeTempDir();
    const fs = new FailSyncAfterWriteFs();
    const ledger = new UsageLedger({
      dataDir,
      fs,
      reporter: () => undefined,
      clock: () => DAY_ONE,
    });
    await ledger.load();
    fs.failSync = true;
    await expect(
      ledger.settleUsageDelta({
        taskId: 'task-a',
        attempt: 1,
        call: 'turn-1',
        usage: makeUsage(0.6),
      }),
    ).rejects.toBeInstanceOf(UsageLedgerUnavailableError);
    expect(ledger.isDegraded).toBe(true);
    expect(ledger.period(DAY_ONE).knownSpendUsd).toBe(0);

    fs.failSync = false;
    await ledger.reload();
    expect(ledger.isDegraded).toBe(false);
    expect(await ledger.admit(DAY_ONE)).toMatchObject({ knownSpendUsd: 0.6 });
    const retry = await ledger.settleUsageDelta({
      taskId: 'task-a',
      attempt: 1,
      call: 'turn-1',
      usage: makeUsage(0.6),
    });
    expect(retry).toMatchObject({ applied: false, duplicate: true, knownSpendUsd: 0.6 });
  });

  test('failed settlement delta persists in durable outbox with original nowMs and replays once', async () => {
    const dataDir = await makeTempDir();
    const fs = new FaultUsageFs();
    const ledger = new UsageLedger({
      dataDir,
      fs,
      reporter: () => undefined,
      clock: () => DAY_ONE,
    });
    await ledger.load();
    await ledger.settleUsageDelta({
      taskId: 'task-a',
      attempt: 1,
      call: 'turn-1',
      usage: makeUsage(0.25),
    });
    expect(await readdir(join(dataDir, 'llm'))).not.toContain('usage-outbox');

    fs.failUsageAppend = true;
    await expect(
      ledger.settleUsageDelta({
        taskId: 'task-a',
        attempt: 1,
        call: 'turn-2',
        usage: makeUsage(0.5),
        nowMs: DAY_ONE,
      }),
    ).rejects.toMatchObject({ reason: 'persistence' });
    const persisted = await ledger.persistOutboxDelta({
      taskId: 'task-a',
      attempt: 1,
      call: 'turn-2',
      usage: makeUsage(0.5),
      nowMs: DAY_ONE,
    });
    expect(persisted).toBe(true);
    expect(ledger.pendingOutboxCount).toBe(1);
    expect(ledger.hasPendingOutbox).toBe(true);
    const outboxPath = ledger.outboxPathFor('task-a', 1, 'turn-2');
    expect(ledger.isOutboxPath(outboxPath)).toBe(true);
    expect(ledger.usageOutboxDir).toBe(ledger.outboxDir);
    const entry = JSON.parse(await readFile(outboxPath, 'utf8')) as Record<string, unknown>;
    expect(entry).toMatchObject({
      v: 1,
      key: usageDeltaKey('task-a', 1, 'turn-2'),
      periodKey: DAY_ONE_KEY,
      nowMs: DAY_ONE,
      costUsd: 0.5,
      costKnown: true,
    });
    expect(
      await ledger.persistOutboxDelta({
        taskId: 'task-a',
        attempt: 1,
        call: 'turn-2',
        usage: makeUsage(0.5),
        nowMs: DAY_ONE,
      }),
    ).toBe(true);
    expect(ledger.pendingOutboxCount).toBe(1);

    fs.failUsageAppend = false;
    const restarted = new UsageLedger({
      dataDir,
      fs,
      reporter: () => undefined,
      clock: () => DAY_ONE,
    });
    await restarted.load();
    expect(restarted.isDegraded).toBe(false);
    expect(restarted.hasPendingOutbox).toBe(false);
    expect((await restarted.admit(DAY_ONE)).knownSpendUsd).toBeCloseTo(0.75);
    expect(await readdir(join(dataDir, 'llm', 'usage-outbox'))).toEqual([]);
    const duplicate = await restarted.settleUsageDelta({
      taskId: 'task-a',
      attempt: 1,
      call: 'turn-2',
      usage: makeUsage(0.5),
      nowMs: DAY_ONE,
    });
    expect(duplicate).toMatchObject({ applied: false, duplicate: true });
    expect((await restarted.admit(DAY_ONE)).knownSpendUsd).toBeCloseTo(0.75);
  });

  test('outbox entry deduplicates when the failed append actually reached usage.log', async () => {
    const dataDir = await makeTempDir();
    const fs = new FaultUsageFs();
    const ledger = new UsageLedger({
      dataDir,
      fs,
      reporter: () => undefined,
      clock: () => DAY_ONE,
    });
    await ledger.load();
    await ledger.settleUsageDelta({
      taskId: 'task-a',
      attempt: 1,
      call: 'turn-1',
      usage: makeUsage(0.25),
    });
    fs.failSync = true;
    await expect(
      ledger.settleUsageDelta({
        taskId: 'task-a',
        attempt: 1,
        call: 'turn-2',
        usage: makeUsage(0.5),
      }),
    ).rejects.toMatchObject({ reason: 'persistence' });
    expect(
      await ledger.persistOutboxDelta({
        taskId: 'task-a',
        attempt: 1,
        call: 'turn-2',
        usage: makeUsage(0.5),
        nowMs: DAY_ONE,
      }),
    ).toBe(true);
    fs.failSync = false;

    const restarted = new UsageLedger({
      dataDir,
      fs,
      reporter: () => undefined,
      clock: () => DAY_ONE,
    });
    await restarted.load();
    expect(restarted.isDegraded).toBe(false);
    expect(restarted.hasPendingOutbox).toBe(false);
    expect((await restarted.admit(DAY_ONE)).knownSpendUsd).toBeCloseTo(0.75);
    expect(await readdir(join(dataDir, 'llm', 'usage-outbox'))).toEqual([]);
  });

  test('simultaneous usage and outbox write failure fails closed once without looping', async () => {
    const dataDir = await makeTempDir();
    const fs = new FaultUsageFs();
    const reporter = collectingReporter();
    const ledger = new UsageLedger({
      dataDir,
      fs,
      reporter: reporter.reporter,
      clock: () => DAY_ONE,
    });
    await ledger.load();
    fs.failUsageAppend = true;
    fs.failOutboxWrites = true;
    await expect(
      ledger.settleUsageDelta({
        taskId: 'task-a',
        attempt: 1,
        call: 'turn-1',
        usage: makeUsage(0.5),
      }),
    ).rejects.toMatchObject({ reason: 'persistence' });
    const attemptsAfterSettle = fs.appendAttempts;
    expect(
      await ledger.persistOutboxDelta({
        taskId: 'task-a',
        attempt: 1,
        call: 'turn-1',
        usage: makeUsage(0.5),
        nowMs: DAY_ONE,
      }),
    ).toBe(false);
    expect(fs.appendAttempts).toBe(attemptsAfterSettle);
    expect(ledger.pendingOutboxCount).toBe(0);
    expect(reporter.errors.some((entry) => entry.context.operation === 'usage-outbox')).toBe(true);
    await expect(ledger.admit(DAY_ONE)).rejects.toMatchObject({ reason: 'degraded' });

    fs.failUsageAppend = false;
    fs.failOutboxWrites = false;
    await ledger.reload();
    expect(ledger.hasPendingOutbox).toBe(false);
    expect((await ledger.admit(DAY_ONE)).knownSpendUsd).toBe(0);
    const retried = await ledger.settleUsageDelta({
      taskId: 'task-a',
      attempt: 1,
      call: 'turn-1',
      usage: makeUsage(0.5),
    });
    expect(retried).toMatchObject({ applied: true });
    expect(retried.knownSpendUsd).toBeCloseTo(0.5);
  });

  test('malformed outbox entry fails closed and preserves the file until repaired', async () => {
    const dataDir = await makeTempDir();
    const fs = new FaultUsageFs();
    const ledger = new UsageLedger({
      dataDir,
      fs,
      reporter: () => undefined,
      clock: () => DAY_ONE,
    });
    await ledger.load();
    await mkdir(ledger.outboxDir, { recursive: true });
    const badPath = ledger.outboxPathFor('task-a', 1, 'turn-1');
    await writeFile(badPath, '{"v":1,"broken":', 'utf8');

    const reopened = new UsageLedger({
      dataDir,
      fs,
      reporter: () => undefined,
      clock: () => DAY_ONE,
    });
    await reopened.load();
    expect(reopened.isDegraded).toBe(true);
    expect(reopened.isCorrupt).toBe(true);
    expect(reopened.hasPendingOutbox).toBe(true);
    await expect(reopened.admit(DAY_ONE)).rejects.toMatchObject({ reason: 'corrupt' });
    expect(await readFile(badPath, 'utf8')).toBe('{"v":1,"broken":');

    await rm(badPath);
    await reopened.reload();
    expect(reopened.isDegraded).toBe(false);
    expect(reopened.isCorrupt).toBe(false);
    expect((await reopened.admit(DAY_ONE)).knownSpendUsd).toBe(0);
  });

  test('recovers a partial write failure without erasing prior spend and applies the retry once', async () => {
    const dataDir = await makeTempDir();
    const fs = new PartialAppendFailFs();
    const ledger = new UsageLedger({
      dataDir,
      fs,
      reporter: () => undefined,
      clock: () => DAY_ONE,
    });
    await ledger.load();
    await ledger.settleUsageDelta({
      taskId: 'task-a',
      attempt: 1,
      call: 'turn-1',
      usage: makeUsage(0.2),
    });
    fs.failNextAppend = true;
    await expect(
      ledger.settleUsageDelta({
        taskId: 'task-a',
        attempt: 1,
        call: 'turn-2',
        usage: makeUsage(0.5),
      }),
    ).rejects.toMatchObject({ reason: 'persistence' });
    expect(ledger.isDegraded).toBe(true);
    await expect(ledger.admit(DAY_ONE)).rejects.toMatchObject({ reason: 'degraded' });

    await ledger.reload();
    expect(ledger.isDegraded).toBe(false);
    expect(ledger.isCorrupt).toBe(false);
    const beforeRetry = await ledger.admit(DAY_ONE);
    expect(beforeRetry.knownSpendUsd).toBeCloseTo(0.2);
    const retried = await ledger.settleUsageDelta({
      taskId: 'task-a',
      attempt: 1,
      call: 'turn-2',
      usage: makeUsage(0.5),
    });
    expect(retried).toMatchObject({ applied: true });
    expect(retried.knownSpendUsd).toBeCloseTo(0.7);
  });

  test('ignores an interrupted unterminated final line and appends safely afterwards', async () => {
    const dataDir = await makeTempDir();
    const llmDir = join(dataDir, 'llm');
    await mkdir(llmDir, { recursive: true });
    const logPath = join(llmDir, 'usage.log');
    await writeFile(logPath, `${deltaLine('task-a', 0.1)}\n{"partial":`, 'utf8');
    const ledger = new UsageLedger({ dataDir, clock: () => DAY_ONE });
    await ledger.load();
    expect(ledger.isDegraded).toBe(false);
    expect((await ledger.admit(DAY_ONE)).knownSpendUsd).toBeCloseTo(0.1);
    expect(await readFile(logPath, 'utf8')).toBe(`${deltaLine('task-a', 0.1)}\n`);

    const settled = await ledger.settleUsageDelta({
      taskId: 'task-b',
      attempt: 1,
      call: 'turn-1',
      usage: makeUsage(0.4),
    });
    expect(settled).toMatchObject({ applied: true });
    expect(settled.knownSpendUsd).toBeCloseTo(0.5);
    const reopened = new UsageLedger({ dataDir, clock: () => DAY_ONE, reporter: () => undefined });
    await reopened.load();
    expect(reopened.isDegraded).toBe(false);
    expect((await reopened.admit(DAY_ONE)).knownSpendUsd).toBeCloseTo(0.5);
  });

  test('fails closed on complete malformed or checksum-invalid records until repaired and reloaded', async () => {
    const dataDir = await makeTempDir();
    const llmDir = join(dataDir, 'llm');
    await mkdir(llmDir, { recursive: true });
    const logPath = join(llmDir, 'usage.log');
    const validA = deltaLine('task-a', 0.1);
    const validB = deltaLine('task-b', 0.2);
    const malformed = `${validA}\n{"broken":\n${validB}\n`;
    await writeFile(logPath, malformed, 'utf8');
    const reporter = collectingReporter();
    const ledger = new UsageLedger({
      dataDir,
      reporter: reporter.reporter,
      clock: () => DAY_ONE,
    });
    await ledger.load();
    expect(ledger.isLoaded).toBe(true);
    expect(ledger.isDegraded).toBe(true);
    expect(ledger.isCorrupt).toBe(true);
    expect(ledger.period(DAY_ONE)).toMatchObject({
      degraded: true,
      corrupt: true,
      knownSpendUsd: 0,
    });
    expect(ledger.degradedMessage).toContain('line 2');
    await expect(ledger.admit(DAY_ONE)).rejects.toMatchObject({
      code: 'usage_ledger_unavailable',
      reason: 'corrupt',
    });
    await expect(
      ledger.settleUsageDelta({
        taskId: 'task-c',
        attempt: 1,
        call: 'turn-1',
        usage: makeUsage(0.4),
      }),
    ).rejects.toMatchObject({ reason: 'corrupt' });
    await expect(ledger.compact()).rejects.toMatchObject({ reason: 'corrupt' });
    expect(await readFile(logPath, 'utf8')).toBe(malformed);
    expect(await readdir(llmDir)).not.toContain('quarantine');
    expect(
      reporter.errors.some(
        (entry) => entry.context.operation === 'usage-load' && entry.context.line === 2,
      ),
    ).toBe(true);

    const badChecksum = `${validA}\n${JSON.stringify({
      v: 1,
      kind: 'delta',
      checksum: 'bad',
      payload: {},
    })}\n`;
    await writeFile(logPath, badChecksum, 'utf8');
    await ledger.reload();
    expect(ledger.isDegraded).toBe(true);
    expect(ledger.isCorrupt).toBe(true);
    await expect(ledger.admit(DAY_ONE)).rejects.toMatchObject({ reason: 'corrupt' });
    await expect(ledger.compact()).rejects.toMatchObject({ reason: 'corrupt' });
    expect(await readFile(logPath, 'utf8')).toBe(badChecksum);

    await writeFile(logPath, `${validA}\n${validB}\n`, 'utf8');
    await ledger.reload();
    expect(ledger.isDegraded).toBe(false);
    expect(ledger.isCorrupt).toBe(false);
    expect((await ledger.admit(DAY_ONE)).knownSpendUsd).toBeCloseTo(0.3);
    const settled = await ledger.settleUsageDelta({
      taskId: 'task-c',
      attempt: 1,
      call: 'turn-1',
      usage: makeUsage(0.4),
    });
    expect(settled).toMatchObject({ applied: true });
    expect(settled.knownSpendUsd).toBeCloseTo(0.7);
  });

  test('rejects a newer ledger schema version instead of guessing', async () => {
    const dataDir = await makeTempDir();
    const llmDir = join(dataDir, 'llm');
    await mkdir(llmDir, { recursive: true });
    await writeFile(
      join(llmDir, 'usage.log'),
      `${JSON.stringify({ v: 99, kind: 'meta', checksum: 'x', payload: {} })}\n`,
      'utf8',
    );
    const ledger = new UsageLedger({ dataDir, clock: () => DAY_ONE, reporter: () => undefined });
    await expect(ledger.load()).rejects.toBeInstanceOf(UnsupportedUsageLedgerSchemaVersionError);
    expect(ledger.isLoaded).toBe(false);
  });
});

describe('UsageLedger migration and pruning', () => {
  test('migrates retained task usage once with snapshot, incomplete marker and unknown counts', async () => {
    const dataDir = await makeTempDir();
    const reporter = collectingReporter();
    const ledger = new UsageLedger({
      dataDir,
      reporter: reporter.reporter,
      clock: () => DAY_ONE,
    });
    await ledger.load();
    const tasks = [
      makeTask({
        id: 'known',
        status: 'succeeded',
        finishedAt: iso(DAY_ONE + 1000),
        usage: makeUsage(0.75),
      }),
      makeTask({
        id: 'unknown',
        status: 'failed',
        finishedAt: iso(DAY_ONE + 2000),
        usage: makeUsage(null, false),
      }),
      makeTask({
        id: 'missing',
        status: 'cancelled',
        finishedAt: iso(DAY_ONE + 3000),
        usage: null,
      }),
      makeTask({
        id: 'active',
        status: 'queued',
        createdAt: iso(DAY_TWO),
        usage: null,
      }),
    ];
    expect(await ledger.migrateFromTasks(tasks, DAY_ONE)).toBe(true);
    expect(await ledger.admit(DAY_ONE)).toEqual({
      periodKey: DAY_ONE_KEY,
      knownSpendUsd: 0.75,
      unknownCostCalls: 1,
      incomplete: true,
    });
    expect(ledger.getPeriod(DAY_TWO_KEY)).toMatchObject({
      knownSpendUsd: 0,
      unknownCostCalls: 0,
      incomplete: false,
    });
    expect(await readFile(ledger.migrationSnapshotPath, 'utf8')).toBe('');
    expect(ledger.migratedFromTasks).toBe(true);

    expect(await ledger.migrateFromTasks(tasks, DAY_ONE)).toBe(false);
    const reopened = new UsageLedger({ dataDir, clock: () => DAY_ONE, reporter: () => undefined });
    await reopened.load();
    expect(await reopened.migrateFromTasks(tasks, DAY_ONE)).toBe(false);
    expect(await reopened.admit(DAY_ONE)).toMatchObject({
      knownSpendUsd: 0.75,
      unknownCostCalls: 1,
      incomplete: true,
    });
  });

  test('fresh empty ledger migration writes nothing', async () => {
    const dataDir = await makeTempDir();
    const ledger = new UsageLedger({ dataDir, clock: () => DAY_ONE });
    await ledger.load();
    expect(await ledger.migrateFromTasks([], DAY_ONE)).toBe(false);
    expect(await readdir(join(dataDir, 'llm'))).not.toContain('usage.log');
    expect(await readdir(join(dataDir, 'llm'))).not.toContain('usage.log.v1.snapshot');
  });

  test('resumes an interrupted migration without double counting and restores the snapshot', async () => {
    const dataDir = await makeTempDir();
    const llmDir = join(dataDir, 'llm');
    const ledger = new UsageLedger({ dataDir, clock: () => DAY_ONE, reporter: () => undefined });
    await ledger.load();
    const task = makeTask({
      id: 'legacy-known',
      status: 'succeeded',
      finishedAt: iso(DAY_ONE),
      usage: makeUsage(0.9),
    });
    const deltaPayload = {
      key: usageDeltaKey('legacy-known', 0, 'migration'),
      taskId: 'legacy-known',
      attempt: 0,
      call: 'migration',
      periodKey: DAY_ONE_KEY,
      costUsd: 0.9,
      costKnown: true,
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      recordedAt: iso(DAY_ONE),
    };
    const seedLine = JSON.stringify({
      v: 1,
      kind: 'delta',
      checksum: sha256Hex(canonicalJson({ v: 1, kind: 'delta', payload: deltaPayload })),
      payload: deltaPayload,
    });
    await writeFile(ledger.logPath, `${seedLine}\n`, 'utf8');
    // Simulate a crash after the seed delta but before the migration marker and snapshot.
    const restarted = new UsageLedger({ dataDir, clock: () => DAY_ONE, reporter: () => undefined });
    await restarted.load();
    expect(restarted.isMigrationIncomplete).toBe(true);
    expect(restarted.period(DAY_ONE).degraded).toBe(true);
    await expect(restarted.admit(DAY_ONE)).rejects.toMatchObject({ reason: 'degraded' });
    expect(await restarted.migrateFromTasks([task], DAY_ONE)).toBe(true);
    expect(restarted.isMigrationIncomplete).toBe(false);
    expect(await restarted.admit(DAY_ONE)).toMatchObject({ knownSpendUsd: 0.9 });
    expect(await restarted.migrateFromTasks([task], DAY_ONE)).toBe(false);
    expect(await readFile(restarted.migrationSnapshotPath, 'utf8')).toBe(`${seedLine}\n`);

    expect(await restarted.restoreMigrationSnapshot()).toBe(true);
    expect(restarted.isLoaded).toBe(false);
    expect(await readFile(restarted.logPath, 'utf8')).toBe(`${seedLine}\n`);
    expect(await readdir(llmDir)).not.toContain('usage.log.v1.snapshot');
  });

  test('outbox replay does not finalize an interrupted migration with partial totals', async () => {
    const dataDir = await makeTempDir();
    const llmDir = join(dataDir, 'llm');
    await mkdir(llmDir, { recursive: true });
    const seed = deltaLine('legacy-seeded', 0.4, { attempt: 0, call: 'migration' });
    await writeFile(join(llmDir, 'usage.log'), `${seed}\n`, 'utf8');
    const writer = new UsageLedger({ dataDir, clock: () => DAY_ONE, reporter: () => undefined });
    await writer.load();
    expect(writer.isMigrationIncomplete).toBe(true);
    expect(
      await writer.persistOutboxDelta({
        taskId: 'task-incremental',
        attempt: 1,
        call: 'turn-1',
        usage: makeUsage(0.5),
        nowMs: DAY_ONE,
      }),
    ).toBe(true);

    const resumed = new UsageLedger({ dataDir, clock: () => DAY_ONE, reporter: () => undefined });
    await resumed.load();
    expect(resumed.isMigrationIncomplete).toBe(true);
    expect(resumed.isDegraded).toBe(false);
    await expect(resumed.admit(DAY_ONE)).rejects.toMatchObject({ reason: 'degraded' });

    const tasks = [
      makeTask({
        id: 'legacy-seeded',
        status: 'succeeded',
        finishedAt: iso(DAY_ONE),
        usage: makeUsage(0.4),
      }),
      makeTask({
        id: 'legacy-missing',
        status: 'succeeded',
        finishedAt: iso(DAY_ONE),
        usage: makeUsage(0.6),
      }),
      makeTask({ id: 'task-incremental', status: 'running', usage: makeUsage(0.5) }),
    ];
    expect(await resumed.migrateFromTasks(tasks, DAY_ONE)).toBe(false);
    expect(resumed.isMigrationIncomplete).toBe(true);
    await expect(resumed.admit(DAY_ONE)).rejects.toMatchObject({ reason: 'degraded' });
  });

  test('migration seed does not double count incremental deltas after compaction and pruning', async () => {
    const dataDir = await makeTempDir();
    const task = makeTask({
      id: 'legacy',
      status: 'running',
      usage: makeUsage(1),
    });
    let ledger = new UsageLedger({ dataDir, clock: () => DAY_ONE, reporter: () => undefined });
    await ledger.load();
    expect(await ledger.migrateFromTasks([task], DAY_ONE)).toBe(true);
    expect(ledger.getPeriod(DAY_ONE_KEY)).toMatchObject({
      knownSpendUsd: 1,
      incomplete: false,
    });
    await ledger.settleUsageDelta({
      taskId: 'legacy',
      attempt: 2,
      call: 'turn-1',
      usage: makeUsage(0.5),
    });
    expect(ledger.getPeriod(DAY_ONE_KEY).knownSpendUsd).toBeCloseTo(1.5);
    await ledger.compact();

    ledger = new UsageLedger({ dataDir, clock: () => DAY_ONE, reporter: () => undefined });
    await ledger.load();
    expect(ledger.migratedFromTasks).toBe(true);
    expect(ledger.getPeriod(DAY_ONE_KEY).knownSpendUsd).toBeCloseTo(1.5);
    const duplicate = await ledger.settleUsageDelta({
      taskId: 'legacy',
      attempt: 2,
      call: 'turn-1',
      usage: makeUsage(0.5),
    });
    expect(duplicate).toMatchObject({ applied: false, duplicate: true });
    expect(await ledger.migrateFromTasks([task], DAY_ONE)).toBe(false);
    expect(ledger.getPeriod(DAY_ONE_KEY).knownSpendUsd).toBeCloseTo(1.5);

    expect(await ledger.retireTaskKeys('legacy')).toBe(true);
    await ledger.compact();
    ledger = new UsageLedger({ dataDir, clock: () => DAY_ONE, reporter: () => undefined });
    await ledger.load();
    expect(ledger.migratedFromTasks).toBe(true);
    expect(ledger.getPeriod(DAY_ONE_KEY).knownSpendUsd).toBeCloseTo(1.5);
    expect(await ledger.migrateFromTasks([task], DAY_ONE)).toBe(false);
    expect(ledger.getPeriod(DAY_ONE_KEY).knownSpendUsd).toBeCloseTo(1.5);
  });

  test('retires task dedup keys on pruning while keeping daily totals through compaction', async () => {
    const dataDir = await makeTempDir();
    const spy = new SpyFs();
    const ledger = new UsageLedger({
      dataDir,
      fs: spy,
      clock: () => DAY_ONE,
      compactionThreshold: 2,
    });
    await ledger.load();
    await ledger.settleUsageDelta({
      taskId: 'task-a',
      attempt: 1,
      call: 'turn-1',
      usage: makeUsage(0.5),
    });
    await ledger.settleUsageDelta({
      taskId: 'task-b',
      attempt: 1,
      call: 'turn-1',
      usage: makeUsage(null, false),
    });
    expect(ledger.hasTaskKeys('task-a')).toBe(true);
    await ledger.compact();
    expect(spy.renames.length).toBeGreaterThanOrEqual(1);
    expect(spy.opens.some((entry) => entry.flags === 'w' && entry.path.endsWith('.tmp'))).toBe(
      true,
    );

    expect(await ledger.retireTaskKeys('task-a')).toBe(true);
    expect(ledger.hasTaskKeys('task-a')).toBe(false);
    expect(await ledger.retireTaskKeys('task-a')).toBe(false);
    expect(ledger.getPeriod(DAY_ONE_KEY)).toMatchObject({
      knownSpendUsd: 0.5,
      unknownCostCalls: 1,
    });
    await ledger.compact();

    const reopened = new UsageLedger({ dataDir, clock: () => DAY_ONE, reporter: () => undefined });
    await reopened.load();
    expect(await reopened.admit(DAY_ONE)).toMatchObject({
      knownSpendUsd: 0.5,
      unknownCostCalls: 1,
    });
    expect(reopened.hasTaskKeys('task-a')).toBe(false);
    expect(reopened.hasTaskKeys('task-b')).toBe(true);
    const lines = (await readFile(reopened.logPath, 'utf8')).trimEnd().split('\n');
    expect(lines.some((line) => line.includes('"kind":"delta"'))).toBe(false);
    expect(lines.some((line) => line.includes('"kind":"period"'))).toBe(true);
    expect(lines.some((line) => line.includes('"kind":"seen"'))).toBe(true);
  });
});

describe('TaskStore usage ledger integration', () => {
  test('loads and migrates retained usage before admitting tasks in a fresh store', async () => {
    const dataDir = await makeTempDir();
    const llmDir = join(dataDir, 'llm');
    await mkdir(llmDir, { recursive: true });
    const done = makeTask({
      id: 'legacy-done',
      status: 'succeeded',
      finishedAt: iso(DAY_ONE),
      usage: makeUsage(1.25),
    });
    const unpriced = makeTask({
      id: 'legacy-unpriced',
      status: 'failed',
      finishedAt: iso(DAY_ONE + 500),
      usage: makeUsage(null, false),
    });
    await writeFile(
      join(llmDir, 'tasks.log'),
      `${v2Line('task', done)}\n${v2Line('task', unpriced)}\n`,
      'utf8',
    );
    const store = new TaskStore({ dataDir, clock: () => DAY_ONE, reporter: () => undefined });
    await store.load();
    expect(store.usageLedger.isLoaded).toBe(true);
    expect(await store.usageLedger.admit(DAY_ONE)).toEqual({
      periodKey: DAY_ONE_KEY,
      knownSpendUsd: 1.25,
      unknownCostCalls: 1,
      incomplete: true,
    });
    expect(await readdir(llmDir)).toContain('usage.log.v1.snapshot');
  });

  test('a fresh empty task store does not create usage ledger files on load', async () => {
    const dataDir = await makeTempDir();
    const store = new TaskStore({ dataDir, clock: () => DAY_ONE });
    await store.load();
    expect(store.isLoaded).toBe(true);
    expect(store.usageLedger.isLoaded).toBe(true);
    expect(await readdir(join(dataDir, 'llm'))).not.toContain('usage.log');
    expect(await readdir(join(dataDir, 'llm'))).not.toContain('usage.log.v1.snapshot');
  });

  test('pruned cancelled task spend still counts once with unknown calls after restart', async () => {
    const dataDir = await makeTempDir();
    let now = DAY_ONE;
    const first = new TaskStore({
      dataDir,
      clock: () => now,
      retention: { maxCompleted: 0, ttlMs: 1000 },
      reporter: () => undefined,
    });
    await first.load();
    const task = makeTask({ id: 'cancelled', status: 'running' });
    await first.save(task);
    await first.usageLedger.settleUsageDelta({
      taskId: task.id,
      attempt: 1,
      call: 'turn-1',
      usage: makeUsage(0.3),
    });
    await first.usageLedger.settleUsageDelta({
      taskId: task.id,
      attempt: 2,
      call: 'turn-1',
      usage: makeUsage(null, false),
    });
    expect(first.usageLedger.hasTaskKeys(task.id)).toBe(true);
    await first.save({
      ...task,
      status: 'cancelled',
      finishedAt: iso(DAY_ONE + 1000),
    });
    expect(first.get(task.id)).toBeUndefined();
    expect(first.usageLedger.hasTaskKeys(task.id)).toBe(false);
    expect(first.usageLedger.getPeriod(DAY_ONE_KEY)).toMatchObject({
      knownSpendUsd: 0.3,
      unknownCostCalls: 1,
    });
    await first.usageLedger.flush();

    now = DAY_ONE + 2000;
    const restarted = new TaskStore({
      dataDir,
      clock: () => now,
      reporter: () => undefined,
    });
    await restarted.load();
    expect(await restarted.usageLedger.admit(DAY_ONE)).toEqual({
      periodKey: DAY_ONE_KEY,
      knownSpendUsd: 0.3,
      unknownCostCalls: 1,
      incomplete: false,
    });
    const replay = await restarted.usageLedger.settleUsageDelta({
      taskId: task.id,
      attempt: 1,
      call: 'turn-1',
      usage: makeUsage(0.3),
    });
    // Keys were retired only after the task left durable storage; daily totals are unchanged.
    expect(replay).toMatchObject({ applied: true, knownSpendUsd: 0.6 });
  });

  test('a corrupt usage ledger blocks admission while the task store still loads and saves', async () => {
    const dataDir = await makeTempDir();
    const llmDir = join(dataDir, 'llm');
    await mkdir(llmDir, { recursive: true });
    const task = makeTask({ id: 'manual-task', status: 'queued' });
    await writeFile(join(llmDir, 'tasks.log'), `${v2Line('task', task)}\n`, 'utf8');
    const corruptLog = `${deltaLine('old-task', 0.5)}\n{"broken":\n`;
    await writeFile(join(llmDir, 'usage.log'), corruptLog, 'utf8');
    const reporter = collectingReporter();
    const store = new TaskStore({
      dataDir,
      clock: () => DAY_ONE,
      reporter: reporter.reporter,
    });
    await store.load();
    expect(store.isLoaded).toBe(true);
    expect(store.get('manual-task')?.id).toBe('manual-task');
    expect(store.usageLedger.isDegraded).toBe(true);
    expect(store.usageLedger.isCorrupt).toBe(true);
    await expect(store.usageLedger.admit(DAY_ONE)).rejects.toMatchObject({ reason: 'corrupt' });
    await expect(
      store.usageLedger.settleUsageDelta({
        taskId: 'manual-task',
        attempt: 1,
        call: 'turn-1',
        usage: makeUsage(0.2),
      }),
    ).rejects.toMatchObject({ reason: 'corrupt' });

    const saved = makeTask({ id: 'saved-while-degraded', status: 'queued' });
    await store.save(saved);
    expect(store.get(saved.id)).toEqual(saved);
    expect(await readFile(join(llmDir, 'usage.log'), 'utf8')).toBe(corruptLog);

    await writeFile(join(llmDir, 'usage.log'), `${deltaLine('old-task', 0.5)}\n`, 'utf8');
    await store.reload();
    expect(store.usageLedger.isDegraded).toBe(false);
    expect(store.usageLedger.isCorrupt).toBe(false);
    expect((await store.usageLedger.admit(DAY_ONE)).knownSpendUsd).toBeCloseTo(0.5);
  });

  test('migrated task usage does not double count incremental deltas after pruning and restart', async () => {
    const dataDir = await makeTempDir();
    const llmDir = join(dataDir, 'llm');
    await mkdir(llmDir, { recursive: true });
    const oldTask = makeTask({
      id: 'old-task',
      status: 'running',
      usage: makeUsage(1),
    });
    await writeFile(join(llmDir, 'tasks.log'), `${v2Line('task', oldTask)}\n`, 'utf8');
    const store = new TaskStore({
      dataDir,
      clock: () => DAY_ONE,
      retention: { maxCompleted: 0, ttlMs: 1000 },
      reporter: () => undefined,
    });
    await store.load();
    expect(store.usageLedger.getPeriod(DAY_ONE_KEY).knownSpendUsd).toBeCloseTo(1);
    await store.usageLedger.settleUsageDelta({
      taskId: 'old-task',
      attempt: 2,
      call: 'turn-1',
      usage: makeUsage(0.5),
    });
    expect(store.usageLedger.getPeriod(DAY_ONE_KEY).knownSpendUsd).toBeCloseTo(1.5);

    const current = store.get('old-task');
    expect(current).toBeDefined();
    await store.save({
      ...(current as TaskRecord),
      status: 'cancelled',
      finishedAt: iso(DAY_ONE + 1000),
    });
    expect(store.get('old-task')).toBeUndefined();
    expect(store.usageLedger.hasTaskKeys('old-task')).toBe(false);
    await store.usageLedger.compact();
    await store.usageLedger.flush();

    const restarted = new TaskStore({
      dataDir,
      clock: () => DAY_ONE + 2000,
      reporter: () => undefined,
    });
    await restarted.load();
    expect(restarted.get('old-task')).toBeUndefined();
    expect(restarted.usageLedger.migratedFromTasks).toBe(true);
    expect(restarted.usageLedger.getPeriod(DAY_ONE_KEY).knownSpendUsd).toBeCloseTo(1.5);
  });

  test('recovery reload after fresh no-op migration does not re-seed retained task usage', async () => {
    const dataDir = await makeTempDir();
    const fs = new FailAppendFs();
    const store = new TaskStore({
      dataDir,
      fs,
      clock: () => DAY_ONE,
      reporter: () => undefined,
    });
    await store.load();
    expect(store.usageLedger.migratedFromTasks).toBe(true);
    expect(await readdir(join(dataDir, 'llm'))).not.toContain('usage.log');

    const task = makeTask({
      id: 'task-a',
      status: 'running',
      usage: makeUsage(0.5),
    });
    await store.save(task);

    // A first provider-call settlement fails before its append while task usage is already durable.
    fs.failAppends = true;
    await expect(
      store.usageLedger.settleUsageDelta({
        taskId: task.id,
        attempt: 1,
        call: 'turn-1',
        usage: makeUsage(0.5),
      }),
    ).rejects.toMatchObject({ reason: 'persistence' });
    fs.failAppends = false;

    await store.reload();
    expect(store.usageLedger.isDegraded).toBe(false);
    expect(store.usageLedger.getPeriod(DAY_ONE_KEY).knownSpendUsd).toBe(0);
    expect(
      await store.usageLedger.settleUsageDelta({
        taskId: task.id,
        attempt: 1,
        call: 'turn-1',
        usage: makeUsage(0.5),
      }),
    ).toMatchObject({ applied: true });
    expect(store.usageLedger.getPeriod(DAY_ONE_KEY).knownSpendUsd).toBeCloseTo(0.5);
    await store.usageLedger.flush();

    const restarted = new TaskStore({
      dataDir,
      clock: () => DAY_ONE,
      reporter: () => undefined,
    });
    await restarted.load();
    expect(restarted.usageLedger.getPeriod(DAY_ONE_KEY).knownSpendUsd).toBeCloseTo(0.5);
  });

  test('pending outbox prevents fresh migration reseed and blocks admission until replayed', async () => {
    const dataDir = await makeTempDir();
    const fs = new FaultUsageFs();
    const store = new TaskStore({
      dataDir,
      fs,
      clock: () => DAY_ONE,
      reporter: () => undefined,
    });
    await store.load();
    const task = makeTask({
      id: 'task-a',
      status: 'running',
      usage: makeUsage(0.5),
    });
    await store.save(task);
    fs.failUsageAppend = true;
    await expect(
      store.usageLedger.settleUsageDelta({
        taskId: task.id,
        attempt: 1,
        call: 'turn-1',
        usage: makeUsage(0.5),
        nowMs: DAY_ONE,
      }),
    ).rejects.toMatchObject({ reason: 'persistence' });
    expect(
      await store.usageLedger.persistOutboxDelta({
        taskId: task.id,
        attempt: 1,
        call: 'turn-1',
        usage: makeUsage(0.5),
        nowMs: DAY_ONE,
      }),
    ).toBe(true);
    expect(store.usageLedger.hasPendingOutbox).toBe(true);

    await store.reload();
    expect(store.isLoaded).toBe(true);
    expect(store.usageLedger.isDegraded).toBe(true);
    expect(store.usageLedger.hasPendingOutbox).toBe(true);
    expect(store.usageLedger.getPeriod(DAY_ONE_KEY).knownSpendUsd).toBe(0);
    await expect(store.usageLedger.admit(DAY_ONE)).rejects.toMatchObject({
      reason: 'degraded',
    });

    fs.failUsageAppend = false;
    await store.reload();
    expect(store.usageLedger.isDegraded).toBe(false);
    expect(store.usageLedger.hasPendingOutbox).toBe(false);
    expect((await store.usageLedger.admit(DAY_ONE)).knownSpendUsd).toBeCloseTo(0.5);
    await store.usageLedger.flush();

    const restarted = new TaskStore({
      dataDir,
      fs,
      clock: () => DAY_ONE,
      reporter: () => undefined,
    });
    await restarted.load();
    expect(restarted.usageLedger.getPeriod(DAY_ONE_KEY).knownSpendUsd).toBeCloseTo(0.5);
  });

  test('guarded task keys survive eviction until pending settlements drain', async () => {
    const dataDir = await makeTempDir();
    const store = new TaskStore({
      dataDir,
      clock: () => DAY_ONE,
      retention: { maxCompleted: 0, ttlMs: 1000 },
      reporter: () => undefined,
    });
    await store.load();
    const task = makeTask({ id: 'guarded', status: 'running' });
    await store.save(task);
    await store.usageLedger.settleUsageDelta({
      taskId: task.id,
      attempt: 1,
      call: 'turn-1',
      usage: makeUsage(0.3),
    });
    store.setUsageRetentionGuard((taskId) => taskId === 'guarded');
    await store.save({
      ...task,
      status: 'cancelled',
      finishedAt: iso(DAY_ONE + 1000),
    });
    expect(store.get('guarded')).toBeUndefined();
    expect(store.usageLedger.hasTaskKeys('guarded')).toBe(true);
    const duplicate = await store.usageLedger.settleUsageDelta({
      taskId: 'guarded',
      attempt: 1,
      call: 'turn-1',
      usage: makeUsage(0.3),
    });
    expect(duplicate).toMatchObject({ applied: false, duplicate: true });
    expect(store.usageLedger.getPeriod(DAY_ONE_KEY).knownSpendUsd).toBeCloseTo(0.3);

    store.setUsageRetentionGuard(null);
    await store.retireMissingUsageKeys();
    expect(store.usageLedger.hasTaskKeys('guarded')).toBe(false);
    expect(store.usageLedger.getPeriod(DAY_ONE_KEY).knownSpendUsd).toBeCloseTo(0.3);
  });

  test('restoreSchemaSnapshot restores the matching ledger migration snapshot', async () => {
    const dataDir = await makeTempDir();
    const llmDir = join(dataDir, 'llm');
    await mkdir(llmDir, { recursive: true });
    const legacyTask = makeTask({
      id: 'legacy',
      status: 'succeeded',
      finishedAt: iso(DAY_ONE),
      usage: makeUsage(0.45),
      schemaVersion: 1,
    });
    const legacyLine = JSON.stringify({
      v: 1,
      kind: 'task',
      checksum: sha256Hex(canonicalJson({ v: 1, kind: 'task', payload: legacyTask })),
      payload: legacyTask,
    });
    await writeFile(join(llmDir, 'tasks.log'), `${legacyLine}\n`, 'utf8');

    const store = new TaskStore({ dataDir, clock: () => DAY_ONE, reporter: () => undefined });
    await store.load();
    expect(await store.usageLedger.admit(DAY_ONE)).toMatchObject({ knownSpendUsd: 0.45 });
    expect(await readdir(llmDir)).toContain('usage.log.v1.snapshot');

    expect(await store.restoreSchemaSnapshot()).toBe(true);
    expect(store.isLoaded).toBe(false);
    expect(store.usageLedger.isLoaded).toBe(false);
    expect(await readdir(llmDir)).not.toContain('usage.log.v1.snapshot');
    expect(await readFile(join(llmDir, 'usage.log'), 'utf8')).toBe('');
    expect(await readFile(join(llmDir, 'tasks.log'), 'utf8')).toBe(`${legacyLine}\n`);
  });
});
