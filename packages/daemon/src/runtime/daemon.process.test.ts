import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import { RUNTIME_PROTOCOL_VERSION } from '@ophinion/protocol/runtime';
import { instanceLockPath, instanceRecordPath, type RuntimeInstanceRecord } from './instance.js';

const MAIN_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../../dist/runtime/main.js');

interface ChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

interface DaemonProcess {
  readonly child: ChildProcess;
  readonly exit: Promise<ChildExit>;
  output: () => string;
}

const processes: DaemonProcess[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const process of processes.splice(0)) {
    if (process.child.exitCode === null && process.child.signalCode === null) {
      try {
        process.child.kill('SIGKILL');
      } catch {
        // Already exited.
      }
      await process.exit.catch(() => undefined);
    }
  }
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-daemon-process-'));
  dirs.push(dir);
  return dir;
}

function baseEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('OPHINION_')) env[key] = value;
  }
  return { ...env, ...overrides };
}

function spawnDaemon(overrides: Record<string, string>): DaemonProcess {
  const child = spawn(process.execPath, [MAIN_PATH], {
    env: baseEnv(overrides),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const append = (chunk: Buffer | string): void => {
    output = `${output}${chunk.toString()}`;
    if (output.length > 16_000) output = output.slice(-16_000);
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  const exit = new Promise<ChildExit>((resolveExit) => {
    child.once('close', (code, signal) => resolveExit({ code, signal }));
  });
  const daemon: DaemonProcess = { child, exit, output: () => output };
  processes.push(daemon);
  return daemon;
}

function waitForExit(
  daemon: DaemonProcess,
  description: string,
  timeoutMs = 5000,
): Promise<ChildExit> {
  return new Promise<ChildExit>((resolveExit, rejectExit) => {
    const timer = setTimeout(() => {
      rejectExit(
        new Error(
          `Timed out after ${timeoutMs}ms waiting for ${description}; output: ${daemon.output()}`,
        ),
      );
    }, timeoutMs);
    void daemon.exit.then((info) => {
      clearTimeout(timer);
      resolveExit(info);
    });
  });
}

async function waitForRecord(
  dataDir: string,
  daemon: DaemonProcess,
  predicate: (record: RuntimeInstanceRecord) => boolean = () => true,
  timeoutMs = 5000,
): Promise<RuntimeInstanceRecord> {
  const filePath = instanceRecordPath(dataDir);
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const parsed = JSON.parse(await readFile(filePath, 'utf8')) as RuntimeInstanceRecord;
      if (
        parsed.pid === daemon.child.pid &&
        typeof parsed.startedAt === 'string' &&
        predicate(parsed)
      ) {
        return parsed;
      }
    } catch {
      // Record is not published yet or was being replaced atomically.
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
  }
  throw new Error(
    `Timed out waiting for instance record; output: ${daemon.output()}; alive: ${
      daemon.child.exitCode === null
    }`,
  );
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function rawDataToText(data: Buffer | ArrayBuffer | Buffer[]): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

async function requestGracefulShutdown(
  socketPath: string,
  token: string,
): Promise<Record<string, unknown>> {
  const ws = new WebSocket(`ws+unix://${socketPath}`);
  await new Promise<void>((resolveOpen, rejectOpen) => {
    ws.once('open', () => resolveOpen());
    ws.once('error', rejectOpen);
  });
  const messages: Array<Record<string, unknown>> = [];
  const waiters: Array<{
    predicate: (message: Record<string, unknown>) => boolean;
    resolve: (message: Record<string, unknown>) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  ws.on('message', (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
    if (isBinary) return;
    const parsed: unknown = JSON.parse(rawDataToText(data));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;
    const message = parsed as Record<string, unknown>;
    messages.push(message);
    for (let index = 0; index < waiters.length; index += 1) {
      const waiter = waiters[index];
      if (waiter === undefined) continue;
      const matchIndex = messages.findIndex(waiter.predicate);
      if (matchIndex < 0) continue;
      const [matched] = messages.splice(matchIndex, 1);
      clearTimeout(waiter.timer);
      waiters.splice(index, 1);
      index -= 1;
      if (matched !== undefined) waiter.resolve(matched);
    }
  });
  const next = (
    predicate: (message: Record<string, unknown>) => boolean,
  ): Promise<Record<string, unknown>> =>
    new Promise<Record<string, unknown>>((resolveMessage, rejectMessage) => {
      const matchIndex = messages.findIndex(predicate);
      if (matchIndex >= 0) {
        const [matched] = messages.splice(matchIndex, 1);
        if (matched !== undefined) {
          resolveMessage(matched);
          return;
        }
      }
      const timer = setTimeout(() => {
        rejectMessage(new Error('Timed out waiting for daemon message'));
      }, 3000);
      waiters.push({ predicate, resolve: resolveMessage, reject: rejectMessage, timer });
    });
  try {
    ws.send(
      JSON.stringify({
        type: 'runtime.hello',
        requestId: 'process-hello',
        clientId: 'process-test',
        token,
        protocolVersion: RUNTIME_PROTOCOL_VERSION,
      }),
    );
    const welcome = await next((message) => message.type === 'runtime.welcome');
    expect(welcome).toMatchObject({ type: 'runtime.welcome' });
    ws.send(JSON.stringify({ type: 'runtime.shutdown', requestId: 'process-shutdown' }));
    return await next((message) => message.type === 'runtime.shutdown.response');
  } finally {
    for (const waiter of waiters.splice(0)) clearTimeout(waiter.timer);
    ws.terminate();
  }
}

describe('daemon process entry instance lifecycle', () => {
  test('publishes record and lock without token, marks desktop-managed and removes both on SIGTERM', async () => {
    const dataDir = await makeDataDir();
    const endpointPath = join(dataDir, 'runtime', 'daemon.sock');
    const process = spawnDaemon({
      OPHINION_DATA_DIR: dataDir,
      OPHINION_DAEMON_ENDPOINT: endpointPath,
      OPHINION_DAEMON_DESKTOP_MANAGED: '1',
    });
    const record = await waitForRecord(dataDir, process);
    expect(Object.keys(record).sort()).toEqual([
      'desktopManaged',
      'endpoint',
      'pid',
      'protocolVersion',
      'serverVersion',
      'startedAt',
    ]);
    expect(record).toMatchObject({
      pid: process.child.pid,
      endpoint: { kind: 'unix', path: endpointPath },
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      serverVersion: '0.0.0',
      desktopManaged: true,
    });
    expect(new Date(record.startedAt).toISOString()).toBe(record.startedAt);

    const recordPath = instanceRecordPath(dataDir);
    const lockPath = instanceLockPath(dataDir);
    const token = (await readFile(join(dataDir, 'runtime', 'token'), 'utf8')).trim();
    expect(token.length).toBeGreaterThan(0);
    const rawRecord = await readFile(recordPath, 'utf8');
    expect(rawRecord).not.toContain(token);
    expect(rawRecord).not.toContain('"token"');
    expect(JSON.parse(await readFile(lockPath, 'utf8'))).toEqual({
      pid: record.pid,
      startedAt: record.startedAt,
    });
    expect((await stat(join(dataDir, 'runtime'))).mode & 0o777).toBe(0o700);
    expect((await stat(recordPath)).mode & 0o777).toBe(0o600);
    expect((await stat(lockPath)).mode & 0o777).toBe(0o600);
    expect((await stat(endpointPath)).mode & 0o777).toBe(0o600);

    process.child.kill('SIGTERM');
    const exit = await waitForExit(process, 'clean SIGTERM stop');
    expect(exit).toEqual({ code: 0, signal: null });
    expect(await pathExists(recordPath)).toBe(false);
    expect(await pathExists(lockPath)).toBe(false);
    expect(await pathExists(endpointPath)).toBe(false);
  });

  test('refuses a second live daemon for the same data directory without disturbing the first', async () => {
    const dataDir = await makeDataDir();
    const env = {
      OPHINION_DATA_DIR: dataDir,
      OPHINION_DAEMON_ENDPOINT: join(dataDir, 'runtime', 'daemon.sock'),
    };
    const first = spawnDaemon(env);
    const record = await waitForRecord(dataDir, first);

    const second = spawnDaemon(env);
    const exit = await waitForExit(second, 'second daemon refusal');
    expect(exit.code).toBe(1);
    expect(second.output()).toContain('already has a running daemon');
    expect(second.output()).toContain(dataDir);
    expect(JSON.parse(await readFile(instanceRecordPath(dataDir), 'utf8'))).toEqual(record);
    expect(first.child.exitCode).toBeNull();

    first.child.kill('SIGTERM');
    expect(await waitForExit(first, 'first daemon clean stop')).toEqual({ code: 0, signal: null });
    expect(await pathExists(instanceRecordPath(dataDir))).toBe(false);
    expect(await pathExists(instanceLockPath(dataDir))).toBe(false);
  });

  test('replaces stale lock, record and socket after a crashed daemon', async () => {
    const dataDir = await makeDataDir();
    const env = {
      OPHINION_DATA_DIR: dataDir,
      OPHINION_DAEMON_ENDPOINT: join(dataDir, 'runtime', 'daemon.sock'),
    };
    const first = spawnDaemon(env);
    const firstRecord = await waitForRecord(dataDir, first);
    first.child.kill('SIGKILL');
    const firstExit = await waitForExit(first, 'crashed daemon exit');
    expect(firstExit.signal).toBe('SIGKILL');
    expect(await pathExists(instanceRecordPath(dataDir))).toBe(true);
    expect(await pathExists(instanceLockPath(dataDir))).toBe(true);
    expect(await pathExists(join(dataDir, 'runtime', 'daemon.sock'))).toBe(true);

    const second = spawnDaemon(env);
    const secondRecord = await waitForRecord(dataDir, second);
    expect(secondRecord.pid).toBe(second.child.pid);
    expect(secondRecord.pid).not.toBe(firstRecord.pid);
    expect(JSON.parse(await readFile(instanceLockPath(dataDir), 'utf8'))).toEqual({
      pid: secondRecord.pid,
      startedAt: secondRecord.startedAt,
    });

    second.child.kill('SIGTERM');
    expect(await waitForExit(second, 'replacement daemon stop')).toEqual({ code: 0, signal: null });
    expect(await pathExists(instanceRecordPath(dataDir))).toBe(false);
    expect(await pathExists(instanceLockPath(dataDir))).toBe(false);
    expect(await pathExists(join(dataDir, 'runtime', 'daemon.sock'))).toBe(false);
  });

  test('authenticated runtime.shutdown exits with code 0 and removes the instance record', async () => {
    const dataDir = await makeDataDir();
    const endpointPath = join(dataDir, 'runtime', 'daemon.sock');
    const process = spawnDaemon({
      OPHINION_DATA_DIR: dataDir,
      OPHINION_DAEMON_ENDPOINT: endpointPath,
    });
    await waitForRecord(dataDir, process);
    const token = (await readFile(join(dataDir, 'runtime', 'token'), 'utf8')).trim();
    const response = await requestGracefulShutdown(endpointPath, token);
    expect(response).toEqual({
      type: 'runtime.shutdown.response',
      payload: { requestId: 'process-shutdown', shuttingDown: true },
    });
    expect(await waitForExit(process, 'daemon shutdown request exit', 7000)).toEqual({
      code: 0,
      signal: null,
    });
    expect(await pathExists(instanceRecordPath(dataDir))).toBe(false);
    expect(await pathExists(instanceLockPath(dataDir))).toBe(false);
    expect(await pathExists(endpointPath)).toBe(false);
  });
});
