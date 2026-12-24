import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDaemonRuntime, type DaemonRuntime } from './composition.js';
import type { RuntimeAddress } from './server.js';

export interface DaemonMainConfig {
  dataDir: string;
  host: string;
  port: number;
  token?: string;
  allowedOrigins?: readonly string[];
}

export interface StartedDaemon {
  runtime: DaemonRuntime;
  address: RuntimeAddress;
  stop: () => Promise<void>;
}

/** Reads daemon process configuration from the environment with local defaults. */
export function parseDaemonMainConfig(env: NodeJS.ProcessEnv = process.env): DaemonMainConfig {
  const rawDataDir = env.OPHINION_DATA_DIR?.trim();
  const dataDir = resolve(
    rawDataDir !== undefined && rawDataDir.length > 0 ? rawDataDir : join(homedir(), '.ophinion'),
  );
  const host = env.OPHINION_DAEMON_HOST?.trim() || '127.0.0.1';
  const rawPort = env.OPHINION_DAEMON_PORT?.trim();
  let port = 0;
  if (rawPort !== undefined && rawPort.length > 0) {
    port = Number(rawPort);
    if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
      throw new RangeError('OPHINION_DAEMON_PORT must be an integer in [0, 65535]');
    }
  }
  const rawToken = env.OPHINION_DAEMON_TOKEN?.trim();
  const rawOrigins = env.OPHINION_DAEMON_ORIGINS;
  const parsedOrigins = rawOrigins
    ?.split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
  const allowedOrigins =
    parsedOrigins !== undefined && parsedOrigins.length > 0 ? parsedOrigins : undefined;
  return {
    dataDir,
    host,
    port,
    ...(rawToken !== undefined && rawToken.length > 0 ? { token: rawToken } : {}),
    ...(allowedOrigins !== undefined ? { allowedOrigins } : {}),
  };
}

export async function startDaemon(env: NodeJS.ProcessEnv = process.env): Promise<StartedDaemon> {
  const config = parseDaemonMainConfig(env);
  const runtime = await createDaemonRuntime({
    dataDir: config.dataDir,
    host: config.host,
    port: config.port,
    ...(config.token !== undefined ? { token: config.token } : {}),
    ...(config.allowedOrigins !== undefined ? { allowedOrigins: config.allowedOrigins } : {}),
  });
  try {
    const address = await runtime.start();
    return { runtime, address, stop: () => runtime.stop() };
  } catch (error) {
    await runtime.stop();
    throw error;
  }
}

/** Starts the daemon, logs its address, and resolves after a graceful SIGINT/SIGTERM stop. */
export async function runDaemonMain(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const started = await startDaemon(env);
  let resolveDone!: () => void;
  const promise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  let stopping = false;
  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
    void started.stop().then(
      () => resolveDone(),
      (error: unknown) => {
        console.error(
          '[ophinion/daemon] shutdown failed:',
          error instanceof Error ? error.message : 'unknown error',
        );
        resolveDone();
      },
    );
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  console.log(`[ophinion/daemon] listening on ${started.address.url}`);
  await promise;
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return resolve(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  runDaemonMain().catch((error: unknown) => {
    console.error(
      '[ophinion/daemon] failed to start:',
      error instanceof Error ? error.message : 'unknown error',
    );
    process.exitCode = 1;
  });
}
