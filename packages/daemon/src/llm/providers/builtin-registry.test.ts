import { describe, expect, test } from 'vitest';
import type { ProviderConfig } from '@ophinion/protocol/llm/descriptor';
import { createBuiltinProviderRegistry } from './builtin-registry.js';
import type {
  HarnessChild,
  HarnessReadable,
  HarnessWritable,
  ProcessPort,
  ProcessSpawnOptions,
} from './harness-process.js';

class FakeWritable implements HarnessWritable {
  readonly writes: string[] = [];
  end(): void {
    // No-op.
  }
  write(chunk: string | Uint8Array): boolean {
    this.writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }
  onError(): () => void {
    return () => undefined;
  }
}

class FakeReadable implements HarnessReadable {
  readonly #listeners = new Set<(chunk: string | Uint8Array) => void>();
  onData(listener: (chunk: string | Uint8Array) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  emit(chunk: string | Uint8Array): void {
    for (const listener of [...this.#listeners]) listener(chunk);
  }
}

class FakeChild implements HarnessChild {
  pid: number;
  readonly stdin = new FakeWritable();
  readonly stdout = new FakeReadable();
  readonly stderr = new FakeReadable();
  exited = false;
  readonly #exitListeners = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>();
  constructor(pid: number) {
    this.pid = pid;
  }
  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): () => void {
    this.#exitListeners.add(listener);
    return () => this.#exitListeners.delete(listener);
  }
  onError(): () => void {
    return () => undefined;
  }
  kill(): boolean {
    return true;
  }
  exit(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    if (this.exited) return;
    this.exited = true;
    for (const listener of [...this.#exitListeners]) listener(code, signal);
  }
}

interface SpawnRecord {
  command: string;
  args: string[];
  options: ProcessSpawnOptions;
  child: FakeChild;
}

type Mode = 'ready' | 'empty' | 'malformed' | 'unusable' | 'oversized' | 'missing' | 'timeout';

class FakePort implements ProcessPort {
  platform: NodeJS.Platform = 'linux';
  readonly spawns: SpawnRecord[] = [];
  readonly kills: { pid: number; signal: NodeJS.Signals | 0 }[] = [];
  mode: Mode = 'ready';
  #nextPid = 5000;
  spawn(command: string, args: readonly string[], options: ProcessSpawnOptions): HarnessChild {
    const child = new FakeChild(this.#nextPid);
    this.#nextPid += 1;
    const record: SpawnRecord = { command, args: [...args], options, child };
    this.spawns.push(record);
    if (this.mode === 'missing') {
      throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    }
    queueMicrotask(() => {
      if (record.args.includes('--version')) {
        child.stdout.emit('omp/19.8.14\n');
        child.exit(0, null);
        return;
      }
      if (this.mode === 'timeout') return;
      if (this.mode === 'empty') {
        child.stdout.emit('{"models":[]}\n');
        child.exit(0, null);
        return;
      }
      if (this.mode === 'malformed') {
        child.stdout.emit('not json\n');
        child.exit(0, null);
        return;
      }
      if (this.mode === 'unusable') {
        child.stdout.emit('{"models":[{"provider":"only-provider"}]}\n');
        child.exit(0, null);
        return;
      }
      if (this.mode === 'oversized') {
        child.stdout.emit(`{"models":[{"id":"${'x'.repeat(300_000)}"}]}\n`);
        child.exit(0, null);
        return;
      }
      child.stdout.emit(
        `${JSON.stringify({
          models: [
            {
              provider: 'provider-a',
              id: 'model-1',
              selector: 'provider-a/model-1',
              label: 'Model One',
              contextWindow: 8192,
            },
            { provider: 'provider-a', id: 'model-2' },
            { provider: 'provider-a', id: 'model-1', selector: 'provider-a/model-1' },
          ],
        })}\n`,
      );
      child.exit(0, null);
    });
    return child;
  }
  kill(pid: number, signal: NodeJS.Signals | 0): boolean {
    this.kills.push({ pid, signal });
    const child = this.spawns.find((record) => record.child.pid === Math.abs(pid))?.child;
    if (!child || child.exited) return false;
    child.exit(null, signal === 0 ? null : (signal as NodeJS.Signals));
    return true;
  }
}

function ompConfig(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'omp-1',
    type: 'omp',
    label: 'OMP',
    enabled: true,
    settings: { command: 'omp-test', model: 'my-default' },
    tools: { enabled: false, disabledTools: [] },
    ...overrides,
  };
}

function createRegistry(port: FakePort) {
  return createBuiltinProviderRegistry(
    {},
    { harnessProbeDeps: { port, timeoutMs: 60, killGraceMs: 1 } },
  );
}

describe('built-in harness model discovery', () => {
  test('reuses the omp probe output, merges the configured default once and deduplicates ids', async () => {
    const port = new FakePort();
    const registry = createRegistry(port);
    registry.upsertConfig(ompConfig());
    const snapshot = await registry.getSnapshot('omp-1', { refreshCatalog: true });
    expect(snapshot.status).toEqual({ state: 'ready' });
    expect(snapshot.capabilities.modelDiscovery).toBe(true);
    expect(snapshot.catalog.stale).toBe(false);
    expect(snapshot.catalog.models.map((model) => model.id)).toEqual([
      'provider-a/model-1',
      'provider-a/model-2',
      'my-default',
    ]);
    expect(snapshot.catalog.models.filter((model) => model.id === 'my-default')).toHaveLength(1);
    expect(snapshot.catalog.models[0]).toMatchObject({
      id: 'provider-a/model-1',
      label: 'Model One',
      contextWindow: 8192,
    });
    expect(port.spawns.map((spawn) => spawn.args)).toEqual([
      ['--version'],
      ['models', '--json', '--no-extensions'],
      ['--help'],
    ]);
    for (const spawn of port.spawns) expect(spawn.child.stdin.writes).toEqual([]);

    registry.upsertConfig(
      ompConfig({ settings: { command: 'omp-test', model: 'provider-a/model-1' } }),
    );
    const deduped = await registry.getSnapshot('omp-1', { refreshCatalog: true });
    expect(deduped.catalog.models.map((model) => model.id)).toEqual([
      'provider-a/model-1',
      'provider-a/model-2',
    ]);
    expect(
      deduped.catalog.models.filter((model) => model.id === 'provider-a/model-1'),
    ).toHaveLength(1);
    for (const spawn of port.spawns) expect(spawn.child.stdin.writes).toEqual([]);
  });

  test('maps unauthenticated, malformed, oversized, missing and timeout probes to safe statuses preserving the catalog', async () => {
    const port = new FakePort();
    const registry = createRegistry(port);
    registry.upsertConfig(ompConfig());
    const initial = await registry.getSnapshot('omp-1', { refreshCatalog: true });
    expect(initial.status.state).toBe('ready');
    const initialModels = initial.catalog.models;
    expect(initialModels).toHaveLength(3);

    for (const mode of ['empty', 'malformed', 'unusable', 'oversized'] as const) {
      port.mode = mode;
      const snapshot = await registry.getSnapshot('omp-1', { refreshCatalog: true });
      expect(snapshot.status.state).toBe('unauthenticated');
      expect(snapshot.catalog).toMatchObject({ stale: true, models: initialModels });
      expect(snapshot.diagnostic).toContain('authentication');
      expect(JSON.stringify(snapshot)).not.toContain('xxxxxxxxxx');
      const lastSpawns = port.spawns.slice(-2).map((spawn) => spawn.args);
      expect(lastSpawns).toEqual([['--version'], ['models', '--json', '--no-extensions']]);
      for (const spawn of port.spawns.slice(-2)) expect(spawn.child.stdin.writes).toEqual([]);
    }

    port.mode = 'missing';
    const missing = await registry.getSnapshot('omp-1', { refreshCatalog: true });
    expect(missing.status).toEqual({
      state: 'not_installed',
      diagnostic: 'Harness executable not found',
    });
    expect(missing.catalog).toMatchObject({ stale: true, models: initialModels });

    port.mode = 'timeout';
    const timeout = await registry.getSnapshot('omp-1', { refreshCatalog: true });
    expect(timeout.status.state).toBe('unreachable');
    expect(timeout.status.diagnostic).toContain('timed out');
    expect(timeout.catalog).toMatchObject({ stale: true, models: initialModels });
    expect(port.kills.length).toBeGreaterThan(0);

    port.mode = 'ready';
    const recovered = await registry.getSnapshot('omp-1', { refreshCatalog: true });
    expect(recovered.status.state).toBe('ready');
    expect(recovered.catalog).toMatchObject({ stale: false, models: initialModels });
    expect(recovered.diagnostic).toBeUndefined();
  });
});

describe('built-in HTTP provider streaming defaults', () => {
  test('config field defaults match each adapter capability default', () => {
    const registry = createRegistry(new FakePort());
    const cases = [
      { type: 'anthropic', reasoningStream: true },
      { type: 'ollama', reasoningStream: true },
      { type: 'openai-compatible', reasoningStream: false },
    ] as const;
    for (const expected of cases) {
      const registration = registry.getType(expected.type);
      expect(registration).not.toBeNull();
      if (registration === null) continue;
      const config: ProviderConfig = {
        id: `${expected.type}-defaults`,
        type: expected.type,
        label: expected.type,
        enabled: true,
        settings: { baseUrl: 'http://127.0.0.1:1', model: 'model-a' },
        tools: { enabled: false, disabledTools: [] },
      };
      const capabilities = registration
        .createAdapter(config, { now: () => new Date(0), reportError: () => undefined })
        .capabilities(config);
      const reasoningStream = capabilities.reasoningStream === true;
      expect(reasoningStream).toBe(expected.reasoningStream);
      expect(
        registration.configFields.find((field) => field.key === 'supportsStreaming'),
      ).toMatchObject({ kind: 'toggle', defaultValue: capabilities.streaming });
      expect(
        registration.configFields.find((field) => field.key === 'supportsReasoningStream'),
      ).toMatchObject({ kind: 'toggle', defaultValue: reasoningStream });
    }
  });
});
