import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { defineExtensionPoint, PLUGIN_MANIFEST_FILENAME } from '@ophinion/plugin-sdk';
import type { PluginCleanup, PluginServerContext } from '@ophinion/plugin-sdk/server';
import { PluginHostSnapshotSchema, type PluginCapability } from '@ophinion/protocol/plugin';
import { PluginHost } from './index.js';

const point = defineExtensionPoint<string>('lesson.sections');
const generate = 'llm.generate';
const extract = 'materials.extract';
const id = 'lesson';
let root: string;
let dataRoot: string;
let host: PluginHost;
const report = vi.fn();
const options = () => ({ hostVersion: '1.0.0', dataRoot, onError: report });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ophinion-host-'));
  dataRoot = join(root, 'data');
  report.mockClear();
  host = new PluginHost(options());
});

afterEach(async () => {
  await host.close();
  await rm(root, { recursive: true, force: true });
});

async function writePluginSource(
  pluginId: string,
  serverSource: string,
  capabilities: PluginCapability[] = [],
  version = '1.0.0',
) {
  const path = join(root, pluginId);
  await mkdir(path, { recursive: true });
  await writeFile(
    join(path, PLUGIN_MANIFEST_FILENAME),
    JSON.stringify({
      id: pluginId,
      version,
      capabilities,
      requirements: { ophinion: '^1' },
      entries: { server: 'server.mjs', client: 'client.mjs' },
    }),
  );
  await writeFile(join(path, 'client.mjs'), `throw new Error('client entry must never run');`);
  await writeFile(join(path, 'server.mjs'), serverSource);
  return path;
}

async function source(capabilities: PluginCapability[] = [], version = '1.0.0', pluginId = id) {
  return writePluginSource(
    pluginId,
    `
    import {appendFileSync} from 'node:fs';
    import {appendFile} from 'node:fs/promises';
    import {join} from 'node:path';
    export async function activate(context) {
      const log = (line) => appendFile(join(context.dataDir, 'events'), line + '\\n');
      const logSync = (line) => appendFileSync(join(context.dataDir, 'events'), line + '\\n');
      await log('start ${version}');
      context.signal.addEventListener('abort', () => logSync('abort ${version}'), { once: true });
      context.contribute({name:'lesson.sections'}, 'summary', '${version}');
      return () => log('stop ${version}');
    }
  `,
    capabilities,
    version,
  );
}

const events = (pluginId = id) => readFile(join(dataRoot, pluginId, 'events'), 'utf8');
const state = () => host.getSnapshot().plugins[0]!;

