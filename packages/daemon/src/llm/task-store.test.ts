import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { PermissionRequest, TaskRecord, TaskStatus } from '@ophinion/protocol/llm/descriptor';
import {
  IdempotencyIndex,
  TaskStore,
  UnsupportedTaskStoreSchemaVersionError,
  canonicalJson,
  hashTaskPayload,
  idempotencyKeyFor,
  nodeTaskStoreFs,
  sha256Hex,
  type TaskStoreErrorContext,
  type TaskStoreErrorReporter,
  type TaskStoreFs,
} from './task-store.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-task-store-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const BASE_TIME = Date.parse('2026-01-01T12:00:00.000Z');

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function makeTask(overrides: Partial<TaskRecord> & { id: string }): TaskRecord {
  const id = overrides.id;
  const request = overrides.request ?? {
    purpose: 'grading',
    messages: [{ role: 'user', content: `task ${id}` }],
  };
  return {
    id,
    callerId: overrides.callerId ?? 'caller-1',
    idempotencyKey: overrides.idempotencyKey ?? `key-${id}`,
    payloadHash: overrides.payloadHash ?? hashTaskPayload(request),
    purpose: overrides.purpose ?? 'grading',
    request,
    routeSnapshot: overrides.routeSnapshot ?? {
      configId: 'config-1',
      providerType: 'openai-compatible',
      model: 'model-1',
      toolPolicy: { preapproved: [], unmatched: 'deny' },
      fallbacks: [],
    },
    budget: overrides.budget ?? { maxWallMs: 60_000 },
    deadlineAt: overrides.deadlineAt ?? iso(BASE_TIME + 60_000),
    status: overrides.status ?? 'queued',
    attempts: overrides.attempts ?? 0,
    createdAt: overrides.createdAt ?? iso(BASE_TIME),
    startedAt: overrides.startedAt ?? null,
    finishedAt: overrides.finishedAt ?? null,
    result: overrides.result ?? null,
    error: overrides.error ?? null,
    usage: overrides.usage ?? null,
    toolCalls: overrides.toolCalls ?? { total: 0, events: [] },
    permissionSummary: overrides.permissionSummary ?? {
      requested: 0,
      allowed: 0,
      denied: 0,
      timedOut: 0,
    },
    workspaceId: overrides.workspaceId ?? null,
    schemaVersion: overrides.schemaVersion ?? 1,
  };
}

