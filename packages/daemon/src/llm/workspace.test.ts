import {
  access,
  chmod,
  mkdtemp,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { WorkspaceError, WorkspaceManager, type WorkspaceManagerOptions } from './workspace.js';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    try {
      await chmod(join(dir, 'workspaces', 'ephemeral'), 0o700);
    } catch {
      // Directory may not exist; cleanup below still removes the temp root.
    }
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-workspaces-'));
  tempDirs.push(dir);
  return dir;
}

async function makeManager(
  options: Partial<WorkspaceManagerOptions> = {},
): Promise<{ manager: WorkspaceManager; dataDir: string }> {
  const dataDir = options.dataDir ?? (await makeTempDir());
  const manager = new WorkspaceManager({ dataDir, ...options });
  await manager.init();
  return { manager, dataDir };
}

async function modeOf(path: string): Promise<number> {
  return (await stat(path)).mode & 0o777;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

describe('workspace creation and cleanup', () => {
  test('init creates a 0700 root and ephemeral workspaces start empty and isolated', async () => {
    const { manager, dataDir } = await makeManager();
    expect(manager.rootPath).toBe(join(dataDir, 'workspaces'));
    expect(await modeOf(manager.rootPath)).toBe(0o700);

    const first = await manager.create({ taskId: 'task-1', callerId: 'caller-1' });
    expect(first.kind).toBe('ephemeral');
    expect(first.workspaceId.startsWith('ephemeral/')).toBe(true);
    expect(first.path.startsWith(manager.rootPath)).toBe(true);
    expect(first.reused).toBe(false);
    expect(await modeOf(first.path)).toBe(0o700);
    await writeFile(join(first.path, 'secret.txt'), 'first task data');
    expect(await readdir(first.path)).toEqual(['secret.txt']);

    expect(await manager.release('task-1')).toBe(true);
    expect(await exists(first.path)).toBe(false);
    expect(manager.getHandle('task-1')).toBeUndefined();
    expect(await manager.release('task-1')).toBe(false);

    const second = await manager.create({ taskId: 'task-1', callerId: 'caller-1' });
    expect(second.path).not.toBe(first.path);
    expect(await readdir(second.path)).toEqual([]);
    expect(await exists(first.path)).toBe(false);
  });

  test('concurrent ephemeral workspaces are isolated and cleaned on success, failure, cancel and shutdown', async () => {
    const { manager } = await makeManager();
    const success = await manager.create({ taskId: 'success', callerId: 'c1' });
    const failure = await manager.create({ taskId: 'failure', callerId: 'c1' });
    const cancelled = await manager.create({ taskId: 'cancel', callerId: 'c1' });
    await writeFile(join(success.path, 'a.txt'), 'a');
    expect(await readdir(failure.path)).toEqual([]);
    expect(await readdir(cancelled.path)).toEqual([]);

    expect(await manager.release('success')).toBe(true);
    expect(await manager.release('failure')).toBe(true);
    expect(await manager.release('cancel')).toBe(true);
    for (const handle of [success, failure, cancelled]) {
      expect(await exists(handle.path)).toBe(false);
    }

    const running = await manager.create({ taskId: 'running', callerId: 'c1' });
    const shared = await manager.create({
      taskId: 'shared-task',
      callerId: 'c1',
      spec: { kind: 'shared', id: 'kept' },
    });
    await writeFile(join(running.path, 'temp.txt'), 'temp');
    await writeFile(join(shared.path, 'keep.txt'), 'keep');
    const summary = await manager.shutdown();
    expect(summary).toEqual({ removed: 1, failed: 0 });
    expect(await exists(running.path)).toBe(false);
    expect(await exists(join(shared.path, 'keep.txt'))).toBe(true);
  });

  test('rejects duplicate task handles and invalid task ids', async () => {
    const { manager } = await makeManager();
    await manager.create({ taskId: 'task-1', callerId: 'c1' });
    await expect(manager.create({ taskId: 'task-1', callerId: 'c1' })).rejects.toMatchObject({
      code: 'conflict',
    });
    for (const taskId of ['', '..', 'a/b', 'a\\b', '.hidden']) {
      await expect(manager.create({ taskId, callerId: 'c1' })).rejects.toMatchObject({
        code: 'invalid_request',
      });
    }
    expect(() => new WorkspaceManager({ dataDir: '   ' })).toThrow(WorkspaceError);
  });
});

describe('shared workspaces', () => {
  test('reuses a caller-scoped workspace and isolates the same id across callers', async () => {
    const { manager, dataDir } = await makeManager();
    const first = await manager.create({
      taskId: 'task-1',
      callerId: 'alice',
      spec: { kind: 'shared', id: 'study' },
    });
    expect(first.workspaceId).toBe('shared/alice/study');
    expect(first.path).toBe(join(dataDir, 'workspaces', 'shared', 'alice', 'study'));
    expect(first.reused).toBe(false);
    await writeFile(join(first.path, 'notes.txt'), 'alice notes');
    expect(await manager.release('task-1')).toBe(true);
    expect(await exists(first.path)).toBe(true);

    const second = await manager.create({
      taskId: 'task-2',
      callerId: 'alice',
      spec: { kind: 'shared', id: 'study' },
    });
    expect(second.reused).toBe(true);
    expect(second.path).toBe(first.path);
    expect(await readdir(second.path)).toEqual(['notes.txt']);

    const bob = await manager.create({
      taskId: 'task-3',
      callerId: 'bob',
      spec: { kind: 'shared', id: 'study' },
    });
    expect(bob.path).not.toBe(first.path);
    expect(bob.reused).toBe(false);
    expect(await readdir(bob.path)).toEqual([]);
  });

  test('shared workspace TTL expires stale files and reuse refreshes retention', async () => {
    let now = 1_700_000_000_000;
    const { manager } = await makeManager({
      clock: () => now,
      sharedTtlMs: 1000,
    });
    const first = await manager.create({
      taskId: 'task-1',
      callerId: 'alice',
      spec: { kind: 'shared', id: 'ttl' },
    });
    await writeFile(join(first.path, 'file.txt'), 'data');
    await utimes(first.path, new Date(now), new Date(now));
    await manager.release('task-1');

    const touched = await manager.create({
      taskId: 'task-2',
      callerId: 'alice',
      spec: { kind: 'shared', id: 'ttl' },
    });
    expect(touched.reused).toBe(true);
    await manager.release('task-2');
    now += 800;
    const stillFresh = await manager.create({
      taskId: 'task-3',
      callerId: 'alice',
      spec: { kind: 'shared', id: 'ttl' },
    });
    expect(stillFresh.reused).toBe(true);
    expect(await exists(join(stillFresh.path, 'file.txt'))).toBe(true);
    await manager.release('task-3');

    now += 1200;
    const expired = await manager.create({
      taskId: 'task-4',
      callerId: 'alice',
      spec: { kind: 'shared', id: 'ttl' },
    });
    expect(expired.reused).toBe(false);
    expect(await readdir(expired.path)).toEqual([]);
  });

  test('rejects traversal and malformed workspace ids and caller scopes', async () => {
    const { manager, dataDir } = await makeManager();
    const invalidIds = [
      '',
      '.',
      '..',
      '../escape',
      'a/b',
      'a\\b',
      '/absolute',
      '.hidden',
      'has space',
      'null\u0000byte',
      'x'.repeat(65),
    ];
    for (const id of invalidIds) {
      await expect(
        manager.create({ taskId: 'task-1', callerId: 'alice', spec: { kind: 'shared', id } }),
      ).rejects.toMatchObject({ code: 'invalid_request' });
    }
    for (const callerId of ['', '.', '..', '../alice', 'a/b', 'x'.repeat(65)]) {
      await expect(
        manager.create({
          taskId: 'task-1',
          callerId,
          spec: { kind: 'shared', id: 'study' },
        }),
      ).rejects.toMatchObject({ code: 'invalid_request' });
    }
    await expect(
      manager.create({
        taskId: 'task-1',
        callerId: 'a'.repeat(30),
        spec: { kind: 'shared', id: 'b'.repeat(35) },
      }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(await exists(join(dataDir, 'escape'))).toBe(false);
    expect(await exists(join(dataDir, 'workspaces', 'escape'))).toBe(false);

    const valid = await manager.create({
      taskId: 'task-2',
      callerId: 'alice-1',
      spec: { kind: 'shared', id: 'report-2026_v1.data' },
    });
    expect(valid.path.startsWith(manager.rootPath)).toBe(true);
  });

  test('enforces shared workspace count and reports truncated quota scans as workspace_limit', async () => {
    const { manager } = await makeManager({ maxSharedWorkspaces: 2 });
    const one = await manager.create({
      taskId: 'task-1',
      callerId: 'alice',
      spec: { kind: 'shared', id: 'one' },
    });
    await manager.release('task-1');
    const two = await manager.create({
      taskId: 'task-2',
      callerId: 'alice',
      spec: { kind: 'shared', id: 'two' },
    });
    await manager.release('task-2');
    const reused = await manager.create({
      taskId: 'task-3',
      callerId: 'alice',
      spec: { kind: 'shared', id: 'one' },
    });
    expect(reused.reused).toBe(true);
    await manager.release('task-3');
    await expect(
      manager.create({
        taskId: 'task-4',
        callerId: 'alice',
        spec: { kind: 'shared', id: 'three' },
      }),
    ).rejects.toMatchObject({ code: 'workspace_limit' });
    expect(await exists(join(one.path))).toBe(true);
    expect(await exists(join(two.path))).toBe(true);

    const scanned = await makeManager({ maxSharedWorkspaces: 10, maxScanEntries: 1 });
    const scannedOne = await scanned.manager.create({
      taskId: 'task-1',
      callerId: 'alice',
      spec: { kind: 'shared', id: 'one' },
    });
    await scanned.manager.release('task-1');
    const scannedTwo = await scanned.manager.create({
      taskId: 'task-2',
      callerId: 'alice',
      spec: { kind: 'shared', id: 'two' },
    });
    await scanned.manager.release('task-2');
    await expect(
      scanned.manager.create({
        taskId: 'task-3',
        callerId: 'alice',
        spec: { kind: 'shared', id: 'three' },
      }),
    ).rejects.toMatchObject({ code: 'workspace_limit' });
    expect(await exists(scannedOne.path)).toBe(true);
    expect(await exists(scannedTwo.path)).toBe(true);
  });
});

describe('workspace quotas and bounds', () => {
  test('detects size, file-count and truncated-scan quota violations', async () => {
    const bySize = await makeManager({ maxWorkspaceBytes: 10 });
    const handle = await bySize.manager.create({ taskId: 'task-1', callerId: 'c1' });
    await writeFile(join(handle.path, 'a.txt'), '12345678901');
    expect(await bySize.manager.checkQuota('task-1')).toMatchObject({
      ok: false,
      code: 'workspace_limit',
      reason: 'size',
    });
    await writeFile(join(handle.path, 'a.txt'), '12345');
    expect(await bySize.manager.checkQuota('task-1')).toEqual({ ok: true, bytes: 5, files: 1 });
    expect(await bySize.manager.checkQuota('missing')).toMatchObject({
      ok: false,
      code: 'not_found',
      reason: 'not_found',
    });

    const byFiles = await makeManager({ maxWorkspaceFiles: 2 });
    const filesHandle = await byFiles.manager.create({ taskId: 'task-1', callerId: 'c1' });
    await writeFile(join(filesHandle.path, 'a.txt'), 'a');
    await writeFile(join(filesHandle.path, 'b.txt'), 'b');
    expect(await byFiles.manager.checkQuota('task-1')).toEqual({ ok: true, bytes: 2, files: 2 });
    await writeFile(join(filesHandle.path, 'c.txt'), 'c');
    expect(await byFiles.manager.checkQuota('task-1')).toMatchObject({
      ok: false,
      code: 'workspace_limit',
      reason: 'file_count',
    });

    const byScan = await makeManager({ maxScanEntries: 2, maxWorkspaceFiles: 100 });
    const scanHandle = await byScan.manager.create({ taskId: 'task-1', callerId: 'c1' });
    await writeFile(join(scanHandle.path, 'a.txt'), 'a');
    await writeFile(join(scanHandle.path, 'b.txt'), 'b');
    await writeFile(join(scanHandle.path, 'c.txt'), 'c');
    expect(await byScan.manager.checkQuota('task-1')).toMatchObject({
      ok: false,
      code: 'workspace_limit',
      reason: 'scan_truncated',
    });
  });

  test('quota scan does not follow symlinks out of the workspace', async () => {
    const { manager, dataDir } = await makeManager({
      maxWorkspaceBytes: 1000,
      maxWorkspaceFiles: 10,
    });
    const outside = join(dataDir, 'outside.bin');
    await writeFile(outside, 'x'.repeat(5000));
    const handle = await manager.create({ taskId: 'task-1', callerId: 'c1' });
    await symlink(outside, join(handle.path, 'link.bin'));
    const result = await manager.checkQuota('task-1');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.files).toBe(1);
      expect(result.bytes).toBeLessThan(1000);
    }
  });

  test('bounded ephemeral and open-handle caps reject overflow and recover after release', async () => {
    const { manager } = await makeManager({ maxEphemeralWorkspaces: 1, maxOpenHandles: 2 });
    await manager.create({ taskId: 'task-1', callerId: 'c1' });
    await expect(manager.create({ taskId: 'task-2', callerId: 'c1' })).rejects.toMatchObject({
      code: 'workspace_limit',
    });
    await manager.release('task-1');
    const second = await manager.create({ taskId: 'task-2', callerId: 'c1' });
    const shared = await manager.create({
      taskId: 'task-3',
      callerId: 'c1',
      spec: { kind: 'shared', id: 'shared' },
    });
    expect(shared.reused).toBe(false);
    await expect(manager.create({ taskId: 'task-4', callerId: 'c1' })).rejects.toMatchObject({
      code: 'workspace_limit',
    });
    await manager.release('task-2');
    await expect(manager.release('task-3')).resolves.toBe(true);
    expect(second.path).toBeTruthy();
  });

  test('cleanup failures are reported and surfaced as internal errors', async () => {
    const errors: unknown[] = [];
    const { manager } = await makeManager({ onError: (error) => errors.push(error) });
    const handle = await manager.create({ taskId: 'task-1', callerId: 'c1' });
    const ephemeralRoot = join(manager.rootPath, 'ephemeral');
    await chmod(ephemeralRoot, 0o500);
    try {
      await expect(manager.release('task-1')).rejects.toMatchObject({ code: 'internal' });
      expect(errors.length).toBeGreaterThan(0);
    } finally {
      await chmod(ephemeralRoot, 0o700);
    }
    expect(handle.path).toBeTruthy();
  });
});

describe('startup cleanup', () => {
  test('init removes stale ephemeral workspaces and expired shared workspaces but keeps fresh ones', async () => {
    const dataDir = await makeTempDir();
    const now = 1_700_000_000_000;
    const first = new WorkspaceManager({
      dataDir,
      clock: () => now,
      ephemeralGraceMs: 1000,
      sharedTtlMs: 1000,
    });
    await first.init();
    const staleEphemeral = await first.create({ taskId: 'stale', callerId: 'c1' });
    const freshEphemeral = await first.create({ taskId: 'fresh', callerId: 'c1' });
    const staleShared = await first.create({
      taskId: 'shared-old',
      callerId: 'alice',
      spec: { kind: 'shared', id: 'old' },
    });
    const freshShared = await first.create({
      taskId: 'shared-fresh',
      callerId: 'alice',
      spec: { kind: 'shared', id: 'fresh' },
    });
    const oldDate = new Date(now - 5000);
    await utimes(staleEphemeral.path, oldDate, oldDate);
    await utimes(freshEphemeral.path, new Date(now), new Date(now));
    await utimes(staleShared.path, oldDate, oldDate);
    await utimes(freshShared.path, new Date(now), new Date(now));

    const second = new WorkspaceManager({
      dataDir,
      clock: () => now,
      ephemeralGraceMs: 1000,
      sharedTtlMs: 1000,
    });
    const summary = await second.init();
    expect(summary).toEqual({ removedEphemeral: 1, removedShared: 1, truncated: false });
    expect(await exists(staleEphemeral.path)).toBe(false);
    expect(await exists(freshEphemeral.path)).toBe(true);
    expect(await exists(staleShared.path)).toBe(false);
    expect(await exists(freshShared.path)).toBe(true);
  });

  test('startup cleanup removes empty caller directories and reports truncated scans', async () => {
    const dataDir = await makeTempDir();
    const now = 1_700_000_000_000;
    const first = new WorkspaceManager({
      dataDir,
      clock: () => now,
      sharedTtlMs: 1000,
    });
    await first.init();
    const oldOnly = await first.create({
      taskId: 'task-1',
      callerId: 'bob',
      spec: { kind: 'shared', id: 'old' },
    });
    const oldDate = new Date(now - 5000);
    await utimes(oldOnly.path, oldDate, oldDate);
    const second = new WorkspaceManager({ dataDir, clock: () => now, sharedTtlMs: 1000 });
    const summary = await second.init();
    expect(summary.removedShared).toBe(1);
    expect(await exists(join(first.rootPath, 'shared', 'bob'))).toBe(false);

    const truncatedDir = await makeTempDir();
    const truncatedFirst = new WorkspaceManager({
      dataDir: truncatedDir,
      clock: () => now,
      ephemeralGraceMs: 0,
    });
    await truncatedFirst.init();
    const a = await truncatedFirst.create({ taskId: 'a', callerId: 'c1' });
    const b = await truncatedFirst.create({ taskId: 'b', callerId: 'c1' });
    const veryOld = new Date(now - 10_000);
    await utimes(a.path, veryOld, veryOld);
    await utimes(b.path, veryOld, veryOld);
    const truncatedSecond = new WorkspaceManager({
      dataDir: truncatedDir,
      clock: () => now,
      ephemeralGraceMs: 0,
      maxScanEntries: 1,
    });
    const truncatedSummary = await truncatedSecond.init();
    expect(truncatedSummary.truncated).toBe(true);
    expect(truncatedSummary.removedEphemeral).toBeLessThanOrEqual(1);
  });
});
