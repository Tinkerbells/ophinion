import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { TaskRecord, TaskUsage } from '@ophinion/protocol/llm/descriptor';
import { canonicalJson, sha256Hex } from './task-store.js';
import { UsageLedger, usageDeltaKey } from './usage-ledger.js';
import { localDayKey } from './usage.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-usage-migration-review-'));
  dirs.push(dir);
  return dir;
}

const DAY = new Date(2026, 0, 15, 12, 0, 0, 0).getTime();
const DAY_KEY = localDayKey(DAY);
const iso = (ms: number): string => new Date(ms).toISOString();

function usage(costUsd: number | null, costKnown = true): TaskUsage {
  return {
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    costUsd,
    costKnown,
  };
}

function task(id: string, costUsd: number): TaskRecord {
  return {
    id,
    callerId: 'caller-1',
    idempotencyKey: `key-${id}`,
    payloadHash: `hash-${id}`,
    purpose: 'grading',
    request: { purpose: 'grading', messages: [{ role: 'user', content: id }] },
    routeSnapshot: {
      configId: 'config-1',
      providerType: 'openai-compatible',
      model: 'model-1',
      toolPolicy: { preapproved: [], unmatched: 'deny' },
      fallbacks: [],
    },
    budget: { maxWallMs: 60_000 },
    deadlineAt: iso(DAY + 60_000),
    status: 'succeeded',
    attempts: 1,
    createdAt: iso(DAY),
    startedAt: iso(DAY),
    finishedAt: iso(DAY),
    result: null,
    error: null,
    usage: usage(costUsd),
    toolCalls: { total: 0, events: [] },
    permissionSummary: { requested: 0, allowed: 0, denied: 0, timedOut: 0 },
    workspaceId: null,
    schemaVersion: 2,
  };
}

function migrationSeedLine(taskId: string, costUsd: number): string {
  const payload = {
    key: usageDeltaKey(taskId, 0, 'migration'),
    taskId,
    attempt: 0,
    call: 'migration',
    periodKey: DAY_KEY,
    costUsd,
    costKnown: true,
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    recordedAt: iso(DAY),
  };
  const checksum = sha256Hex(canonicalJson({ v: 1, kind: 'delta', payload }));
  return JSON.stringify({ v: 1, kind: 'delta', checksum, payload });
}

describe('usage ledger migration recovery', () => {
  test('keeps incomplete migration evidence and its snapshot until retained usage is seeded', async () => {
    const dataDir = await tempDir();
    const llmDir = join(dataDir, 'llm');
    await mkdir(llmDir, { recursive: true });
    const logPath = join(llmDir, 'usage.log');
    const snapshotPath = join(llmDir, 'usage.log.v1.snapshot');
    const seedLine = migrationSeedLine('legacy-seed', 0.4);
    const originalSnapshot = 'PRE-MIGRATION-LEDGER\n';
    await writeFile(logPath, `${seedLine}\n`, 'utf8');
    await writeFile(snapshotPath, originalSnapshot, 'utf8');

    const options = {
      dataDir,
      clock: () => Date.now() + 60_000,
      compactionThreshold: 1,
      snapshotTtlMs: 0,
      reporter: () => undefined,
    };
    const first = new UsageLedger(options);
    await first.load();
    expect(first.isMigrationIncomplete).toBe(true);
    await expect(first.admit(DAY)).rejects.toMatchObject({ reason: 'degraded' });
    expect(await readFile(logPath, 'utf8')).toContain('"kind":"delta"');
    expect(await readFile(logPath, 'utf8')).not.toContain('"kind":"period"');
    expect(await readFile(snapshotPath, 'utf8')).toBe(originalSnapshot);

    // A second process must still see the interrupted seed rather than a compacted snapshot.
    const resumed = new UsageLedger(options);
    await resumed.load();
    expect(resumed.isMigrationIncomplete).toBe(true);
    await expect(resumed.admit(DAY)).rejects.toMatchObject({ reason: 'degraded' });

    const tasks = [task('legacy-seed', 0.4), task('legacy-rest', 0.6)];
    expect(await resumed.migrateFromTasks(tasks, DAY)).toBe(true);
    expect(resumed.isMigrationIncomplete).toBe(false);
    expect(await resumed.admit(DAY)).toMatchObject({
      periodKey: DAY_KEY,
      knownSpendUsd: 1,
      unknownCostCalls: 0,
      incomplete: false,
    });
    expect(await readFile(snapshotPath, 'utf8')).toBe(originalSnapshot);
  });
});
