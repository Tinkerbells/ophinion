import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { PluginCapability } from '@ophinion/protocol/plugin';
import { PluginError, defineExtensionPoint, type PluginExtensionPoint } from '@ophinion/plugin-sdk';
import type {
  PluginCleanup,
  PluginServerContext,
  PluginServerModule,
} from '@ophinion/plugin-sdk/server';
import type { PluginEntryLoader } from './entry-loader.js';
import { PluginRuntime } from './runtime.js';

const GRANTED_CAPABILITY: PluginCapability = 'llm.generate';
const OTHER_CAPABILITY: PluginCapability = 'materials.extract';

const createdRoots: string[] = [];

async function createDataRoot(): Promise<string> {
  const dataRoot = await mkdtemp(join(tmpdir(), 'ophinion-plugin-runtime-'));
  createdRoots.push(dataRoot);
  return dataRoot;
}

function catchRejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('Expected promise to reject');
    },
    (error: unknown) => error,
  );
}

function expectPluginError(action: () => unknown, code: PluginError['code']): PluginError {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PluginError);
  if (!(caught instanceof PluginError)) throw new Error('Expected PluginError');
  expect(caught.code).toBe(code);
  return caught;
}

interface HarnessOptions {
  loadEntry?: PluginEntryLoader;
  services?: ReadonlyMap<PluginCapability, unknown>;
  activationTimeoutMs?: number;
  cleanupTimeoutMs?: number;
  onError?: (error: unknown, pluginId: string) => void;
}

