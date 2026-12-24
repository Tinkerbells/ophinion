import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { PLUGIN_MANIFEST_FILENAME, PluginError, type PluginErrorCode } from '@ophinion/plugin-sdk';
import { loadPluginEntry } from './entry-loader.js';
import { readPluginDirectory } from './manifest-loader.js';

const HOST_VERSION = '0.1.0';
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-plugin-host-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'sample-plugin',
    version: '1.0.0',
    requirements: { ophinion: '^0.1.0' },
    capabilities: ['llm.generate'],
    entries: { server: 'server.mjs' },
    ...overrides,
  };
}

async function writePlugin(
  manifestValue: unknown,
  files: Record<string, string> = { 'server.mjs': 'export function activate() {}\n' },
): Promise<string> {
  const dir = await makeTempDir();
  const content = typeof manifestValue === 'string' ? manifestValue : JSON.stringify(manifestValue);
  await writeFile(join(dir, PLUGIN_MANIFEST_FILENAME), content);
  for (const [relativePath, fileContent] of Object.entries(files)) {
    const target = join(dir, relativePath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, fileContent);
  }
  return dir;
}

async function failWithCode(
  promise: Promise<unknown>,
  code: PluginErrorCode,
  secretPath: string,
): Promise<PluginError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PluginError);
  const pluginError = caught as PluginError;
  expect(pluginError.code).toBe(code);
  expect(pluginError.message).not.toContain(secretPath);
  return pluginError;
}

describe('readPluginDirectory', () => {
  test('returns the validated manifest and canonical entry path', async () => {
    const entries = { server: 'dist/server.mjs', client: 'dist/client.mjs' };
    const dir = await writePlugin(manifest({ entries }), {
      'dist/server.mjs': 'export function activate() {}\n',
    });

    const result = await readPluginDirectory(dir, HOST_VERSION);

    expect(result.manifest).toEqual({
      id: 'sample-plugin',
      version: '1.0.0',
      requirements: { ophinion: '^0.1.0' },
      capabilities: ['llm.generate'],
      entries,
    });
    expect(result.entryPath).toBe(await realpath(join(dir, 'dist/server.mjs')));
  });

  test('accepts a prebuilt .js entry and rejects other extensions', async () => {
    const jsDir = await writePlugin(manifest({ entries: { server: 'server.js' } }), {
      'server.js': 'export function activate() {}\n',
    });
    await expect(readPluginDirectory(jsDir, HOST_VERSION)).resolves.toMatchObject({
      entryPath: await realpath(join(jsDir, 'server.js')),
    });

    for (const entry of ['server.ts', 'server.cjs']) {
      const dir = await writePlugin(manifest({ entries: { server: entry } }), { [entry]: '' });
      await failWithCode(readPluginDirectory(dir, HOST_VERSION), 'invalid_entry', dir);
    }
  });

  test('rejects missing and non-file server entries', async () => {
    const missingDir = await writePlugin(manifest(), {});
    await failWithCode(readPluginDirectory(missingDir, HOST_VERSION), 'entry_missing', missingDir);

    const dirAsEntry = await makeTempDir();
    await mkdir(join(dirAsEntry, 'server.mjs'));
    await writeFile(join(dirAsEntry, PLUGIN_MANIFEST_FILENAME), JSON.stringify(manifest()));
    await failWithCode(readPluginDirectory(dirAsEntry, HOST_VERSION), 'invalid_entry', dirAsEntry);
  });

  test('uses realpath containment for manifest and server symlinks', async () => {
    const root = await makeTempDir();
    const outside = join(root, 'outside.mjs');
    await writeFile(outside, 'export function activate() {}\n');
    const pluginDir = join(root, 'plugin');
    await mkdir(pluginDir);
    await writeFile(join(pluginDir, PLUGIN_MANIFEST_FILENAME), JSON.stringify(manifest()));
    await writeFile(join(pluginDir, 'real.mjs'), 'export function activate() {}\n');

    const containedLink = join(pluginDir, 'server.mjs');
    await symlink('real.mjs', containedLink);
    await expect(readPluginDirectory(pluginDir, HOST_VERSION)).resolves.toMatchObject({
      entryPath: await realpath(containedLink),
    });

    await rm(containedLink);
    await symlink(outside, containedLink);
    await failWithCode(readPluginDirectory(pluginDir, HOST_VERSION), 'invalid_path', pluginDir);

    const escapingManifestDir = join(root, 'escaping-manifest');
    await mkdir(escapingManifestDir);
    await writeFile(join(root, 'outside.json'), JSON.stringify(manifest()));
    await symlink(join(root, 'outside.json'), join(escapingManifestDir, PLUGIN_MANIFEST_FILENAME));
    await failWithCode(
      readPluginDirectory(escapingManifestDir, HOST_VERSION),
      'invalid_path',
      escapingManifestDir,
    );
  });

  test('rejects missing and malformed manifests without leaking paths', async () => {
    const emptyDir = await makeTempDir();
    await failWithCode(readPluginDirectory(emptyDir, HOST_VERSION), 'invalid_manifest', emptyDir);

    const malformedDir = await writePlugin('{');
    await failWithCode(
      readPluginDirectory(malformedDir, HOST_VERSION),
      'invalid_manifest',
      malformedDir,
    );

    const invalidDir = await writePlugin(manifest({ id: 'Bad Id' }));
    await failWithCode(
      readPluginDirectory(invalidDir, HOST_VERSION),
      'invalid_manifest',
      invalidDir,
    );

    const unsafePathDir = await writePlugin(manifest({ entries: { server: '../server.mjs' } }));
    await failWithCode(
      readPluginDirectory(unsafePathDir, HOST_VERSION),
      'invalid_manifest',
      unsafePathDir,
    );

    const missingDir = join(await makeTempDir(), 'does-not-exist');
    await failWithCode(readPluginDirectory(missingDir, HOST_VERSION), 'invalid_path', missingDir);
  });

  test('classifies unknown and duplicate capabilities', async () => {
    const unknownDir = await writePlugin(manifest({ capabilities: ['fs.read'] }));
    await failWithCode(
      readPluginDirectory(unknownDir, HOST_VERSION),
      'unsupported_capability',
      unknownDir,
    );

    const duplicateDir = await writePlugin(
      manifest({ capabilities: ['llm.generate', 'llm.generate'] }),
    );
    await failWithCode(
      readPluginDirectory(duplicateDir, HOST_VERSION),
      'duplicate_capability',
      duplicateDir,
    );
  });

  test('rejects invalid ranges, invalid versions, and incompatible hosts', async () => {
    const cases: Array<{
      manifestOverrides: Record<string, unknown>;
      hostVersion?: string;
      code: PluginErrorCode;
    }> = [
      { manifestOverrides: { requirements: { ophinion: '   ' } }, code: 'invalid_manifest' },
      {
        manifestOverrides: { requirements: { ophinion: 'not-a-range' } },
        code: 'invalid_manifest',
      },
      { manifestOverrides: { version: '1.0' }, code: 'invalid_manifest' },
      { manifestOverrides: {}, hostVersion: 'not-a-version', code: 'incompatible_version' },
      { manifestOverrides: {}, hostVersion: '1.0.0', code: 'incompatible_version' },
    ];

    for (const { manifestOverrides, hostVersion = HOST_VERSION, code } of cases) {
      const dir = await writePlugin(manifest(manifestOverrides));
      await failWithCode(readPluginDirectory(dir, hostVersion), code, dir);
    }
  });
});

