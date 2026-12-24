import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  createNodeFileSystem,
  mcpSecretKey,
  providerSecretKey,
  REDACTED_SECRET,
  SecretStore,
  SecretStoreError,
  WEB_SEARCH_SECRET_KEY,
  type ErrorReporter,
  type FileSystemPort,
} from './secrets.js';

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'ophinion-secrets-'));
  dirs.push(directory);
  return directory;
}

function collectReporter(): {
  errors: { error: unknown; context: string }[];
  reporter: ErrorReporter;
} {
  const errors: { error: unknown; context: string }[] = [];
  return {
    errors,
    reporter: (error, context) => {
      errors.push({ error, context });
    },
  };
}

afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('SecretStore', () => {
  test('persists secrets atomically with 0600 permissions and reloads them', async () => {
    const dataDir = await tempDir();
    const store = new SecretStore({ dataDir });
    await store.reload();
    expect(store.isLoaded).toBe(true);
    expect(store.isDisabled).toBe(false);

    const providerKey = providerSecretKey('cfg-1', 'apiKey');
    const mcpKey = mcpSecretKey('server-1', 'TOKEN');
    expect(await store.get(providerKey)).toBeNull();
    await store.set(providerKey, 'sk-provider-secret');
    await store.set(mcpKey, 'mcp-token');
    await store.set(WEB_SEARCH_SECRET_KEY, 'search-secret');

    const metadata = await stat(store.path);
    expect(metadata.mode & 0o777).toBe(0o600);
    expect(store.getSync(providerKey)).toBe('sk-provider-secret');
    expect(store.hasSync('missing')).toBe(false);
    expect(store.presenceAll()).toEqual({
      [mcpKey]: true,
      [providerKey]: true,
      [WEB_SEARCH_SECRET_KEY]: true,
    });
    expect(await store.presence([providerKey, 'missing'])).toEqual({
      [providerKey]: true,
      missing: false,
    });

    const reloaded = new SecretStore({ dataDir });
    expect(await reloaded.get(providerKey)).toBe('sk-provider-secret');
    expect(await reloaded.get(mcpKey)).toBe('mcp-token');

    await reloaded.clear(providerKey);
    expect(await reloaded.get(providerKey)).toBeNull();
    expect(await reloaded.get(mcpKey)).toBe('mcp-token');
    const afterClear = new SecretStore({ dataDir });
    expect(await afterClear.get(providerKey)).toBeNull();
  });

  test('rejects invalid keys, oversized values and stores beyond the entry cap', async () => {
    const dataDir = await tempDir();
    const store = new SecretStore({ dataDir, maxEntries: 2 });
    await store.reload();
    await expect(store.set('', 'value')).rejects.toMatchObject({ code: 'invalid_key' });
    await expect(store.set('key', 'x'.repeat(8193))).rejects.toMatchObject({
      code: 'invalid_value',
    });
    await store.set('one', '1');
    await store.set('two', '2');
    await expect(store.set('three', '3')).rejects.toMatchObject({ code: 'too_large' });
    await expect(store.get('k'.repeat(257))).rejects.toMatchObject({ code: 'invalid_key' });
    expect(store.size).toBe(2);
  });

  test('disables the store when the file is group or world readable and re-enables on reload', async () => {
    const dataDir = await tempDir();
    const writer = new SecretStore({ dataDir });
    await writer.reload();
    await writer.set('token', 'hidden-value');
    await chmod(writer.path, 0o644);

    const { errors, reporter } = collectReporter();
    const store = new SecretStore({ dataDir, errorReporter: reporter });
    await store.reload();
    expect(store.isDisabled).toBe(true);
    expect(store.disableReason).toContain('non-owner');
    expect(errors[0]?.context).toBe('secrets:permissions');
    expect(await store.get('token')).toBeNull();
    expect(store.presenceAll()).toEqual({});
    expect(() => store.getSync('token')).not.toThrow();
    expect(store.getSync('token')).toBeNull();
    await expect(store.set('token', 'other')).rejects.toMatchObject({ code: 'disabled' });
    await expect(store.clear('token')).rejects.toMatchObject({ code: 'disabled' });

    await chmod(writer.path, 0o600);
    await store.reload();
    expect(store.isDisabled).toBe(false);
    expect(await store.get('token')).toBe('hidden-value');
  });

  test('reports malformed files and refuses to serve or overwrite them', async () => {
    const dataDir = await tempDir();
    const first = new SecretStore({ dataDir });
    await first.reload();
    await first.set('token', 'initial');
    await writeFile(first.path, '{not-json', { mode: 0o600 });

    const { errors, reporter } = collectReporter();
    const store = new SecretStore({ dataDir, errorReporter: reporter });
    await expect(store.reload()).rejects.toMatchObject({ code: 'invalid_file' });
    expect(store.isDisabled).toBe(true);
    expect(errors[0]?.context).toBe('secrets:parse');
    expect(await store.get('token')).toBeNull();
    await expect(store.set('token', 'x')).rejects.toBeInstanceOf(SecretStoreError);

    await writeFile(store.path, `${JSON.stringify({ version: 2, secrets: { token: 'x' } })}\n`, {
      mode: 0o600,
    });
    await expect(store.reload()).rejects.toMatchObject({ code: 'invalid_file' });
  });

  test('atomic write failure preserves memory and disk state and cleans the temp file', async () => {
    const dataDir = await tempDir();
    const base = createNodeFileSystem();
    let failRename = false;
    const fs: FileSystemPort = {
      ...base,
      rename: async (oldPath, newPath) => {
        if (failRename) {
          const error = new Error('simulated disk failure');
          Object.assign(error, { code: 'EIO' });
          throw error;
        }
        await base.rename(oldPath, newPath);
      },
    };
    const { errors, reporter } = collectReporter();
    const store = new SecretStore({ dataDir, fs, errorReporter: reporter });
    await store.reload();
    await store.set('token', 'previous');
    failRename = true;
    await expect(store.set('token', 'next')).rejects.toMatchObject({ code: 'write_failed' });
    expect(store.getSync('token')).toBe('previous');
    expect(errors.some((entry) => entry.context === 'secrets:write')).toBe(true);
    const files = await readdir(join(dataDir, 'llm'));
    expect(files.some((name) => name.endsWith('.tmp'))).toBe(false);
    const persisted = JSON.parse(await readFile(store.path, 'utf8')) as {
      secrets: Record<string, string>;
    };
    expect(persisted.secrets.token).toBe('previous');

    failRename = false;
    await store.set('token', 'next');
    expect(store.getSync('token')).toBe('next');
  });

  test('serializes concurrent mutations without losing entries', async () => {
    const dataDir = await tempDir();
    const store = new SecretStore({ dataDir });
    await store.reload();
    await Promise.all(
      Array.from({ length: 12 }, (_, index) => store.set(`key-${index}`, `value-${index}`)),
    );
    expect(store.size).toBe(12);
    const reloaded = new SecretStore({ dataDir });
    await reloaded.reload();
    expect(reloaded.size).toBe(12);
    for (let index = 0; index < 12; index += 1) {
      expect(await reloaded.get(`key-${index}`)).toBe(`value-${index}`);
    }
  });

  test('redacts all configured secret values, longest first', async () => {
    const dataDir = await tempDir();
    const store = new SecretStore({ dataDir });
    await store.reload();
    await store.set('short', 'abc');
    await store.set('long', 'abcdef');
    await store.set('authorization', 'Bearer top-secret-token');
    const redacted = store.redact(
      'failed abcdef with abc and Authorization: Bearer top-secret-token',
    );
    expect(redacted).toBe(
      `failed ${REDACTED_SECRET} with ${REDACTED_SECRET} and Authorization: ${REDACTED_SECRET}`,
    );
    expect(redacted).not.toContain('abcdef');
    expect(store.redact('nothing here')).toBe('nothing here');
  });

  test('throws for synchronous reads before load', async () => {
    const dataDir = await tempDir();
    const store = new SecretStore({ dataDir });
    expect(() => store.getSync('key')).toThrowError(SecretStoreError);
    expect(() => store.presenceSync(['key'])).toThrowError(SecretStoreError);
  });
});
