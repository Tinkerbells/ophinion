import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDaemonRuntime, type DaemonRuntime } from './composition.js';
import type { RuntimeAddress } from './server.js';

export interface DaemonMainConfig {
  dataDir: string;
  host: string;
  port: number;
  endpoint?: string;
  tcp?: boolean;
  desktopManaged?: boolean;
  token?: string;
  allowedOrigins?: readonly string[];
}

export interface StartedDaemon {
  runtime: DaemonRuntime;
  address: RuntimeAddress;
  stop: () => Promise<void>;
}

function parseDaemonPort(rawPort: string | undefined): number {
  if (rawPort === undefined || rawPort.length === 0) return 0;
  const port = Number(rawPort);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
    throw new RangeError('OPHINION_DAEMON_PORT must be an integer in [0, 65535]');
  }
  return port;
}

function parseAllowedOrigins(rawOrigins: string | undefined): readonly string[] | undefined {
  const parsed = rawOrigins
    ?.split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
  return parsed !== undefined && parsed.length > 0 ? parsed : undefined;
}

function trimmedEnvValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

/** Reads daemon process configuration from the environment with local defaults. */
export function parseDaemonMainConfig(env: NodeJS.ProcessEnv = process.env): DaemonMainConfig {
  const dataDir = resolve(trimmedEnvValue(env.OPHINION_DATA_DIR) ?? join(homedir(), '.ophinion'));
  const host = trimmedEnvValue(env.OPHINION_DAEMON_HOST) ?? '127.0.0.1';
  const port = parseDaemonPort(trimmedEnvValue(env.OPHINION_DAEMON_PORT));
  const endpoint = trimmedEnvValue(env.OPHINION_DAEMON_ENDPOINT);
  const tcpExplicit =
    trimmedEnvValue(env.OPHINION_DAEMON_HOST) !== undefined ||
    trimmedEnvValue(env.OPHINION_DAEMON_PORT) !== undefined;
  const tcp = endpoint === undefined ? undefined : tcpExplicit;
  const desktopManaged = trimmedEnvValue(env.OPHINION_DAEMON_DESKTOP_MANAGED) === '1';
  const token = trimmedEnvValue(env.OPHINION_DAEMON_TOKEN);
  const allowedOrigins = parseAllowedOrigins(env.OPHINION_DAEMON_ORIGINS);
  return {
    dataDir,
    host,
    port,
    ...(endpoint !== undefined ? { endpoint } : {}),
    ...(tcp !== undefined ? { tcp } : {}),
    ...(desktopManaged ? { desktopManaged: true } : {}),
    ...(token !== undefined ? { token } : {}),
    ...(allowedOrigins !== undefined ? { allowedOrigins } : {}),
  };
}

export async function startDaemon(env: NodeJS.ProcessEnv = process.env): Promise<StartedDaemon> {
  const config = parseDaemonMainConfig(env);
  const runtime = await createDaemonRuntime({
    dataDir: config.dataDir,
    host: config.host,
    port: config.port,
    ...(config.endpoint !== undefined ? { endpoint: config.endpoint } : {}),
    ...(config.tcp !== undefined ? { tcp: config.tcp } : {}),
    ...(config.desktopManaged !== undefined ? { desktopManaged: config.desktopManaged } : {}),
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

/** Starts the daemon, logs its address, and resolves after a graceful stop (signal or shutdown request). */
export async function runDaemonMain(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const started = await startDaemon(env);
  let stopping = false;
  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
    void started.stop().catch((error: unknown) => {
      console.error(
        '[ophinion/daemon] shutdown failed:',
        error instanceof Error ? error.message : 'unknown error',
      );
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  const endpoint = started.address.endpoint;
  console.log(
    `[ophinion/daemon] listening on ${started.address.url}${
      endpoint !== undefined ? ` (${endpoint.kind}: ${endpoint.path})` : ''
    }`,
  );
  await started.runtime.whenStopped();
  process.off('SIGINT', shutdown);
  process.off('SIGTERM', shutdown);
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
