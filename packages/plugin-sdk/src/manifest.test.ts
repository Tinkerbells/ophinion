import { describe, expect, test } from 'vitest';
import {
  PLUGIN_DESCRIPTION_MAX_LENGTH,
  PLUGIN_NAME_MAX_LENGTH,
  PLUGIN_VERSION_MAX_LENGTH,
} from '@ophinion/protocol/plugin';
import {
  PLUGIN_ENTRY_PATH_MAX_LENGTH,
  PLUGIN_MANIFEST_FILENAME,
  PLUGIN_REQUIREMENT_RANGE_MAX_LENGTH,
  PluginEntryPathSchema,
  PluginManifestSchema,
  validateEntryPath,
} from './manifest.js';

const manifest = {
  id: 'notes-plugin',
  version: '1.2.3',
  name: 'Notes Plugin',
  description: 'Adds note-taking support.',
  requirements: { ophinion: '^1.0.0' },
  capabilities: ['llm.generate', 'materials.extract'],
  entries: { server: 'dist/server.mjs', client: 'dist/client.js' },
};

describe('plugin manifest schema', () => {
  test('exposes the fixed manifest filename and accepts a full manifest', () => {
    expect(PLUGIN_MANIFEST_FILENAME).toBe('ophinion-plugin.json');
    expect(PluginManifestSchema.parse(manifest)).toEqual(manifest);
  });

  test('accepts a minimal manifest with empty capabilities and no client entry', () => {
    const minimal = {
      id: 'minimal',
      version: '0.1.0',
      requirements: { ophinion: '>=0.1.0' },
      capabilities: [],
      entries: { server: 'server.js' },
    };
    expect(PluginManifestSchema.parse(minimal)).toEqual(minimal);
  });

  test('trims optional name and description and strips unknown keys at every level', () => {
    const parsed = PluginManifestSchema.parse({
      ...manifest,
      name: '  Notes Plugin  ',
      description: '  Adds note-taking support.  ',
      requirements: { ophinion: '^1.0.0', extra: 'ignored' },
      capabilities: ['llm.generate'],
      entries: { server: 'dist/server.mjs', extra: 'ignored' },
      icon: 'ignored',
    });
    expect(parsed).toEqual({
      ...manifest,
      name: 'Notes Plugin',
      description: 'Adds note-taking support.',
      capabilities: ['llm.generate'],
      entries: { server: 'dist/server.mjs' },
    });
  });

  test('rejects invalid identity, unknown capabilities and duplicate capabilities', () => {
    expect(PluginManifestSchema.safeParse({ ...manifest, id: 'Notes' }).success).toBe(false);
    expect(PluginManifestSchema.safeParse({ ...manifest, id: 7 }).success).toBe(false);
    expect(PluginManifestSchema.safeParse({ ...manifest, capabilities: ['network'] }).success).toBe(
      false,
    );
    expect(
      PluginManifestSchema.safeParse({
        ...manifest,
        capabilities: ['llm.generate', 'llm.generate'],
      }).success,
    ).toBe(false);
    expect(
      PluginManifestSchema.safeParse({ ...manifest, capabilities: 'llm.generate' }).success,
    ).toBe(false);
  });

  test('rejects malformed requirements and entries', () => {
    expect(PluginManifestSchema.safeParse({ ...manifest, requirements: undefined }).success).toBe(
      false,
    );
    expect(PluginManifestSchema.safeParse({ ...manifest, entries: undefined }).success).toBe(false);
    expect(
      PluginManifestSchema.safeParse({
        ...manifest,
        entries: { client: manifest.entries.client },
      }).success,
    ).toBe(false);
    expect(
      PluginManifestSchema.safeParse({ ...manifest, requirements: { ophinion: '' } }).success,
    ).toBe(false);
    expect(
      PluginManifestSchema.safeParse({ ...manifest, requirements: { ophinion: 1 } }).success,
    ).toBe(false);
    expect(PluginManifestSchema.safeParse({ ...manifest, entries: { server: 1 } }).success).toBe(
      false,
    );
    expect(
      PluginManifestSchema.safeParse({
        ...manifest,
        entries: { server: 's.js', client: '../c.js' },
      }).success,
    ).toBe(false);
  });

  test('rejects blank optional text and overlong fields', () => {
    expect(PluginManifestSchema.safeParse({ ...manifest, name: '   ' }).success).toBe(false);
    expect(PluginManifestSchema.safeParse({ ...manifest, description: '   ' }).success).toBe(false);
    expect(
      PluginManifestSchema.safeParse({
        ...manifest,
        name: 'n'.repeat(PLUGIN_NAME_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(
      PluginManifestSchema.safeParse({
        ...manifest,
        description: 'd'.repeat(PLUGIN_DESCRIPTION_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(PluginManifestSchema.safeParse({ ...manifest, version: '' }).success).toBe(false);
    expect(
      PluginManifestSchema.safeParse({
        ...manifest,
        version: 'v'.repeat(PLUGIN_VERSION_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(
      PluginManifestSchema.safeParse({
        ...manifest,
        requirements: { ophinion: 'r'.repeat(PLUGIN_REQUIREMENT_RANGE_MAX_LENGTH + 1) },
      }).success,
    ).toBe(false);
  });
});

describe('plugin entry path safety', () => {
  test('accepts safe relative paths inside the plugin directory', () => {
    for (const path of ['server.js', 'dist/server.mjs', 'a/b/c.js', 'nested/path']) {
      expect(validateEntryPath(path), path).toBe(true);
      expect(PluginEntryPathSchema.safeParse(path).success, path).toBe(true);
    }
  });

  test('rejects absolute, traversing, trailing-slash and special-character paths', () => {
    const invalidPaths = [
      '',
      '/server.js',
      '.',
      './server.mjs',
      'dist/.',
      '../server.js',
      'dist/../server.js',
      'dist/server.js/',
      'dist//server.js',
      'dist\\server.js',
      'C:/server.js',
      'C:server.js',
      'server.js?x=1',
      'server.js#fragment',
      'server.js\u0000',
      'server\n.js',
      'server\u007f.js',
      'x'.repeat(PLUGIN_ENTRY_PATH_MAX_LENGTH + 1),
    ];
    for (const path of invalidPaths) {
      expect(validateEntryPath(path), JSON.stringify(path)).toBe(false);
      expect(PluginEntryPathSchema.safeParse(path).success, JSON.stringify(path)).toBe(false);
    }
  });

  test('allows dots inside file names while rejecting parent segments', () => {
    expect(validateEntryPath('server..js')).toBe(true);
    expect(validateEntryPath('..server.js')).toBe(true);
    expect(validateEntryPath('a/..b/c.js')).toBe(true);
    expect(validateEntryPath('a/../c.js')).toBe(false);
  });
});