function createHarness(dataRoot: string, options: HarnessOptions = {}) {
  const reported: Array<{ error: unknown; pluginId: string }> = [];
  const onError =
    options.onError ??
    ((error: unknown, pluginId: string) => {
      reported.push({ error, pluginId });
    });
  const runtime = new PluginRuntime({
    dataRoot,
    ...(options.services === undefined ? {} : { services: options.services }),
    loadEntry: options.loadEntry ?? (async () => ({ activate: () => undefined })),
    activationTimeoutMs: options.activationTimeoutMs ?? 1_000,
    cleanupTimeoutMs: options.cleanupTimeoutMs ?? 1_000,
    onError,
  });
  return { runtime, reported };
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await Promise.all(
    createdRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe('PluginRuntime services and contributions', () => {
  test('creates the plugin data directory and exposes granted services', async () => {
    const dataRoot = await createDataRoot();
    const service = { name: 'llm service' };
    let seenDataDir: string | undefined;
    let existedDuringActivation = false;
    let obtainedService: unknown;
    const loadEntry = vi.fn(async (): Promise<PluginServerModule> => ({
      activate: async (context) => {
        seenDataDir = context.dataDir;
        existedDuringActivation = (await stat(context.dataDir)).isDirectory();
        obtainedService = context.requireService(GRANTED_CAPABILITY);
        await writeFile(join(context.dataDir, 'state.txt'), 'kept', 'utf8');
      },
    }));
    const { runtime, reported } = createHarness(dataRoot, {
      loadEntry,
      services: new Map([[GRANTED_CAPABILITY, service]]),
    });

    await runtime.start('demo-plugin', 'server.js', new Set([GRANTED_CAPABILITY]));

    expect(loadEntry).toHaveBeenCalledWith('server.js');
    expect(seenDataDir).toBe(join(dataRoot, 'demo-plugin'));
    expect(existedDuringActivation).toBe(true);
    expect(obtainedService).toBe(service);
    expect(reported).toEqual([]);

    await runtime.stop('demo-plugin');

    let persisted: string | undefined;
    loadEntry.mockImplementationOnce(async (): Promise<PluginServerModule> => ({
      activate: async (context) => {
        persisted = await readFile(join(context.dataDir, 'state.txt'), 'utf8');
      },
    }));
    await runtime.start('demo-plugin', 'server.js', new Set([GRANTED_CAPABILITY]));
    expect(persisted).toBe('kept');
  });

  test('stages contributions until activation completes and preserves registration order', async () => {
    const dataRoot = await createDataRoot();
    const point = defineExtensionPoint<{ label: string }>('runtime.staged-point');
    const staged = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const loadEntry = vi.fn(async (): Promise<PluginServerModule> => ({
      activate: async (context) => {
        context.contribute(point, 'first', { label: 'one' });
        context.contribute(point, 'second', { label: 'two' });
        staged.resolve();
        await gate.promise;
      },
    }));
    const { runtime } = createHarness(dataRoot, { loadEntry });

    const startPromise = runtime.start('demo-plugin', 'server.js', new Set());
    await staged.promise;
    expect(runtime.getContributions(point)).toEqual([]);
    gate.resolve();
    await startPromise;

    const expected = [
      { pluginId: 'demo-plugin', id: 'first', value: { label: 'one' } },
      { pluginId: 'demo-plugin', id: 'second', value: { label: 'two' } },
    ];
    expect(runtime.getContributions(point)).toEqual(expected);

    const copy = runtime.getContributions(point);
    copy.length = 0;
    expect(runtime.getContributions(point)).toEqual(expected);
    const [first] = runtime.getContributions(point);
    expect(first).toBeDefined();
    if (first !== undefined) Object.assign(first, { id: 'changed' });
    expect(runtime.getContributions(point)).toEqual(expected);
  });

  test('rejects duplicate contributions and unregisters staged contributions through cleanup', async () => {
    const dataRoot = await createDataRoot();
    const point = defineExtensionPoint<number>('runtime.duplicates');
    const loadEntry = vi.fn(async (): Promise<PluginServerModule> => ({
      activate: (context) => {
        const cleanup = context.contribute(point, 'item', 1);
        expectPluginError(() => context.contribute(point, 'item', 2), 'duplicate_contribution');
        cleanup();
        cleanup();
        context.contribute(point, 'item', 3);
      },
    }));
    const { runtime } = createHarness(dataRoot, { loadEntry });

    await runtime.start('demo-plugin', 'server.js', new Set());

    expect(runtime.getContributions(point)).toEqual([
      { pluginId: 'demo-plugin', id: 'item', value: 3 },
    ]);
  });

  test('validates extension point and contribution identifiers with the SDK validators', async () => {
    const dataRoot = await createDataRoot();
    const point = defineExtensionPoint<string>('runtime.validation');
    const invalidPoint: PluginExtensionPoint<string> = { name: 'Invalid' };
    const loadEntry = vi.fn(async (): Promise<PluginServerModule> => ({
      activate: (context) => {
        expectPluginError(
          () => context.contribute(invalidPoint, 'item', 'x'),
          'invalid_identifier',
        );
        expectPluginError(() => context.contribute(point, 'Bad_Id', 'x'), 'invalid_identifier');
        context.contribute(point, 'valid-id', 'ok');
      },
    }));
    const { runtime } = createHarness(dataRoot, { loadEntry });

    await runtime.start('demo-plugin', 'server.js', new Set());

    expect(runtime.getContributions(point)).toEqual([
      { pluginId: 'demo-plugin', id: 'valid-id', value: 'ok' },
    ]);
  });

  test('gates services with private grants and rejects ungranted, unavailable and stale contexts', async () => {
    const dataRoot = await createDataRoot();
    const service = { name: 'granted service' };
    let capturedContext: PluginServerContext | undefined;
    const loadEntry = vi.fn(async (): Promise<PluginServerModule> => ({
      activate: (context) => {
        capturedContext = context;
        expect(context.requireService(GRANTED_CAPABILITY)).toBe(service);
        (context.capabilities as Set<PluginCapability>).add(OTHER_CAPABILITY);
        expectPluginError(() => context.requireService(OTHER_CAPABILITY), 'capability_not_granted');
      },
    }));
    const { runtime } = createHarness(dataRoot, {
      loadEntry,
      services: new Map([[GRANTED_CAPABILITY, service]]),
    });
    const grants = new Set<PluginCapability>([GRANTED_CAPABILITY]);

    const startPromise = runtime.start('demo-plugin', 'server.js', grants);
    grants.add(OTHER_CAPABILITY);
    await startPromise;

    const context = capturedContext;
    expect(context).toBeDefined();
    if (context === undefined) throw new Error('Expected activation context');
    expect(context.requireService(GRANTED_CAPABILITY)).toBe(service);

    const afterStop = defineExtensionPoint<number>('runtime.after-stop');
    expectPluginError(() => context.contribute(afterStop, 'late', 1), 'inactive_context');
    await runtime.stop('demo-plugin');

    expectPluginError(() => context.requireService(GRANTED_CAPABILITY), 'inactive_context');
    expectPluginError(() => context.contribute(afterStop, 'late', 1), 'inactive_context');
  });

  test('rejects a granted capability with no registered service', async () => {
    const dataRoot = await createDataRoot();
    const loadEntry = vi.fn(async (): Promise<PluginServerModule> => ({
      activate: (context) => {
        expectPluginError(() => context.requireService(GRANTED_CAPABILITY), 'service_unavailable');
      },
    }));
    const { runtime } = createHarness(dataRoot, { loadEntry });

    await runtime.start('demo-plugin', 'server.js', new Set([GRANTED_CAPABILITY]));
  });

  test('scopes unregister callbacks to their own activation across restarts', async () => {
    const dataRoot = await createDataRoot();
    const point = defineExtensionPoint<number>('runtime.restart');
    let firstCleanup: PluginCleanup | undefined;
    let secondCleanup: PluginCleanup | undefined;
    let activationCount = 0;
    const loadEntry = vi.fn(async (): Promise<PluginServerModule> => ({
      activate: (context) => {
        activationCount += 1;
        const cleanup = context.contribute(point, 'item', activationCount);
        if (activationCount === 1) firstCleanup = cleanup;
        else secondCleanup = cleanup;
      },
    }));
    const { runtime } = createHarness(dataRoot, { loadEntry });

    await runtime.start('demo-plugin', 'server.js', new Set());
    await runtime.stop('demo-plugin');
    await runtime.start('demo-plugin', 'server.js', new Set());

    expect(runtime.getContributions(point)).toEqual([
      { pluginId: 'demo-plugin', id: 'item', value: 2 },
    ]);
    firstCleanup?.();
    firstCleanup?.();
    expect(runtime.getContributions(point)).toEqual([
      { pluginId: 'demo-plugin', id: 'item', value: 2 },
    ]);
    secondCleanup?.();
    expect(runtime.getContributions(point)).toEqual([]);
  });
});

describe('PluginRuntime activation and cleanup failures', () => {
  test('rolls back failed activation, keeps other plugins intact and allows retry', async () => {
    const dataRoot = await createDataRoot();
    const point = defineExtensionPoint<string>('runtime.failure');
    const activationError = new Error('activation boom');
    let brokenContext: PluginServerContext | undefined;
    let brokenAttempts = 0;
    const loadEntry = vi.fn(async (entryPath: string): Promise<PluginServerModule> => {
      if (entryPath === 'other.js') {
        return {
          activate: (context) => {
            context.contribute(point, 'other', 'other');
          },
        };
      }
      brokenAttempts += 1;
      if (brokenAttempts === 1) {
        return {
          activate: (context) => {
            brokenContext = context;
            context.contribute(point, 'broken', 'partial');
            throw activationError;
          },
        };
      }
      return {
        activate: (context) => {
          context.contribute(point, 'fixed', 'fixed');
        },
      };
    });
    const { runtime, reported } = createHarness(dataRoot, { loadEntry });

    await runtime.start('other-plugin', 'other.js', new Set());
    const error = await catchRejection(runtime.start('broken-plugin', 'broken.js', new Set()));

    expect(error).toBeInstanceOf(PluginError);
    if (!(error instanceof PluginError)) throw new Error('Expected PluginError');
    expect(error.code).toBe('activation_failed');
    expect(error.message).toBe('Plugin activation failed');
    expect(error.cause).toBe(activationError);
    expect(runtime.getContributions(point)).toEqual([
      { pluginId: 'other-plugin', id: 'other', value: 'other' },
    ]);
    expect(reported).toEqual([]);

    const context = brokenContext;
    expect(context).toBeDefined();
    if (context !== undefined) {
      expectPluginError(() => context.contribute(point, 'late', 'late'), 'inactive_context');
      expectPluginError(() => context.requireService(GRANTED_CAPABILITY), 'inactive_context');
    }

    await runtime.start('broken-plugin', 'broken.js', new Set());
    expect(runtime.getContributions(point)).toEqual([
      { pluginId: 'other-plugin', id: 'other', value: 'other' },
      { pluginId: 'broken-plugin', id: 'fixed', value: 'fixed' },
    ]);
    await runtime.stop('broken-plugin');
    expect(runtime.getContributions(point)).toEqual([
      { pluginId: 'other-plugin', id: 'other', value: 'other' },
    ]);
    await runtime.stop('other-plugin');
    expect(runtime.getContributions(point)).toEqual([]);
  });

  test('does not leak plugin-thrown PluginError messages in public status errors', async () => {
    const dataRoot = await createDataRoot();
    const pluginError = new PluginError('invalid_entry', 'private plugin message');
    const loadEntry = vi.fn(async (): Promise<PluginServerModule> => ({
      activate: () => {
        throw pluginError;
      },
    }));
    const { runtime, reported } = createHarness(dataRoot, { loadEntry });

    const error = await catchRejection(runtime.start('demo-plugin', 'server.js', new Set()));

    expect(error).toBeInstanceOf(PluginError);
    if (!(error instanceof PluginError)) throw new Error('Expected PluginError');
    expect(error.code).toBe('activation_failed');
    expect(error.message).toBe('Plugin activation failed');
    expect(error.cause).toBe(pluginError);
    expect(reported).toEqual([]);
  });

  test('stop removes contributions, runs cleanup once and reports sanitized cleanup failures', async () => {
    const dataRoot = await createDataRoot();
    const point = defineExtensionPoint<number>('runtime.cleanup');
    const cleanupError = new PluginError('cleanup_failed', 'private cleanup text');
    const cleanup = vi.fn(() => {
      throw cleanupError;
    });
    const loadEntry = vi.fn(async (): Promise<PluginServerModule> => ({
      activate: (context) => {
        context.contribute(point, 'item', 1);
        return cleanup;
      },
    }));
    const { runtime, reported } = createHarness(dataRoot, { loadEntry });

    await runtime.start('demo-plugin', 'server.js', new Set());
    expect(runtime.getContributions(point)).toHaveLength(1);

    await expect(runtime.stop('demo-plugin')).resolves.toBeUndefined();

    expect(runtime.getContributions(point)).toEqual([]);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(reported).toHaveLength(1);
    const [entry] = reported;
    expect(entry?.pluginId).toBe('demo-plugin');
    expect(entry?.error).toBeInstanceOf(PluginError);
    if (entry?.error instanceof PluginError) {
      expect(entry.error.code).toBe('cleanup_failed');
      expect(entry.error.message).toBe('Plugin cleanup failed');
      expect(entry.error.cause).toBe(cleanupError);
    }
    await runtime.stop('demo-plugin');
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  test('bounds cleanup with the cleanup timeout and reports timeout', async () => {
    const dataRoot = await createDataRoot();
    const point = defineExtensionPoint<number>('runtime.cleanup-timeout');
    const cleanup = vi.fn(() => Promise.withResolvers<void>().promise);
    const loadEntry = vi.fn(async (): Promise<PluginServerModule> => ({
      activate: (context) => {
        context.contribute(point, 'item', 1);
        return cleanup;
      },
    }));
    const { runtime, reported } = createHarness(dataRoot, {
      loadEntry,
      cleanupTimeoutMs: 50,
    });
    await runtime.start('demo-plugin', 'server.js', new Set());
    vi.useFakeTimers();

    const stopPromise = runtime.stop('demo-plugin');
    expect(runtime.getContributions(point)).toEqual([]);
    await vi.advanceTimersByTimeAsync(50);
    await expect(stopPromise).resolves.toBeUndefined();

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(reported).toHaveLength(1);
    if (reported[0]?.error instanceof PluginError) {
      expect(reported[0].error.code).toBe('cleanup_timeout');
    } else {
      throw new Error('Expected cleanup_timeout PluginError');
    }
  });

  test('stop stays resolved when the error reporter throws', async () => {
    const dataRoot = await createDataRoot();
    const cleanupError = new Error('cleanup failed');
    const errors: unknown[] = [];
    const fallback = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const loadEntry = vi.fn(async (): Promise<PluginServerModule> => ({
      activate: () => () => {
        throw cleanupError;
      },
    }));
    const { runtime } = createHarness(dataRoot, {
      loadEntry,
      onError: (error) => {
        errors.push(error);
        throw new Error('reporter failed');
      },
    });

    await runtime.start('demo-plugin', 'server.js', new Set());
    await expect(runtime.stop('demo-plugin')).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
    expect(fallback).toHaveBeenCalledWith('demo-plugin', errors[0], expect.any(Error));
  });

  test('maps entry loading failures and invalid entry modules to stable PluginErrors', async () => {
    const dataRoot = await createDataRoot();
    const loadError = new Error('dynamic import failed');
    const loadEntry = vi.fn(async (): Promise<PluginServerModule> => {
      throw new PluginError('entry_load_failed', 'private loader text');
    });
    const { runtime } = createHarness(dataRoot, { loadEntry });

    const loadFailure = await catchRejection(runtime.start('demo-plugin', 'missing.js', new Set()));
    expect(loadFailure).toBeInstanceOf(PluginError);
    if (!(loadFailure instanceof PluginError)) throw new Error('Expected PluginError');
    expect(loadFailure.code).toBe('entry_load_failed');
    expect(loadFailure.message).toBe('Plugin entry could not be loaded');
    expect(loadFailure.cause).toBeInstanceOf(PluginError);

    loadEntry.mockImplementationOnce(async () => {
      throw loadError;
    });
    const wrapped = await catchRejection(runtime.start('demo-plugin', 'other.js', new Set()));
    expect(wrapped).toBeInstanceOf(PluginError);
    if (!(wrapped instanceof PluginError)) throw new Error('Expected PluginError');
    expect(wrapped.code).toBe('entry_load_failed');
    expect(wrapped.message).toBe('Plugin entry could not be loaded');
    expect(wrapped.cause).toBe(loadError);

    loadEntry.mockImplementationOnce(async () => ({}) as PluginServerModule);
    const invalid = await catchRejection(runtime.start('demo-plugin', 'bad.js', new Set()));
    expect(invalid).toBeInstanceOf(PluginError);
    if (invalid instanceof PluginError) {
      expect(invalid.code).toBe('invalid_entry');
      expect(invalid.message).toBe('Plugin server entry must export an activate function');
    } else {
      throw new Error('Expected invalid_entry PluginError');
    }
  });
});

describe('PluginRuntime activation timeouts and late settlement', () => {
  test('times out during entry loading and never runs activate for a late module', async () => {
    const dataRoot = await createDataRoot();
    vi.useFakeTimers();
    const moduleGate = Promise.withResolvers<PluginServerModule>();
    const loadCalled = Promise.withResolvers<void>();
    const activate = vi.fn(() => undefined);
    const loadEntry = vi.fn((): Promise<PluginServerModule> => {
      loadCalled.resolve();
      return moduleGate.promise;
    });
    const { runtime, reported } = createHarness(dataRoot, {
      loadEntry,
      activationTimeoutMs: 50,
    });

    const rejection = catchRejection(runtime.start('demo-plugin', 'server.js', new Set()));
    await loadCalled.promise;
    await vi.advanceTimersByTimeAsync(50);

    const error = await rejection;
    expect(error).toBeInstanceOf(PluginError);
    if (!(error instanceof PluginError)) throw new Error('Expected PluginError');
    expect(error.code).toBe('activation_timeout');

    moduleGate.resolve({ activate });
    await vi.advanceTimersByTimeAsync(0);
    expect(activate).not.toHaveBeenCalled();
    expect(reported).toEqual([]);
  });

  test('times out activation, rolls back staged contributions and runs late cleanup once', async () => {
    const dataRoot = await createDataRoot();
    vi.useFakeTimers();
    const point = defineExtensionPoint<string>('runtime.timeout');
    const activateStarted = Promise.withResolvers<void>();
    const lateResult = Promise.withResolvers<PluginCleanup>();
    let capturedContext: PluginServerContext | undefined;
    const cleanup = vi.fn();
    const loadEntry = vi.fn(async (): Promise<PluginServerModule> => ({
      activate: (context) => {
        capturedContext = context;
        context.contribute(point, 'staged', 'partial');
        activateStarted.resolve();
        return lateResult.promise;
      },
    }));
    const { runtime, reported } = createHarness(dataRoot, {
      loadEntry,
      activationTimeoutMs: 50,
      cleanupTimeoutMs: 50,
    });

    const rejection = catchRejection(runtime.start('demo-plugin', 'server.js', new Set()));
    await activateStarted.promise;
    await vi.advanceTimersByTimeAsync(50);

    const error = await rejection;
    expect(error).toBeInstanceOf(PluginError);
    if (!(error instanceof PluginError)) throw new Error('Expected PluginError');
    expect(error.code).toBe('activation_timeout');
    expect(runtime.getContributions(point)).toEqual([]);

    const context = capturedContext;
    expect(context).toBeDefined();
    expect(context?.signal.aborted).toBe(true);
    if (context !== undefined) {
      expectPluginError(() => context.contribute(point, 'late', 'late'), 'inactive_context');
      expectPluginError(() => context.requireService(GRANTED_CAPABILITY), 'inactive_context');
    }

    lateResult.resolve(cleanup);
    await vi.advanceTimersByTimeAsync(0);
    expect(cleanup).toHaveBeenCalledTimes(1);
    await runtime.stop('demo-plugin');
    await vi.advanceTimersByTimeAsync(0);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(reported).toEqual([]);
  });

  test('bounds and reports cleanup from a late activation after timeout', async () => {
    const dataRoot = await createDataRoot();
    vi.useFakeTimers();
    const activateStarted = Promise.withResolvers<void>();
    const lateResult = Promise.withResolvers<PluginCleanup>();
    const cleanup = vi.fn(() => Promise.withResolvers<void>().promise);
    const loadEntry = vi.fn(async (): Promise<PluginServerModule> => ({
      activate: () => {
        activateStarted.resolve();
        return lateResult.promise;
      },
    }));
    const { runtime, reported } = createHarness(dataRoot, {
      loadEntry,
      activationTimeoutMs: 50,
      cleanupTimeoutMs: 25,
    });

    const rejection = catchRejection(runtime.start('demo-plugin', 'server.js', new Set()));
    await activateStarted.promise;
    await vi.advanceTimersByTimeAsync(50);
    await rejection;

    lateResult.resolve(cleanup);
    await vi.advanceTimersByTimeAsync(0);
    expect(cleanup).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(25);

    expect(reported).toHaveLength(1);
    if (reported[0]?.error instanceof PluginError) {
      expect(reported[0].error.code).toBe('cleanup_timeout');
    } else {
      throw new Error('Expected cleanup_timeout PluginError');
    }
  });

  test('reports a late activation rejection after timeout without leaking plugin text', async () => {
    const dataRoot = await createDataRoot();
    vi.useFakeTimers();
    const activateStarted = Promise.withResolvers<void>();
    const lateResult = Promise.withResolvers<never>();
    const lateError = new PluginError('activation_failed', 'private late text');
    let capturedContext: PluginServerContext | undefined;
    const loadEntry = vi.fn(async (): Promise<PluginServerModule> => ({
      activate: (context) => {
        capturedContext = context;
        activateStarted.resolve();
        return lateResult.promise;
      },
    }));
    const { runtime, reported } = createHarness(dataRoot, {
      loadEntry,
      activationTimeoutMs: 50,
    });

    const rejection = catchRejection(runtime.start('demo-plugin', 'server.js', new Set()));
    await activateStarted.promise;
    await vi.advanceTimersByTimeAsync(50);
    const error = await rejection;
    expect(error).toBeInstanceOf(PluginError);
    if (!(error instanceof PluginError)) throw new Error('Expected PluginError');
    expect(error.code).toBe('activation_timeout');
    expect(capturedContext?.signal.aborted).toBe(true);

    lateResult.reject(lateError);
    await vi.advanceTimersByTimeAsync(0);

    expect(reported).toHaveLength(1);
    const [entry] = reported;
    expect(entry?.pluginId).toBe('demo-plugin');
    expect(entry?.error).toBeInstanceOf(PluginError);
    if (entry?.error instanceof PluginError) {
      expect(entry.error.code).toBe('activation_failed');
      expect(entry.error.message).toBe('Plugin activation failed');
      expect(entry.error.cause).toBe(lateError);
    }
  });
});

describe('PluginRuntime activation lifetime retirement', () => {
  test('marks the context stopped and withdraws contributions before abort then cleanup', async () => {
    const dataRoot = await createDataRoot();
    const point = defineExtensionPoint<number>('runtime.lifetime');
    const order: string[] = [];
    let capturedContext: PluginServerContext | undefined;
    const runtimeRef: { current?: PluginRuntime } = {};
    const loadEntry = vi.fn(async (): Promise<PluginServerModule> => ({
      activate: (context) => {
        capturedContext = context;
        const { signal } = context;
        context.contribute(point, 'item', 1);
        signal.addEventListener(
          'abort',
          () => {
            order.push(`abort:${signal.aborted}`);
            order.push(`visible:${runtimeRef.current?.getContributions(point).length}`);
            try {
              context.contribute(point, 'late', 2);
            } catch (error) {
              order.push(
                `abort-contribute:${error instanceof PluginError ? error.code : 'unknown'}`,
              );
            }
          },
          { once: true },
        );
        return () => {
          order.push('cleanup');
          try {
            context.contribute(point, 'late', 3);
          } catch (error) {
            order.push(
              `cleanup-contribute:${error instanceof PluginError ? error.code : 'unknown'}`,
            );
          }
        };
      },
    }));
    const harness = createHarness(dataRoot, { loadEntry });
    const runtime = harness.runtime;
    runtimeRef.current = runtime;

    await runtime.start('demo-plugin', 'server.js', new Set());
    const context = capturedContext;
    expect(context?.signal.aborted).toBe(false);
    expect(runtime.getContributions(point)).toHaveLength(1);

    await runtime.stop('demo-plugin');

    expect(context?.signal.aborted).toBe(true);
    expect(order).toEqual([
      'abort:true',
      'visible:0',
      'abort-contribute:inactive_context',
      'cleanup',
      'cleanup-contribute:inactive_context',
    ]);
    await runtime.stop('demo-plugin');
    expect(order.filter((line) => line.startsWith('abort:'))).toHaveLength(1);
  });

  test('aborts the signal on activation failure before reporting the rejection', async () => {
    const dataRoot = await createDataRoot();
    const point = defineExtensionPoint<number>('runtime.failure-retirement');
    let capturedContext: PluginServerContext | undefined;
    const runtimeRef: { current?: PluginRuntime } = {};
    let aborts = 0;
    let visibleAtAbort: number | undefined;
    const loadEntry = vi.fn(async (): Promise<PluginServerModule> => ({
      activate: (context) => {
        capturedContext = context;
        context.contribute(point, 'partial', 1);
        context.signal.addEventListener(
          'abort',
          () => {
            aborts += 1;
            visibleAtAbort = runtimeRef.current?.getContributions(point).length;
          },
          { once: true },
        );
        throw new Error('activation boom');
      },
    }));
    const harness = createHarness(dataRoot, { loadEntry });
    const runtime = harness.runtime;
    runtimeRef.current = runtime;

    const error = await catchRejection(runtime.start('demo-plugin', 'server.js', new Set()));

    expect(error).toBeInstanceOf(PluginError);
    expect(capturedContext?.signal.aborted).toBe(true);
    expect(aborts).toBe(1);
    expect(visibleAtAbort).toBe(0);
    expect(runtime.getContributions(point)).toEqual([]);
    expectPluginError(() => capturedContext?.contribute(point, 'late', 2), 'inactive_context');
  });

  test('notifies a cooperative waiting activation before timeout so it can stop and settle', async () => {
    const dataRoot = await createDataRoot();
    vi.useFakeTimers();
    const point = defineExtensionPoint<number>('runtime.cooperative-timeout');
    const started = Promise.withResolvers<void>();
    const order: string[] = [];
    let capturedContext: PluginServerContext | undefined;
    const cleanup = vi.fn();
    const cooperative = Promise.withResolvers<PluginCleanup>();
    const loadEntry = vi.fn(async (): Promise<PluginServerModule> => ({
      activate: (context) => {
        capturedContext = context;
        context.contribute(point, 'staged', 1);
        started.resolve();
        context.signal.addEventListener(
          'abort',
          () => {
            order.push('abort');
            cooperative.resolve(() => {
              order.push('cleanup');
              cleanup();
            });
          },
          { once: true },
        );
        return cooperative.promise;
      },
    }));
    const { runtime, reported } = createHarness(dataRoot, {
      loadEntry,
      activationTimeoutMs: 50,
      cleanupTimeoutMs: 50,
    });

    const rejection = catchRejection(runtime.start('demo-plugin', 'server.js', new Set()));
    await started.promise;
    await vi.advanceTimersByTimeAsync(50);
    const error = await rejection;
    expect(error).toBeInstanceOf(PluginError);
    if (!(error instanceof PluginError)) throw new Error('Expected PluginError');
    expect(error.code).toBe('activation_timeout');

    await vi.advanceTimersByTimeAsync(0);
    expect(capturedContext?.signal.aborted).toBe(true);
    expect(order).toEqual(['abort', 'cleanup']);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(runtime.getContributions(point)).toEqual([]);
    expectPluginError(() => capturedContext?.contribute(point, 'late', 2), 'inactive_context');
    expect(reported).toEqual([]);
  });

  test('runs late cleanup once without cancelling or mutating its replacement activation', async () => {
    const dataRoot = await createDataRoot();
    vi.useFakeTimers();
    const point = defineExtensionPoint<number>('runtime.replacement');
    const signals: AbortSignal[] = [];
    const contexts: PluginServerContext[] = [];
    const cleanup = vi.fn();
    let attempt = 0;
    const activateStarted = Promise.withResolvers<void>();
    const lateResult = Promise.withResolvers<PluginCleanup>();
    const loadEntry = vi.fn(async (): Promise<PluginServerModule> => ({
      activate: (context) => {
        attempt += 1;
        signals.push(context.signal);
        contexts.push(context);
        if (attempt === 1) {
          context.contribute(point, 'old', 1);
          activateStarted.resolve();
          return lateResult.promise;
        }
        context.contribute(point, 'new', 2);
      },
    }));
    const { runtime } = createHarness(dataRoot, { loadEntry, activationTimeoutMs: 50 });

    const rejection = catchRejection(runtime.start('demo-plugin', 'server.js', new Set()));
    await activateStarted.promise;
    await vi.advanceTimersByTimeAsync(50);
    await rejection;
    expect(signals[0]?.aborted).toBe(true);
    expect(runtime.getContributions(point)).toEqual([]);

    await runtime.start('demo-plugin', 'server.js', new Set());
    expect(signals[1]).toBeDefined();
    expect(signals[1]).not.toBe(signals[0]);
    expect(signals[1]?.aborted).toBe(false);
    expect(runtime.getContributions(point)).toEqual([
      { pluginId: 'demo-plugin', id: 'new', value: 2 },
    ]);
    const firstContext = contexts[0];
    expect(firstContext).toBeDefined();

    lateResult.resolve(cleanup);
    await vi.advanceTimersByTimeAsync(0);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(signals[1]?.aborted).toBe(false);
    expect(runtime.getContributions(point)).toEqual([
      { pluginId: 'demo-plugin', id: 'new', value: 2 },
    ]);
    if (firstContext !== undefined) {
      expectPluginError(() => firstContext.contribute(point, 'old-late', 3), 'inactive_context');
    }

    await runtime.stop('demo-plugin');
    expect(signals[1]?.aborted).toBe(true);
    expect(runtime.getContributions(point)).toEqual([]);
  });

  test('bounds cleanup and isolates other plugins for legacy activations ignoring cancellation', async () => {
    const dataRoot = await createDataRoot();
    const point = defineExtensionPoint<number>('runtime.legacy-isolation');
    const legacyCleanup = vi.fn(() => Promise.withResolvers<void>().promise);
    const otherCleanup = vi.fn();
    const loadEntry = vi.fn(async (entryPath: string): Promise<PluginServerModule> => {
      if (entryPath === 'legacy.js') {
        return {
          activate: (context) => {
            context.contribute(point, 'legacy', 1);
            return legacyCleanup;
          },
        };
      }
      return {
        activate: (context) => {
          context.contribute(point, 'other', 2);
          return otherCleanup;
        },
      };
    });
    const { runtime, reported } = createHarness(dataRoot, {
      loadEntry,
      activationTimeoutMs: 1_000,
      cleanupTimeoutMs: 50,
    });
    await runtime.start('legacy-plugin', 'legacy.js', new Set());
    await runtime.start('other-plugin', 'other.js', new Set());
    vi.useFakeTimers();

    const stopping = runtime.stop('legacy-plugin');
    expect(runtime.getContributions(point)).toEqual([
      { pluginId: 'other-plugin', id: 'other', value: 2 },
    ]);
    await vi.advanceTimersByTimeAsync(50);
    await expect(stopping).resolves.toBeUndefined();

    expect(legacyCleanup).toHaveBeenCalledTimes(1);
    expect(otherCleanup).not.toHaveBeenCalled();
    expect(reported).toHaveLength(1);
    expect(reported[0]?.pluginId).toBe('legacy-plugin');
    if (reported[0]?.error instanceof PluginError) {
      expect(reported[0].error.code).toBe('cleanup_timeout');
    } else {
      throw new Error('Expected cleanup_timeout PluginError');
    }
    expect(runtime.getContributions(point)).toEqual([
      { pluginId: 'other-plugin', id: 'other', value: 2 },
    ]);

    await runtime.stop('other-plugin');
    expect(otherCleanup).toHaveBeenCalledTimes(1);
    expect(runtime.getContributions(point)).toEqual([]);
  });
});
