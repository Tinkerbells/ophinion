import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  RuntimeTokenError,
  createRuntimeTokenAuthenticator,
  loadOrCreateRuntimeToken,
} from './token.js';

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-token-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('runtime token file', () => {
  test('creates a 0600 token under a 0700 directory and reuses it on later loads', async () => {
    const dataDir = await tempDir();
    const first = await loadOrCreateRuntimeToken(dataDir);
    expect(first.length).toBeGreaterThanOrEqual(43);
    expect(first).toMatch(/^[A-Za-z0-9_-]+$/);

    const runtimeDir = join(dataDir, 'runtime');
    const tokenFile = join(runtimeDir, 'token');
    expect((await stat(runtimeDir)).mode & 0o777).toBe(0o700);
    expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);
    expect(await readFile(tokenFile, 'utf8')).toBe(first);

    const second = await loadOrCreateRuntimeToken(dataDir);
    expect(second).toBe(first);
  });

  test('rejects an insecure token file mode', async () => {
    const dataDir = await tempDir();
    const token = await loadOrCreateRuntimeToken(dataDir);
    await chmod(join(dataDir, 'runtime', 'token'), 0o644);
    await expect(loadOrCreateRuntimeToken(dataDir)).rejects.toMatchObject({
      name: RuntimeTokenError.name,
      code: 'insecure_token_file',
    });
    expect(token.length).toBeGreaterThan(0);
  });

  test('rejects an insecure runtime directory mode', async () => {
    const dataDir = await tempDir();
    await loadOrCreateRuntimeToken(dataDir);
    await chmod(join(dataDir, 'runtime'), 0o755);
    await expect(loadOrCreateRuntimeToken(dataDir)).rejects.toMatchObject({
      name: RuntimeTokenError.name,
      code: 'insecure_token_file',
    });
  });

  test('ignores synthesized POSIX mode bits on Windows platforms', async () => {
    const dataDir = await tempDir();
    const token = await loadOrCreateRuntimeToken(dataDir);
    await chmod(join(dataDir, 'runtime'), 0o755);
    await chmod(join(dataDir, 'runtime', 'token'), 0o644);
    await expect(loadOrCreateRuntimeToken(dataDir, { platform: 'win32' })).resolves.toBe(token);
    await expect(loadOrCreateRuntimeToken(dataDir, { platform: 'linux' })).rejects.toMatchObject({
      name: RuntimeTokenError.name,
      code: 'insecure_token_file',
    });
  });

  test('rejects a symlinked token file', async () => {
    const dataDir = await tempDir();
    const runtimeDir = join(dataDir, 'runtime');
    await mkdir(runtimeDir, { mode: 0o700 });
    await chmod(runtimeDir, 0o700);
    const target = join(dataDir, 'target-token');
    await writeFile(target, 'symlink-target-token', { mode: 0o600 });
    await symlink(target, join(runtimeDir, 'token'));
    await expect(loadOrCreateRuntimeToken(dataDir)).rejects.toMatchObject({
      name: RuntimeTokenError.name,
      code: 'invalid_token_file',
    });
  });

  test('rejects an empty token file', async () => {
    const dataDir = await tempDir();
    await loadOrCreateRuntimeToken(dataDir);
    await chmod(join(dataDir, 'runtime', 'token'), 0o600);
    await writeFile(join(dataDir, 'runtime', 'token'), '   \n', { mode: 0o600 });
    await expect(loadOrCreateRuntimeToken(dataDir)).rejects.toMatchObject({
      name: RuntimeTokenError.name,
      code: 'invalid_token_file',
    });
  });
});

describe('runtime token authenticator', () => {
  test('accepts only the exact token without exposing it', () => {
    const token = 'runtime-secret-token';
    const authenticator = createRuntimeTokenAuthenticator(token);
    expect(authenticator.verify(token)).toBe(true);
    expect(authenticator.verify(`${token}-other`)).toBe(false);
    expect(authenticator.verify('')).toBe(false);
    expect(authenticator.verify(undefined)).toBe(false);
    expect(authenticator.verify(42)).toBe(false);
    expect(authenticator.verify('x'.repeat(1024))).toBe(false);
    expect(Object.keys(authenticator)).not.toContain(token);
    expect(JSON.stringify(authenticator)).not.toContain(token);
  });

  test('rejects empty or oversized configured tokens', () => {
    expect(() => createRuntimeTokenAuthenticator('')).toThrow(RuntimeTokenError);
    expect(() => createRuntimeTokenAuthenticator('x'.repeat(513))).toThrow(RuntimeTokenError);
  });
});