function makePermission(taskId: string, requestId = `perm-${taskId}`): PermissionRequest {
  return {
    id: requestId,
    taskId,
    callerId: 'caller-1',
    source: 'mcp',
    tool: { kind: 'mcp', server: 'web', tool: 'search' },
    actions: ['allow', 'deny'],
    createdAt: iso(BASE_TIME),
    expiresAt: iso(BASE_TIME + 30_000),
  };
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

class SpyFs implements TaskStoreFs {
  opens: Array<{ path: string; flags: string }> = [];
  renames: Array<{ from: string; to: string }> = [];
  syncCalls = 0;

  constructor(private readonly inner: TaskStoreFs = nodeTaskStoreFs) {}

  mkdir(path: string, options: { recursive: true }): Promise<void> {
    return this.inner.mkdir(path, options);
  }

  readFile(path: string, encoding: 'utf8'): Promise<string> {
    return this.inner.readFile(path, encoding);
  }

  async open(path: string, flags: 'a' | 'w' | 'r') {
    this.opens.push({ path, flags });
    const handle = await this.inner.open(path, flags);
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
    return this.inner.rename(oldPath, newPath);
  }

  unlink(path: string): Promise<void> {
    return this.inner.unlink(path);
  }
}

describe('TaskStore', () => {
  test('replays latest task state including awaiting_permission and pending permissions after restart', async () => {
    const dataDir = await makeTempDir();
    const first = new TaskStore({ dataDir, clock: () => BASE_TIME });
    await first.load();
    const queued = makeTask({ id: 'queued', status: 'queued' });
    const awaiting = makeTask({ id: 'awaiting', status: 'awaiting_permission' });
    const snapshot = { ...awaiting, status: 'queued' as TaskStatus, result: null };
    await first.save(snapshot);
    await first.save({
      ...awaiting,
      result: {
        text: 'partial',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 0, costKnown: true },
      },
    });
    await first.save(queued);
    await first.putPermission(makePermission('awaiting'));
    await first.flush();

    const second = new TaskStore({
      dataDir,
      clock: () => BASE_TIME,
      reporter: () => undefined,
    });
    await second.load();
    expect(second.get('queued')?.status).toBe('queued');
    expect(second.get('awaiting')?.status).toBe('awaiting_permission');
    expect(second.get('awaiting')?.result?.text).toBe('partial');
    expect(second.listPendingPermissions().map((request) => request.id)).toEqual(['perm-awaiting']);
    expect(second.getPendingPermission('perm-awaiting')?.status).toBe('pending');
    expect(second.recordCount).toBe(2);
    expect(first.logPath).toBe(join(dataDir, 'llm', 'tasks.log'));

    await second.resolvePermission({
      requestId: 'perm-awaiting',
      taskId: 'awaiting',
      decision: 'allow',
      resolvedAt: iso(BASE_TIME + 1000),
    });
    await second.save({
      ...(second.get('awaiting') as TaskRecord),
      status: 'succeeded',
      finishedAt: iso(BASE_TIME + 2000),
    });
    expect(second.pendingPermissionCount).toBe(0);
    expect(second.listPendingPermissions()).toEqual([]);
  });

  test('ignores an incomplete trailing line and keeps earlier records', async () => {
    const dataDir = await makeTempDir();
    const store = new TaskStore({ dataDir, clock: () => BASE_TIME });
    await store.load();
    await store.save(makeTask({ id: 'first' }));
    const logPath = store.logPath;
    const before = await readFile(logPath, 'utf8');
    await writeFile(logPath, `${before}{"v":1,"kind":"task","checksum":"partial`, 'utf8');

    const reporter = collectingReporter();
    const recovered = new TaskStore({
      dataDir,
      clock: () => BASE_TIME,
      reporter: reporter.reporter,
    });
    await recovered.load();
    expect(recovered.get('first')?.id).toBe('first');
    expect(recovered.recordCount).toBe(1);
    expect(reporter.errors).toHaveLength(0);

    await recovered.save(makeTask({ id: 'after-crash' }));
    await recovered.flush();
    const reloaded = new TaskStore({
      dataDir,
      clock: () => BASE_TIME,
      reporter: () => undefined,
    });
    await reloaded.load();
    expect(reloaded.get('first')?.id).toBe('first');
    expect(reloaded.get('after-crash')?.id).toBe('after-crash');
  });

  test('quarantines a corrupt middle record and continues with later valid records', async () => {
    const dataDir = await makeTempDir();
    const store = new TaskStore({ dataDir, clock: () => BASE_TIME });
    await store.load();
    await store.save(makeTask({ id: 'first' }));
    await store.save(makeTask({ id: 'last' }));
    const lines = (await readFile(store.logPath, 'utf8')).trimEnd().split('\n');
    const corrupt = '{"v":1,"kind":"task","checksum":"deadbeef","payload":{"id":"bad"}}';
    expect(lines).toHaveLength(2);
    await writeFile(store.logPath, `${lines[0]}\n${corrupt}\n${lines[1]}\n`, 'utf8');

    const reporter = collectingReporter();
    const recovered = new TaskStore({
      dataDir,
      clock: () => BASE_TIME,
      reporter: reporter.reporter,
    });
    await recovered.load();
    expect(recovered.get('first')?.id).toBe('first');
    expect(recovered.get('last')?.id).toBe('last');
    expect(recovered.recordCount).toBe(2);
    expect(reporter.errors.some((entry) => entry.context.operation === 'load')).toBe(true);
    expect(reporter.errors.some((entry) => entry.context.line === 2)).toBe(true);
    const quarantined = await readdir(join(dataDir, 'llm', 'quarantine'));
    expect(quarantined.length).toBeGreaterThan(0);
    const quarantinedContent = await readFile(
      join(dataDir, 'llm', 'quarantine', quarantined[0] as string),
      'utf8',
    );
    expect(quarantinedContent).toContain(corrupt);
  });

  test('rejects a newer schema version instead of guessing', async () => {
    const dataDir = await makeTempDir();
    const store = new TaskStore({ dataDir, clock: () => BASE_TIME });
    await store.load();
    await store.save(makeTask({ id: 'first' }));
    const line = JSON.stringify({ v: 2, kind: 'task', checksum: 'x', payload: {} });
    await writeFile(store.logPath, `${line}\n`, 'utf8');
    const reporter = collectingReporter();
    const future = new TaskStore({
      dataDir,
      clock: () => BASE_TIME,
      reporter: reporter.reporter,
    });
    await expect(future.load()).rejects.toBeInstanceOf(UnsupportedTaskStoreSchemaVersionError);
    expect(reporter.errors.length).toBeGreaterThan(0);
  });

  test('compacts atomically through a synced temp file and rename', async () => {
    const dataDir = await makeTempDir();
    const spy = new SpyFs();
    const store = new TaskStore({ dataDir, fs: spy, clock: () => BASE_TIME });
    await store.load();
    await store.save(makeTask({ id: 'a' }));
    await store.save({ ...makeTask({ id: 'a' }), status: 'succeeded' });
    await store.save(makeTask({ id: 'b' }));
    await store.putPermission(makePermission('b', 'perm-b'));
    await store.compact();

    expect(spy.opens.some((entry) => entry.flags === 'w' && entry.path.endsWith('.tmp'))).toBe(
      true,
    );
    expect(spy.syncCalls).toBeGreaterThan(0);
    expect(spy.renames).toHaveLength(1);
    expect(spy.renames[0]?.to).toBe(store.logPath);
    const lines = (await readFile(store.logPath, 'utf8')).trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(await readdir(join(dataDir, 'llm'))).not.toContain('tasks.log.tmp');

    const reloaded = new TaskStore({ dataDir, clock: () => BASE_TIME });
    await reloaded.load();
    expect(reloaded.recordCount).toBe(2);
    expect(reloaded.pendingPermissionCount).toBe(1);
  });

  test('evicts completed tasks by count and TTL while preserving active tasks', async () => {
    const dataDir = await makeTempDir();
    let now = BASE_TIME;
    const store = new TaskStore({
      dataDir,
      clock: () => now,
      retention: { maxCompleted: 2, ttlMs: 1000 },
    });
    await store.load();
    const active = makeTask({
      id: 'active',
      status: 'queued',
      createdAt: iso(BASE_TIME - 10_000),
    });
    await store.save(active);
    const completed = (id: string, finishedAt: string) =>
      makeTask({ id, status: 'succeeded', createdAt: finishedAt, finishedAt });
    await store.save(completed('c1', iso(now)));
    await store.save(completed('c2', iso(now)));
    await store.save(completed('c3', iso(now)));
    expect(store.get('c1')).toBeUndefined();
    expect(store.get('c2')).toBeDefined();
    expect(store.get('c3')).toBeDefined();
    expect(store.get('active')).toBeDefined();
    expect(store.idempotency.lookup('caller-1', 'key-c1')).toBeUndefined();
    expect(
      store.checkIdempotency('caller-1', 'key-c2', makeTask({ id: 'c2' }).payloadHash),
    ).toEqual({
      kind: 'replay',
      taskId: 'c2',
      payloadHash: makeTask({ id: 'c2' }).payloadHash,
    });

    now += 2000;
    await store.save(completed('c4', iso(now)));
    expect(store.get('c2')).toBeUndefined();
    expect(store.get('c3')).toBeUndefined();
    expect(store.get('c4')).toBeDefined();
    expect(store.get('active')).toBeDefined();
    expect(store.recordCount).toBe(2);
  });

  test('reports write failures and leaves in-memory state unchanged', async () => {
    const dataDir = await makeTempDir();
    const reporter = collectingReporter();
    const failingFs: TaskStoreFs = {
      ...nodeTaskStoreFs,
      async open(path, flags) {
        if (flags === 'a') {
          return {
            writeFile: () => Promise.reject(new Error('disk full')),
            sync: () => Promise.resolve(),
            close: () => Promise.resolve(),
          };
        }
        return nodeTaskStoreFs.open(path, flags);
      },
    };
    const store = new TaskStore({
      dataDir,
      fs: failingFs,
      reporter: reporter.reporter,
      clock: () => BASE_TIME,
    });
    await store.load();
    await expect(store.save(makeTask({ id: 'fail' }))).rejects.toThrow('disk full');
    expect(store.get('fail')).toBeUndefined();
    expect(reporter.errors.some((entry) => entry.context.operation === 'append')).toBe(true);
  });
});

