import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { TaskRecord, TaskUsage } from '@ophinion/protocol/llm/descriptor';
import { TaskStore } from './task-store.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-task-store-review-'));
  dirs.push(dir);
  return dir;
}

const BASE_TIME = Date.parse('2026-01-01T12:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();
const usage: TaskUsage = {
  inputTokens: 1,
  outputTokens: 1,
  totalTokens: 2,
  costUsd: 0.001,
  costKnown: true,
};

function completedTask(id: string, payloadHash: string, finishedAtMs: number): TaskRecord {
  return {
    id,
    callerId: 'caller-1',
    idempotencyKey: 'shared-key',
    payloadHash,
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
    deadlineAt: iso(finishedAtMs + 60_000),
    status: 'succeeded',
    attempts: 1,
    createdAt: iso(finishedAtMs),
    startedAt: iso(finishedAtMs),
    finishedAt: iso(finishedAtMs),
    result: null,
    error: null,
    usage,
    toolCalls: { total: 0, events: [] },
    permissionSummary: { requested: 0, allowed: 0, denied: 0, timedOut: 0 },
    workspaceId: null,
    schemaVersion: 2,
  };
}

describe('task store idempotency retention', () => {
  test('evicting an older record cannot erase a newer task with the same idempotency key', async () => {
    const dataDir = await tempDir();
    const store = new TaskStore({
      dataDir,
      clock: () => BASE_TIME,
      retention: { maxCompleted: 1, ttlMs: 60_000 },
      reporter: () => undefined,
    });
    await store.load();
    await store.save(completedTask('older', 'hash-older', BASE_TIME));
    await store.save(completedTask('newer', 'hash-newer', BASE_TIME + 1000));

    expect(store.get('older')).toBeUndefined();
    expect(store.get('newer')?.id).toBe('newer');
    expect(store.checkIdempotency('caller-1', 'shared-key', 'hash-newer')).toEqual({
      kind: 'replay',
      taskId: 'newer',
      payloadHash: 'hash-newer',
    });
    expect(store.idempotency.lookup('caller-1', 'shared-key')).toEqual({
      taskId: 'newer',
      payloadHash: 'hash-newer',
    });
  });
});
