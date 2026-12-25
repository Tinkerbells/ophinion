import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(desktopRoot, '../..');
const devPort = process.env.OPHINION_DESKTOP_DEV_PORT?.trim() || '8082';
const devUrl = process.env.OPHINION_DEV_SERVER_URL?.trim() || `http://localhost:${devPort}`;
const pnpmCommand = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
const require = createRequire(import.meta.url);

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', ...options });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0 || signal !== null) resolve();
      else reject(new Error(`${command} exited with code ${code ?? 'unknown'}`));
    });
  });
}

async function isReachable(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
    await response.body?.cancel().catch(() => undefined);
    return response.status < 500;
  } catch {
    return false;
  }
}

async function waitForDevServer(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isReachable(url)) return true;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return false;
}

async function buildDesktop() {
  await run(process.execPath, [path.join(desktopRoot, 'esbuild.config.mjs')], { cwd: desktopRoot });
  await run(
    process.execPath,
    [require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.preload.json'],
    {
      cwd: desktopRoot,
    },
  );
}

async function main() {
  await buildDesktop();

  let webServer = null;
  if (!(await isReachable(devUrl))) {
    webServer = spawn(
      pnpmCommand,
      ['--filter', '@ophinion/app', 'run', 'web', '--', '--port', devPort],
      {
        cwd: repoRoot,
        env: { ...process.env, EXPO_NO_TELEMETRY: '1' },
        stdio: 'inherit',
      },
    );
    webServer.once('error', (error) => {
      console.error('[desktop/dev] failed to start web dev server', error);
    });
    if (!(await waitForDevServer(devUrl, 120_000))) {
      webServer.kill('SIGTERM');
      throw new Error(`Web development server did not become reachable at ${devUrl}`);
    }
  }

  const electronPath = require('electron');
  const electron = spawn(electronPath, [desktopRoot], {
    cwd: repoRoot,
    env: { ...process.env, OPHINION_DEV_SERVER_URL: devUrl },
    stdio: 'inherit',
  });

  const stop = () => {
    if (webServer && !webServer.killed) webServer.kill('SIGTERM');
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  electron.once('exit', (code, signal) => {
    stop();
    process.exitCode = signal ? 0 : (code ?? 1);
  });
}

main().catch((error) => {
  console.error('[desktop/dev]', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