describe('IdempotencyIndex and canonical payload hashing', () => {
  test('canonical JSON is key-order independent and payload hash includes tool policy', () => {
    expect(canonicalJson({ b: 1, a: { d: true, c: [2, 1] } })).toBe(
      canonicalJson({ a: { c: [2, 1], d: true }, b: 1 }),
    );
    expect(sha256Hex('abc')).toHaveLength(64);
    const base = {
      purpose: 'grading',
      messages: [{ role: 'user', content: 'grade this' }],
    };
    const withDeny = hashTaskPayload({
      ...base,
      toolPolicy: { preapproved: [], unmatched: 'deny' },
    });
    const withAsk = hashTaskPayload({ ...base, toolPolicy: { preapproved: [], unmatched: 'ask' } });
    expect(withDeny).not.toBe(withAsk);
    const withKey = hashTaskPayload({ ...base, idempotencyKey: 'ignored-1' });
    const withoutKey = hashTaskPayload(base);
    expect(withKey).toBe(withoutKey);
  });

  test('caller-scoped keys, in-flight/completed replay, conflict and independent callers', () => {
    const index = new IdempotencyIndex();
    expect(idempotencyKeyFor('caller-a', 'k')).not.toBe(idempotencyKeyFor('caller-b', 'k'));
    expect(index.check('caller-a', 'k', 'hash-1')).toEqual({ kind: 'new' });
    index.remember({
      id: 'task-1',
      callerId: 'caller-a',
      idempotencyKey: 'k',
      payloadHash: 'hash-1',
    });
    expect(index.check('caller-a', 'k', 'hash-1')).toEqual({
      kind: 'replay',
      taskId: 'task-1',
      payloadHash: 'hash-1',
    });
    expect(index.check('caller-a', 'k', 'hash-2')).toEqual({
      kind: 'conflict',
      taskId: 'task-1',
      payloadHash: 'hash-1',
    });
    expect(index.check('caller-b', 'k', 'hash-1')).toEqual({ kind: 'new' });
    index.remember({
      id: 'task-2',
      callerId: 'caller-b',
      idempotencyKey: 'k',
      payloadHash: 'hash-1',
    });
    expect(index.size).toBe(2);
  });

  test('rebuilds from retained records, prunes evicted task ids and keeps a bound', () => {
    const index = new IdempotencyIndex({ maxEntries: 2 });
    index.remember({ id: 't1', callerId: 'c', idempotencyKey: 'k1', payloadHash: 'h1' });
    index.remember({ id: 't2', callerId: 'c', idempotencyKey: 'k2', payloadHash: 'h2' });
    index.remember({ id: 't3', callerId: 'c', idempotencyKey: 'k3', payloadHash: 'h3' });
    expect(index.size).toBe(2);
    expect(index.lookup('c', 'k1')).toBeUndefined();
    expect(index.lookup('c', 'k3')?.taskId).toBe('t3');

    index.rebuild([
      { id: 't2', callerId: 'c', idempotencyKey: 'k2', payloadHash: 'h2' },
      { id: 't3', callerId: 'c', idempotencyKey: 'k3', payloadHash: 'h3' },
    ]);
    expect(index.size).toBe(2);
    expect(index.retain(new Set(['t3']))).toBe(1);
    expect(index.lookup('c', 'k2')).toBeUndefined();
    expect(index.lookup('c', 'k3')?.taskId).toBe('t3');
  });

  test('TaskStore rebuilds and prunes idempotency entries with retained records', async () => {
    const dataDir = await makeTempDir();
    const store = new TaskStore({
      dataDir,
      clock: () => BASE_TIME,
      retention: { maxCompleted: 10, ttlMs: 60_000 },
    });
    await store.load();
    const record = makeTask({
      id: 'task-a',
      callerId: 'caller-a',
      idempotencyKey: 'same-key',
      payloadHash: 'payload-1',
    });
    await store.save(record);
    await store.flush();

    const reloaded = new TaskStore({
      dataDir,
      clock: () => BASE_TIME,
      retention: { maxCompleted: 10, ttlMs: 60_000 },
    });
    await reloaded.load();
    expect(reloaded.checkIdempotency('caller-a', 'same-key', 'payload-1')).toEqual({
      kind: 'replay',
      taskId: 'task-a',
      payloadHash: 'payload-1',
    });
    expect(reloaded.checkIdempotency('caller-a', 'same-key', 'payload-2')).toEqual({
      kind: 'conflict',
      taskId: 'task-a',
      payloadHash: 'payload-1',
    });
    expect(reloaded.checkIdempotency('caller-b', 'same-key', 'payload-1')).toEqual({
      kind: 'new',
    });
    expect(await reloaded.remove('task-a')).toBe(true);
    expect(reloaded.idempotency.size).toBe(0);
  });
});
