import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DesktopEndpoint } from '../bridge-protocol.js';
import {
  buildDaemonLaunchInvocation,
  daemonLogPath,
  daemonTokenPath,
  resolveDesktopDaemonEndpoint,
  startBundledDaemon,
  type BundledDaemon,
} from './daemon-launcher.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../../..');

export function builtDaemonEntryPath(): string {
  return join(REPO_ROOT, 'packages', 'daemon', 'dist', 'runtime', 'main.js');
}

export async function createTempDataDir(prefix = 'ophinion-desktop-daemon-'): Promise<string> {
  return await mkdtemp(join(tmpdir(), prefix));
}

export async function removeTempDataDir(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('OPHINION_')) env[key] = value;
  }
  return env;
}

export interface StartTestDaemonOptions {
  readonly entryPath?: string;
  readonly readinessTimeoutMs?: number;
  readonly pollIntervalMs?: number;
}

export interface TestDaemon {
  readonly dataDir: string;
  readonly endpoint: DesktopEndpoint;
  readonly handle: BundledDaemon;
  readToken(): Promise<string>;
}

export async function startTestDaemon(
  dataDir: string,
  options: StartTestDaemonOptions = {},
): Promise<TestDaemon> {
  const endpoint = await resolveDesktopDaemonEndpoint(dataDir);
  const invocation = buildDaemonLaunchInvocation({
    execPath: process.execPath,
    isPackaged: false,
    runnerPath: null,
    entryPath: options.entryPath ?? builtDaemonEntryPath(),
    dataDir,
    endpointPath: endpoint.path,
    baseEnv: cleanEnv(),
  });
  const handle = await startBundledDaemon({
    dataDir,
    endpointPath: endpoint.path,
    invocation,
    logPath: daemonLogPath(dataDir),
    tokenPath: daemonTokenPath(dataDir),
    ...(options.readinessTimeoutMs !== undefined
      ? { readinessTimeoutMs: options.readinessTimeoutMs }
      : {}),
    ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
  });
  return {
    dataDir,
    endpoint,
    handle,
    async readToken() {
      return (await readFile(daemonTokenPath(dataDir), 'utf8')).trim();
    },
  };
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 5_000,
  intervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) throw new Error('Timed out waiting for condition');
    const { promise, resolve: resolveDelay } = Promise.withResolvers<void>();
    const timer = setTimeout(resolveDelay, intervalMs);
    timer.unref?.();
    await promise;
  }
}

export async function forceKillHandles(handles: Iterable<BundledDaemon>): Promise<void> {
  for (const handle of handles) {
    if (handle.hasExited()) continue;
    handle.kill('SIGKILL');
    await handle.waitForExit(3_000);
  }
}