describe('trusted directory lifecycle', () => {
  test('empty host closes without creating data or notifying observers', async () => {
    const listener = vi.fn();
    host.subscribe(listener);
    expect(host.getSnapshot()).toEqual({ plugins: [] });
    await host.close();
    expect(listener).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual([]);
  });

  test('a directory cannot replace a bundled contribution or inherit its grants', async () => {
    await host.installBuiltin(
      {
        id,
        version: '1.0.0',
        requirements: { ophinion: '*' },
        capabilities: [generate],
        entries: { server: 'lesson.js' },
      },
      { activate: (context) => context.contribute(point, 'summary', 'bundled') },
    );
    expect((await host.enable(id)).status).toBe('needs_consent');
    expect(host.getContributions(point)).toEqual([]);
    await host.grantCapabilities(id, [generate]);
    await expect(host.installDirectory(await source())).rejects.toMatchObject({
      code: 'duplicate_contribution',
    });
    expect(host.getContributions(point)).toEqual([
      { pluginId: id, id: 'summary', value: 'bundled' },
    ]);
    await host.disable(id);
    expect(host.getContributions(point)).toEqual([]);
  });

  test('installation is inert, reload preserves data, removal preserves source', async () => {
    const path = await source();
    const listing = await readdir(path);
    const script = await readFile(join(path, 'server.mjs'), 'utf8');
    expect(await host.installDirectory(path)).toMatchObject({
      status: 'disabled',
      grantedCapabilities: [],
    });
    expect(await readdir(root)).toEqual([id]);
    await host.enable(id);
    await host.enable(id);
    expect(host.getContributions(point)).toEqual([{ pluginId: id, id: 'summary', value: '1.0.0' }]);
    await host.reload(id);
    await host.disable(id);
    expect(host.getContributions(point)).toEqual([]);
    await host.enable(id);
    await host.remove(id);
    expect(host.getSnapshot().plugins).toEqual([]);
    expect(await events()).toBe('start 1.0.0\nabort 1.0.0\nstop 1.0.0\n'.repeat(3));
    expect(await readdir(path)).toEqual(listing);
    expect(await readFile(join(path, 'server.mjs'), 'utf8')).toBe(script);
    await expect(host.enable(id)).rejects.toMatchObject({ code: 'plugin_not_found' });
  });

  test('consent gates module loading, validates batches atomically and stops on revocation', async () => {
    const loadEntry = vi.fn(async () => ({ activate: vi.fn() }));
    host = new PluginHost({ ...options(), loadEntry });
    await host.installDirectory(await source([generate, extract]));
    expect((await host.enable(id)).status).toBe('needs_consent');
    await expect(
      host.grantCapabilities(id, [generate, 'unknown' as PluginCapability]),
    ).rejects.toMatchObject({ code: 'unsupported_capability' });
    expect(state().grantedCapabilities).toEqual([]);
    expect((await host.grantCapabilities(id, [extract])).status).toBe('needs_consent');
    expect(loadEntry).not.toHaveBeenCalled();
    expect((await host.grantCapabilities(id, [generate])).status).toBe('ready');
    expect((await host.revokeCapability(id, generate)).status).toBe('needs_consent');
    await host.disable(id);
    expect((await host.grantCapabilities(id, [generate])).status).toBe('disabled');
    expect(loadEntry).toHaveBeenCalledOnce();
  });

  test('updates keep only continuous grants and reload reads consent changes from disk', async () => {
    await host.installDirectory(await source([generate]));
    await expect(host.grantCapabilities(id, [generate, extract])).rejects.toMatchObject({
      code: 'capability_not_requested',
    });
    await host.grantCapabilities(id, [generate]);
    await host.enable(id);
    await host.installDirectory(await source([generate], '1.1.0'));
    expect(host.getContributions(point)[0]?.value).toBe('1.1.0');
    const expanded = await host.installDirectory(await source([generate, extract], '1.2.0'));
    expect(expanded).toMatchObject({
      version: '1.2.0',
      status: 'needs_consent',
      grantedCapabilities: [generate],
    });
    expect(host.getContributions(point)).toEqual([]);
    expect(await events()).toBe(
      'start 1.0.0\nabort 1.0.0\nstop 1.0.0\nstart 1.1.0\nabort 1.1.0\nstop 1.1.0\n',
    );
    await host.grantCapabilities(id, [extract]);
    expect(host.getContributions(point)[0]?.value).toBe('1.2.0');
    await host.revokeCapability(id, extract);
    expect(host.getContributions(point)).toEqual([]);
    await host.disable(id);
    const disabled = await host.installDirectory(await source([], '1.3.0'));
    expect(disabled).toMatchObject({ status: 'disabled', grantedCapabilities: [] });
    await host.enable(id);
    await source([generate], '1.4.0');
    expect((await host.reload(id)).status).toBe('needs_consent');
    expect(host.getContributions(point)).toEqual([]);
  });

  test('applies the validated update even if old cleanup changes the manifest on disk', async () => {
    const path = await source();
    const manifestPath = join(path, PLUGIN_MANIFEST_FILENAME);
    host = new PluginHost({
      ...options(),
      loadEntry: async () => ({ activate: () => () => writeFile(manifestPath, '{') }),
    });
    await host.installDirectory(path);
    await host.enable(id);
    await source([extract], '2.0.0');
    expect(await host.installDirectory(path)).toMatchObject({
      status: 'needs_consent',
      version: '2.0.0',
      requestedCapabilities: [extract],
    });
    expect((await host.grantCapabilities(id, [extract])).status).toBe('failed');
    expect(state().error?.code).toBe('invalid_manifest');
  });

  test('rejected update leaves the running version intact', async () => {
    const path = await source();
    await host.installDirectory(path);
    await host.enable(id);
    await writeFile(join(path, PLUGIN_MANIFEST_FILENAME), '{');
    await expect(host.installDirectory(path)).rejects.toMatchObject({ code: 'invalid_manifest' });
    expect(state().status).toBe('ready');
    expect(host.getContributions(point)[0]?.value).toBe('1.0.0');
  });
});