describe('loadPluginEntry', () => {
  test('reuses unchanged modules but reloads same-size edits at the same path', async () => {
    const dir = await makeTempDir();
    const entryPath = join(dir, 'server.mjs');
    await writeFile(entryPath, 'export function activate() { throw new Error("v1"); }');
    const first = await loadPluginEntry(entryPath);
    expect(await loadPluginEntry(entryPath)).toBe(first);
    await writeFile(entryPath, 'export function activate() { throw new Error("v2"); }');
    const second = await loadPluginEntry(entryPath);
    expect(second.activate).not.toBe(first.activate);
  });

  test('rejects entries without a callable activate export', async () => {
    const dir = await makeTempDir();
    const entryPath = join(dir, 'server.mjs');
    await writeFile(entryPath, 'export const activate = 42;\nexport default function () {}\n');

    await failWithCode(loadPluginEntry(entryPath), 'invalid_entry', dir);
  });

  test('wraps import failures with entry_load_failed and a cause', async () => {
    const dir = await makeTempDir();
    const brokenPath = join(dir, 'broken.mjs');
    await writeFile(brokenPath, 'export const = ;\n');

    const brokenError = await failWithCode(loadPluginEntry(brokenPath), 'entry_load_failed', dir);
    expect(brokenError.cause).toBeDefined();

    const missingPath = join(dir, 'missing.mjs');
    const missingError = await failWithCode(loadPluginEntry(missingPath), 'entry_load_failed', dir);
    expect(missingError.cause).toBeDefined();
  });
});
