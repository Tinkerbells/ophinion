import { writeFileSync } from 'node:fs';
import { lstat, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type * as FsPromises from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { exportLearningBackupFromStore, restoreLearningBackup } from './backup.js';
import { LearningJournal } from './journal.js';

const t0 = Date.parse('2026-01-01T00:00:00.000Z');
const dirs: string[] = [];

const fsHook = vi.hoisted(() => ({
  syncs: [] as Array<{ path: string; flags: string }>,
  failSync: null as ((path: string, flags: string) => boolean) | null,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  const open = (async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args);
    const path = String(args[0]);
    const flags = typeof args[1] === 'string' ? args[1] : '';
    return new Proxy(handle, {
      get(target, property) {
        if (property === 'sync') {
          return async () => {
            if (fsHook.failSync?.(path, flags) === true) {
              fsHook.failSync = null;
              throw new Error('injected sync failure');
            }
            await target.sync();
            fsHook.syncs.push({ path, flags });
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as FileHandle;
  }) as typeof actual.open;
  return { ...actual, open };
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-backup-durability-review-'));
  dirs.push(dir);
  return dir;
}

async function createSourceStore(dataDir: string): Promise<void> {
  const journal = new LearningJournal({ dataDir, now: () => t0, onError: () => {} });
  await journal.append({
    type: 'concept.upserted',
    payload: { concept: { id: 'a', title: 'Alpha', topic: 'general' } },
  });
  await journal.close();
}

async function createBackup(): Promise<{ source: string; backupDir: string }> {
  const source = await tempDir();
  await createSourceStore(source);
  const backupDir = join(await tempDir(), 'backup');
  await exportLearningBackupFromStore({ dataDir: source, destination: backupDir });
  return { source, backupDir };
}

afterEach(async () => {
  vi.restoreAllMocks();
  fsHook.syncs.length = 0;
  fsHook.failSync = null;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('learning backup durability', () => {
  test('syncs exported files, manifest and staging/parent directory metadata', async () => {
    const source = await tempDir();
    await createSourceStore(source);
    const backupParent = await tempDir();
    const destination = join(backupParent, 'backup');
    fsHook.syncs.length = 0;

    await exportLearningBackupFromStore({ dataDir: source, destination });

    const scoped = fsHook.syncs.filter((entry) => entry.path.startsWith(backupParent));
    const filePaths = scoped.filter((entry) => entry.flags !== 'r').map((entry) => entry.path);
    expect(filePaths.some((path) => path.endsWith('/learning/journal.jsonl'))).toBe(true);
    expect(filePaths.some((path) => path.endsWith('/learning/snapshot.json'))).toBe(true);
    expect(filePaths.some((path) => path.endsWith('/manifest.json'))).toBe(true);
    const dirPaths = scoped.filter((entry) => entry.flags === 'r').map((entry) => entry.path);
    expect(dirPaths).toContain(backupParent);
    const stagingDirs = dirPaths.filter((path) =>
      path.startsWith(join(backupParent, '.ophinion-backup-')),
    );
    expect(stagingDirs.some((path) => path.endsWith('/learning'))).toBe(true);
    expect(stagingDirs.some((path) => !path.endsWith('/learning'))).toBe(true);
  });

  test('preserves files created in the destination while staging an export', async () => {
    const source = await tempDir();
    await createSourceStore(source);
    const destination = await tempDir();
    const concurrentFile = join(destination, 'concurrent');
    fsHook.failSync = (path) => {
      if (path.endsWith('/manifest.json')) writeFileSync(concurrentFile, 'keep');
      return false;
    };
    await expect(
      exportLearningBackupFromStore({ dataDir: source, destination }),
    ).rejects.toMatchObject({ code: 'io' });
    expect(await readFile(concurrentFile, 'utf8')).toBe('keep');
  });
  test('fails export cleanly and removes staging when the manifest sync fails', async () => {
    const source = await tempDir();
    await createSourceStore(source);
    const backupParent = await tempDir();
    const destination = join(backupParent, 'backup');
    fsHook.failSync = (path) => path.startsWith(backupParent) && path.endsWith('/manifest.json');

    await expect(
      exportLearningBackupFromStore({ dataDir: source, destination }),
    ).rejects.toMatchObject({ name: 'LearningBackupError', code: 'io' });
    await expect(lstat(destination)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readdir(backupParent)).toEqual([]);
  });

  test('rolls back the installed export when parent directory sync fails', async () => {
    const source = await tempDir();
    await createSourceStore(source);
    const backupParent = await tempDir();
    const destination = join(backupParent, 'backup');
    fsHook.failSync = (path, flags) => path === backupParent && flags === 'r';

    await expect(
      exportLearningBackupFromStore({ dataDir: source, destination }),
    ).rejects.toMatchObject({ name: 'LearningBackupError', code: 'io' });
    await expect(lstat(destination)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readdir(backupParent)).toEqual([]);
  });

  test('syncs restored files, staging tree and installed data directory metadata', async () => {
    const { backupDir } = await createBackup();
    const target = join(await tempDir(), 'restored');
    fsHook.syncs.length = 0;

    await restoreLearningBackup({ source: backupDir, dataDir: target });

    const scoped = fsHook.syncs.filter((entry) => entry.path.startsWith(target));
    const filePaths = scoped.filter((entry) => entry.flags !== 'r').map((entry) => entry.path);
    expect(filePaths.some((path) => path.endsWith('/learning/journal.jsonl'))).toBe(true);
    expect(filePaths.some((path) => path.endsWith('/learning/snapshot.json'))).toBe(true);
    const dirPaths = scoped.filter((entry) => entry.flags === 'r').map((entry) => entry.path);
    expect(dirPaths).toContain(target);
    const stagingDirs = dirPaths.filter((path) =>
      path.startsWith(join(target, '.restore-staging-')),
    );
    expect(stagingDirs.some((path) => path.endsWith('/learning'))).toBe(true);
    expect(stagingDirs.some((path) => !path.endsWith('/learning'))).toBe(true);
  });

  test('fails restore cleanly when a staged file sync fails', async () => {
    const { backupDir } = await createBackup();
    const target = join(await tempDir(), 'restored');
    fsHook.failSync = (path) => path.startsWith(target) && path.endsWith('/learning/snapshot.json');

    await expect(
      restoreLearningBackup({ source: backupDir, dataDir: target }),
    ).rejects.toMatchObject({ name: 'LearningBackupError', code: 'io' });
    await expect(lstat(join(target, 'learning'))).rejects.toMatchObject({ code: 'ENOENT' });
    const entries = await readdir(target).catch(() => []);
    expect(entries).toEqual([]);
  });

  test('rolls back the installed store when data directory sync fails', async () => {
    const { backupDir } = await createBackup();
    const target = join(await tempDir(), 'restored');
    fsHook.failSync = (path, flags) => path === target && flags === 'r';

    await expect(
      restoreLearningBackup({ source: backupDir, dataDir: target }),
    ).rejects.toMatchObject({ name: 'LearningBackupError', code: 'io' });
    await expect(lstat(join(target, 'learning'))).rejects.toMatchObject({ code: 'ENOENT' });
    const entries = await readdir(target).catch(() => []);
    expect(entries).toEqual([]);
  });
});
