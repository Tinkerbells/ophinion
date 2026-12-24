import { hash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { PluginError } from '@ophinion/plugin-sdk';
import type { PluginServerModule } from '@ophinion/plugin-sdk/server';

export type PluginEntryLoader = (entryPath: string) => Promise<PluginServerModule>;

function isServerModule(value: unknown): value is PluginServerModule {
  if (typeof value !== 'object' || value === null) return false;
  const { activate } = value as { activate?: unknown };
  return typeof activate === 'function';
}

export const loadPluginEntry: PluginEntryLoader = async (entryPath) => {
  const url = pathToFileURL(entryPath);
  let loaded: unknown;
  try {
    // Node retains every ESM URL. Reuse unchanged entries across disable/enable cycles.
    url.searchParams.set('revision', hash('sha256', await readFile(entryPath)));
    // The local manifest selects the entry at runtime, so it cannot be a static import.
    loaded = await import(url.href);
  } catch (cause) {
    throw new PluginError('entry_load_failed', 'Plugin server entry could not be loaded', {
      cause,
    });
  }

  if (!isServerModule(loaded)) {
    throw new PluginError(
      'invalid_entry',
      'Plugin server entry does not export an activate function',
    );
  }
  return loaded;
};