describe('host isolation and ordering', () => {
  test('failed activation is private, notifies observers and can retry independently', async () => {
    const seen: string[] = [];
    const unsubscribe = host.subscribe(() => {
      throw new Error('listener failure');
    });
    host.subscribe(() => seen.push(state()?.status ?? 'absent'));
    await host.installDirectory(await source());
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ code: 'listener_failed' }), id);
    unsubscribe();
    await host.enable(id);
    const path = await source([], '1.0.0', 'other');
    await writeFile(
      join(path, 'server.mjs'),
      `export function activate(ctx) {
      ctx.contribute({name:'lesson.sections'}, 'summary', 'partial');
      throw new Error('/private/path');
    }`,
    );
    await host.installDirectory(path);
    const failed = await host.enable('other');
    expect(failed).toMatchObject({ status: 'failed', error: { code: 'activation_failed' } });
    expect(report).toHaveBeenCalledWith(expect.any(Error), 'other');
    const snapshot = PluginHostSnapshotSchema.parse(host.getSnapshot());
    expect(JSON.stringify(snapshot)).not.toContain('/private/path');
    const copy = host.getSnapshot();
    copy.plugins[1]!.error!.message = 'tampered';
    copy.plugins[0]!.requestedCapabilities.push(generate);
    copy.plugins.pop();
    expect(host.getSnapshot()).toEqual(snapshot);
    expect(host.getContributions(point).map((item) => item.pluginId)).toEqual([id]);
    await source([], '1.0.1', 'other');
    expect((await host.reload('other')).status).toBe('ready');
    await host.disable(id);
    await host.remove(id);
    expect(seen.slice(0, 3)).toEqual(['disabled', 'starting', 'ready']);
    expect(host.getContributions(point).map((item) => item.pluginId)).toEqual(['other']);
  });

  test('a pending activation does not block other plugins; close drains each queue once', async () => {
    const { promise: wait, resolve: release } = Promise.withResolvers<void>();
    const { promise: start, resolve: started } = Promise.withResolvers<void>();
    const log: string[] = [];
    host = new PluginHost({
      ...options(),
      loadEntry: async () => ({
        activate: async (ctx) => {
          log.push(`start ${ctx.pluginId}`);
          if (ctx.pluginId === id) {
            started();
            await wait;
          }
          return () => {
            log.push(`stop ${ctx.pluginId}`);
          };
        },
      }),
    });
    const path = await source();
    await host.installDirectory(path);
    await host.installDirectory(await source([], '1.0.0', 'other'));
    const enabling = host.enable(id);
    await start;
    const disabling = host.disable(id);
    await host.enable('other');
    expect(state().status).toBe('starting');
    const closing = host.close();
    await expect(host.enable(id)).rejects.toMatchObject({ code: 'host_closed' });
    release();
    await Promise.all([enabling, disabling, closing, host.close()]);
    expect(log).toEqual(['start lesson', 'start other', 'stop lesson', 'stop other']);
    for (const operation of [
      host.installDirectory(path),
      host.disable(id),
      host.remove(id),
      host.reload(id),
      host.grantCapabilities(id, []),
      host.revokeCapability(id, generate),
    ]) {
      await expect(operation).rejects.toMatchObject({ code: 'host_closed' });
    }
  });

  test('close retires every activation before cleanup despite unrelated cleanup failures', async () => {
    const failing = await writePluginSource(
      'failing',
      `
      import {appendFileSync} from 'node:fs';
      import {join} from 'node:path';
      export function activate(context) {
        const log = (line) => appendFileSync(join(context.dataDir, 'events'), line + '\\n');
        log('start');
        context.signal.addEventListener('abort', () => log('abort'), { once: true });
        return () => {
          log('cleanup');
          throw new Error('cleanup failed');
        };
      }
    `,
    );
    const healthy = await writePluginSource(
      'healthy',
      `
      import {appendFileSync} from 'node:fs';
      import {join} from 'node:path';
      export function activate(context) {
        const log = (line) => appendFileSync(join(context.dataDir, 'events'), line + '\\n');
        log('start');
        context.signal.addEventListener('abort', () => log('abort'), { once: true });
        return () => log('cleanup');
      }
    `,
    );
    await host.installDirectory(failing);
    await host.installDirectory(healthy);
    await host.enable('failing');
    await host.enable('healthy');

    await expect(host.close()).resolves.toBeUndefined();

    expect(await events('failing')).toBe('start\nabort\ncleanup\n');
    expect(await events('healthy')).toBe('start\nabort\ncleanup\n');
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'cleanup_failed' }),
      'failing',
    );
    expect(host.getSnapshot().plugins.map((plugin) => [plugin.id, plugin.status])).toEqual([
      ['failing', 'disabled'],
      ['healthy', 'disabled'],
    ]);
    expect(host.getContributions(point)).toEqual([]);
  });

  test('activation failure aborts before cleanup and preserves unrelated plugins', async () => {
    const broken = await writePluginSource(
      'broken',
      `
      import {appendFileSync} from 'node:fs';
      import {join} from 'node:path';
      export function activate(context) {
        const log = (line) => appendFileSync(join(context.dataDir, 'events'), line + '\\n');
        log('start');
        context.contribute({name:'lesson.sections'}, 'summary', 'partial');
        context.signal.addEventListener('abort', () => {
          log('abort');
          try {
            context.contribute({name:'lesson.sections'}, 'late', 'late');
          } catch (error) {
            log('late:' + error.code);
          }
        }, { once: true });
        throw new Error('boom');
      }
    `,
    );
    await host.installDirectory(await source([], '1.0.0', 'healthy'));
    await host.enable('healthy');
    await host.installDirectory(broken);
    const failed = await host.enable('broken');

    expect(failed).toMatchObject({ status: 'failed', error: { code: 'activation_failed' } });
    expect(await events('broken')).toBe('start\nabort\nlate:inactive_context\n');
    expect(host.getSnapshot().plugins).toMatchObject([
      { id: 'healthy', status: 'ready' },
      { id: 'broken', status: 'failed' },
    ]);
    expect(host.getContributions(point)).toEqual([
      { pluginId: 'healthy', id: 'summary', value: '1.0.0' },
    ]);
  });

  test('late cleanup from a timed-out activation cannot cancel its replacement', async () => {
    const late = Promise.withResolvers<PluginCleanup>();
    const cleanup = vi.fn();
    let attempts = 0;
    const signals: AbortSignal[] = [];
    const contexts: PluginServerContext[] = [];
    host = new PluginHost({
      ...options(),
      activationTimeoutMs: 25,
      loadEntry: async () => ({
        activate: (context) => {
          attempts += 1;
          signals.push(context.signal);
          contexts.push(context);
          if (attempts === 1) {
            context.contribute(point, 'old', 'old');
            return late.promise;
          }
          context.contribute(point, 'summary', 'replacement');
        },
      }),
    });
    await host.installDirectory(await source([], '1.0.0', 'late-resolution'));
    const failed = await host.enable('late-resolution');
    expect(failed).toMatchObject({ status: 'failed', error: { code: 'activation_timeout' } });
    expect(signals[0]?.aborted).toBe(true);
    expect(host.getContributions(point)).toEqual([]);

    expect((await host.enable('late-resolution')).status).toBe('ready');
    expect(signals[1]).toBeDefined();
    expect(signals[1]).not.toBe(signals[0]);
    expect(signals[1]?.aborted).toBe(false);
    expect(host.getContributions(point)).toEqual([
      { pluginId: 'late-resolution', id: 'summary', value: 'replacement' },
    ]);

    late.resolve(() => cleanup());
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(1));
    expect(signals[1]?.aborted).toBe(false);
    expect(host.getContributions(point)).toEqual([
      { pluginId: 'late-resolution', id: 'summary', value: 'replacement' },
    ]);
    const staleContext = contexts[0];
    if (staleContext !== undefined) {
      expect(() => staleContext.contribute(point, 'late', 'late')).toThrowError(
        expect.objectContaining({ code: 'inactive_context' }),
      );
    }

    await host.disable('late-resolution');
    expect(signals[1]?.aborted).toBe(true);
  });

  test('late rejection from a timed-out activation is reported without affecting its replacement', async () => {
    const late = Promise.withResolvers<PluginCleanup>();
    let attempts = 0;
    let replacementSignal: AbortSignal | undefined;
    host = new PluginHost({
      ...options(),
      activationTimeoutMs: 25,
      loadEntry: async () => ({
        activate: (context) => {
          attempts += 1;
          if (attempts === 1) return late.promise;
          replacementSignal = context.signal;
          context.contribute(point, 'summary', 'replacement');
        },
      }),
    });
    await host.installDirectory(await source([], '1.0.0', 'late-rejection'));
    const failed = await host.enable('late-rejection');
    expect(failed).toMatchObject({ status: 'failed', error: { code: 'activation_timeout' } });
    expect((await host.enable('late-rejection')).status).toBe('ready');

    late.reject(new Error('late activation failure'));
    await vi.waitFor(() =>
      expect(report).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'activation_failed' }),
        'late-rejection',
      ),
    );
    expect(replacementSignal?.aborted).toBe(false);
    expect(host.getContributions(point)).toEqual([
      { pluginId: 'late-rejection', id: 'summary', value: 'replacement' },
    ]);
    await host.disable('late-rejection');
    expect(replacementSignal?.aborted).toBe(true);
  });

  test('legacy plugins ignoring cancellation retain bounded cleanup and isolation', async () => {
    const legacy = await writePluginSource(
      'legacy',
      `
      export function activate(context) {
        context.contribute({name:'lesson.sections'}, 'summary', 'legacy');
        return () => new Promise(() => {});
      }
    `,
    );
    host = new PluginHost({ ...options(), cleanupTimeoutMs: 25 });
    await host.installDirectory(legacy);
    await host.installDirectory(await source([], '1.0.0', 'healthy'));
    await host.enable('legacy');
    await host.enable('healthy');

    await expect(host.disable('legacy')).resolves.toMatchObject({
      id: 'legacy',
      status: 'disabled',
    });

    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'cleanup_timeout' }),
      'legacy',
    );
    expect(host.getContributions(point)).toEqual([
      { pluginId: 'healthy', id: 'summary', value: '1.0.0' },
    ]);
    expect(host.getSnapshot().plugins).toMatchObject([
      { id: 'legacy', status: 'disabled' },
      { id: 'healthy', status: 'ready' },
    ]);

    await host.disable('healthy');
    expect(host.getContributions(point)).toEqual([]);
  });
});
