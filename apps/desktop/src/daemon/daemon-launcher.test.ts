import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DESKTOP_PROTOCOL_VERSION } from '../bridge-protocol.js';
import {
  buildDaemonLaunchInvocation,
  createDaemonLogCapture,
  daemonInstanceRecordPath,
  daemonLogPath,
  DaemonLaunchError,
  resolveBundledDaemonPaths,
  resolveDesktopDaemonEndpoint,
  startBundledDaemon,
  type BundledDaemon,
} from './daemon-launcher.js';
import { requestDaemonShutdown } from './daemon-control.js';
import {
  builtDaemonEntryPath,
  createTempDataDir,
  forceKillHandles,
  pathExists,
  removeTempDataDir,
  startTestDaemon,
  waitForCondition,
} from './daemon-test-fixtures.js';

const handles: BundledDaemon[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await forceKillHandles(handles.splice(0));
  await Promise.all(dirs.splice(0).map((dir) => removeTempDataDir(dir)));
});

describe('daemon launch arguments', () => {
  it('builds development Electron-as-Node invocation with desktop environment', () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      OPHINION_DATA_DIR: '/old',
      OPHINION_DAEMON_HOST: '0.0.0.0',
      OPHINION_DAEMON_PORT: '4317',
      OPHINION_DAEMON_TOKEN: 'inherited-token',
      OPHINION_DAEMON_ORIGINS: 'http://example.test',
    };
    const invocation = buildDaemonLaunchInvocation({
      execPath: '/opt/electron/electron',
      isPackaged: false,
      runnerPath: null,
      entryPath: '/repo/packages/daemon/dist/runtime/main.js',
      dataDir: '/home/user/.ophinion',
      endpointPath: '/home/user/.ophinion/runtime/daemon.sock',
      baseEnv,
    });

    expect(invocation.command).toBe('/opt/electron/electron');
    expect(invocation.args).toEqual(['/repo/packages/daemon/dist/runtime/main.js']);
    expect(invocation.env).toMatchObject({
      PATH: '/usr/bin',
      ELECTRON_RUN_AS_NODE: '1',
      OPHINION_DATA_DIR: '/home/user/.ophinion',
      OPHINION_DAEMON_ENDPOINT: '/home/user/.ophinion/runtime/daemon.sock',
      OPHINION_DAEMON_DESKTOP_MANAGED: '1',
      OPHINION_DAEMON_ORIGINS: 'http://example.test',
    });
    expect('OPHINION_DAEMON_HOST' in invocation.env).toBe(false);
    expect('OPHINION_DAEMON_PORT' in invocation.env).toBe(false);
    expect('OPHINION_DAEMON_TOKEN' in invocation.env).toBe(false);
    expect(baseEnv.OPHINION_DAEMON_HOST).toBe('0.0.0.0');
  });

  it('builds packaged invocation through the unpacked entrypoint runner', () => {
    const invocation = buildDaemonLaunchInvocation({
      execPath: '/app/Ophinion',
      isPackaged: true,
      runnerPath: '/app/resources/app.asar.unpacked/dist/daemon/node-entrypoint-runner.cjs',
      entryPath: '/app/resources/app.asar/dist/daemon/main.mjs',
      dataDir: '/data',
      endpointPath: '\\\\.\\pipe\\ophinion-test',
      baseEnv: {},
    });
    expect(invocation.command).toBe('/app/Ophinion');
    expect(invocation.args).toEqual([
      '--disable-warning=DEP0040',
      '/app/resources/app.asar.unpacked/dist/daemon/node-entrypoint-runner.cjs',
      'node-script',
      '/app/resources/app.asar/dist/daemon/main.mjs',
    ]);
    expect(invocation.env.ELECTRON_RUN_AS_NODE).toBe('1');
  });

  it('requires the unpacked runner for packaged launches', () => {
    expect(() =>
      buildDaemonLaunchInvocation({
        execPath: '/app/Ophinion',
        isPackaged: true,
        runnerPath: null,
        entryPath: '/app/resources/app.asar/dist/daemon/main.mjs',
        dataDir: '/data',
        endpointPath: '/data/runtime/daemon.sock',
        baseEnv: {},
      }),
    ).toThrow('Packaged node entrypoint runner is required');
  });

  it('resolves dev and packaged daemon paths', () => {
    expect(
      resolveBundledDaemonPaths({
        isPackaged: false,
        resourcesPath: '/unused',
        appPath: '/unused/app.asar',
        desktopDistDir: '/repo/apps/desktop/dist',
      }),
    ).toEqual({
      entryPath: '/repo/packages/daemon/dist/runtime/main.js',
      runnerPath: null,
    });
    expect(
      resolveBundledDaemonPaths({
        isPackaged: true,
        resourcesPath: '/app/resources',
        appPath: '/app/resources/app.asar',
        desktopDistDir: '/unused',
      }),
    ).toEqual({
      entryPath: '/app/resources/app.asar/dist/daemon/main.mjs',
      runnerPath: '/app/resources/app.asar.unpacked/dist/daemon/node-entrypoint-runner.cjs',
    });
  });
});

describe('desktop endpoint resolution', () => {
  it('uses the runtime socket path when it fits the platform limit', async () => {
    const endpoint = await resolveDesktopDaemonEndpoint('/data/ophinion', {
      platform: 'linux',
      realpath: async (path) => path,
    });
    expect(endpoint).toEqual({ kind: 'unix', path: '/data/ophinion/runtime/daemon.sock' });
  });

  it('falls back to a hash-keyed directory for long Unix socket paths', async () => {
    const longDataDir = `/very/long/${'segment/'.repeat(12)}data`;
    const endpoint = await resolveDesktopDaemonEndpoint(longDataDir, {
      platform: 'linux',
      tmpDir: '/tmp',
      realpath: async (path) => path,
    });
    expect(endpoint.kind).toBe('unix');
    expect(endpoint.path).toMatch(/^\/tmp\/ophinion-runtime-[0-9a-f]{16}\/daemon\.sock$/u);
    const same = await resolveDesktopDaemonEndpoint(longDataDir, {
      platform: 'linux',
      tmpDir: '/tmp',
      realpath: async (path) => path,
    });
    expect(same.path).toBe(endpoint.path);
    const other = await resolveDesktopDaemonEndpoint(`${longDataDir}-other`, {
      platform: 'linux',
      tmpDir: '/tmp',
      realpath: async (path) => path,
    });
    expect(other.path).not.toBe(endpoint.path);
  });

  it('uses a hash-keyed named pipe on Windows', async () => {
    const endpoint = await resolveDesktopDaemonEndpoint('C:\\Users\\test\\.ophinion', {
      platform: 'win32',
      realpath: async (path) => path,
    });
    expect(endpoint.kind).toBe('pipe');
    expect(endpoint.path).toMatch(/^\\\\\.\\pipe\\ophinion-[0-9a-f]{16}$/u);
  });
});

describe('daemon log capture', () => {
  it('writes bounded logs and redacts the runtime token', async () => {
    const dir = await createTempDataDir();
    dirs.push(dir);
    const tokenPath = join(dir, 'runtime', 'token');
    const logPath = join(dir, 'daemon.log');
    await mkdir(join(dir, 'runtime'), { recursive: true });
    await writeFile(tokenPath, 'super-secret-runtime-token-value\n', 'utf8');

    const capture = createDaemonLogCapture({ logPath, tokenPath, maxBytes: 64 });
    capture.write('daemon started token=super-secret-runtime-token-value\n');
    capture.write('second line with super-secret-runtime-token-value\n');
    await capture.flush();

    const content = await readFile(logPath, 'utf8');
    expect(content).not.toContain('super-secret-runtime-token-value');
    expect(content).toContain('[redacted]');
    expect(Buffer.byteLength(content, 'utf8')).toBeLessThanOrEqual(64);
  });

  it('rotates one bounded copy instead of growing without limit', async () => {
    const dir = await createTempDataDir();
    dirs.push(dir);
    const logPath = join(dir, 'daemon.log');
    const capture = createDaemonLogCapture({ logPath, maxBytes: 32 });
    capture.write('a'.repeat(24));
    capture.write('b'.repeat(24));
    await capture.flush();

    const current = await readFile(logPath, 'utf8');
    const rotated = await readFile(`${logPath}.1`, 'utf8');
    expect(current).toBe('b'.repeat(24));
    expect(rotated).toBe('a'.repeat(24));
  });
});

describe('bundled daemon process readiness', () => {
  it('starts the built daemon, matches pid and startedAt, and stops through shutdown', async () => {
    const dataDir = await createTempDataDir();
    dirs.push(dataDir);
    const daemon = await startTestDaemon(dataDir);
    handles.push(daemon.handle);

    expect(daemon.handle.record.pid).toBe(daemon.handle.pid);
    expect(daemon.handle.identity).toEqual({
      pid: daemon.handle.record.pid,
      startedAt: daemon.handle.record.startedAt,
    });
    expect(daemon.handle.record).toMatchObject({
      desktopManaged: true,
      protocolVersion: DESKTOP_PROTOCOL_VERSION,
      endpoint: daemon.endpoint,
    });
    expect(daemon.handle.endpoint).toEqual(daemon.endpoint);
    const storedRecord = JSON.parse(await readFile(daemonInstanceRecordPath(dataDir), 'utf8'));
    expect(storedRecord).toMatchObject({
      pid: daemon.handle.pid,
      startedAt: daemon.handle.record.startedAt,
      desktopManaged: true,
    });

    const token = await daemon.readToken();
    const rejected = await requestDaemonShutdown({
      endpoint: daemon.endpoint,
      token: 'wrong-runtime-token',
    }).catch((caught: unknown) => caught);
    expect(rejected).toBeInstanceOf(Error);
    expect((rejected as Error).message).not.toContain('wrong-runtime-token');
    expect(daemon.handle.hasExited()).toBe(false);
    await requestDaemonShutdown({ endpoint: daemon.endpoint, token });
    expect(await daemon.handle.waitForExit(7_000)).toBe(true);
    expect(daemon.handle.hasExited()).toBe(true);

    await waitForCondition(async () => !(await pathExists(daemonInstanceRecordPath(dataDir))));
    await waitForCondition(async () => {
      if (!(await pathExists(daemonLogPath(dataDir)))) return false;
      return (await readFile(daemonLogPath(dataDir), 'utf8')).includes('[ophinion/daemon]');
    });
    const log = await readFile(daemonLogPath(dataDir), 'utf8');
    expect(log).not.toContain(token);
  }, 20_000);

  it('terminates and reaps the child when it exits before readiness', async () => {
    const dataDir = await createTempDataDir();
    dirs.push(dataDir);
    const entry = join(dataDir, 'early-exit.mjs');
    await writeFile(entry, 'process.exit(3);\n', 'utf8');
    const endpoint = await resolveDesktopDaemonEndpoint(dataDir);
    const invocation = buildDaemonLaunchInvocation({
      execPath: process.execPath,
      isPackaged: false,
      runnerPath: null,
      entryPath: entry,
      dataDir,
      endpointPath: endpoint.path,
      baseEnv: {},
    });

    const error = await startBundledDaemon({
      dataDir,
      endpointPath: endpoint.path,
      invocation,
      logPath: daemonLogPath(dataDir),
      tokenPath: join(dataDir, 'runtime', 'token'),
      readinessTimeoutMs: 2_000,
      pollIntervalMs: 10,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(DaemonLaunchError);
    expect((error as DaemonLaunchError).code).toBe('exited');
    expect((error as DaemonLaunchError).safeReason).not.toMatch(/token|secret/iu);
  });

  it('terminates and reaps the child when the published endpoint rejects authentication', async () => {
    const dataDir = await createTempDataDir();
    dirs.push(dataDir);
    const endpoint = await resolveDesktopDaemonEndpoint(dataDir);
    const pidFile = join(dataDir, 'child.pid');
    const entry = join(dataDir, 'fake-ready.mjs');
    await writeFile(
      entry,
      `import { mkdirSync, writeFileSync } from 'node:fs';\nimport { join } from 'node:path';\nconst dataDir = ${JSON.stringify(
        dataDir,
      )};\nconst runtimeDir = join(dataDir, 'runtime');\nmkdirSync(runtimeDir, { recursive: true, mode: 0o700 });\nwriteFileSync(${JSON.stringify(
        pidFile,
      )}, String(process.pid));\nwriteFileSync(join(runtimeDir, 'token'), 'readiness-token-value-0123456789abcdef', { mode: 0o600 });\nwriteFileSync(join(runtimeDir, 'instance.json'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), endpoint: { kind: 'unix', path: ${JSON.stringify(
        endpoint.path,
      )} }, protocolVersion: ${DESKTOP_PROTOCOL_VERSION}, serverVersion: '0.0.0', desktopManaged: true }), { mode: 0o600 });\nsetInterval(() => {}, 1000);\n`,
      'utf8',
    );
    const invocation = buildDaemonLaunchInvocation({
      execPath: process.execPath,
      isPackaged: false,
      runnerPath: null,
      entryPath: entry,
      dataDir,
      endpointPath: endpoint.path,
      baseEnv: {},
    });

    const error = await startBundledDaemon({
      dataDir,
      endpointPath: endpoint.path,
      invocation,
      logPath: daemonLogPath(dataDir),
      tokenPath: join(dataDir, 'runtime', 'token'),
      readinessTimeoutMs: 2_000,
      pollIntervalMs: 10,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(DaemonLaunchError);
    expect((error as DaemonLaunchError).code).toBe('not_ready');
    expect((error as DaemonLaunchError).safeReason).not.toContain('readiness-token-value');
    const pid = Number(await readFile(pidFile, 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
  }, 10_000);

  it.skipIf(process.platform === 'win32')(
    'refuses a readiness welcome that reports the retired v2 protocol',
    async () => {
      const dataDir = await createTempDataDir();
      dirs.push(dataDir);
      const endpoint = await resolveDesktopDaemonEndpoint(dataDir);
      const pidFile = join(dataDir, 'child.pid');
      const entry = join(dataDir, 'legacy-welcome.mjs');
      const wsWrapper = new URL('../../node_modules/ws/wrapper.mjs', import.meta.url).href;
      await writeFile(
        entry,
        `import { mkdirSync, writeFileSync } from 'node:fs';\nimport { createServer } from 'node:http';\nimport { join } from 'node:path';\nimport { WebSocketServer } from ${JSON.stringify(
          wsWrapper,
        )};\nconst dataDir = ${JSON.stringify(
          dataDir,
        )};\nconst runtimeDir = join(dataDir, 'runtime');\nmkdirSync(runtimeDir, { recursive: true, mode: 0o700 });\nwriteFileSync(${JSON.stringify(
          pidFile,
        )}, String(process.pid));\nwriteFileSync(join(runtimeDir, 'token'), 'readiness-token-value-0123456789abcdef', { mode: 0o600 });\nwriteFileSync(join(runtimeDir, 'instance.json'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), endpoint: { kind: 'unix', path: ${JSON.stringify(
          endpoint.path,
        )} }, protocolVersion: ${DESKTOP_PROTOCOL_VERSION}, serverVersion: '0.0.0', desktopManaged: true }), { mode: 0o600 });\nconst server = createServer();\nconst wss = new WebSocketServer({ noServer: true });\nserver.on('upgrade', (request, socket, head) => wss.handleUpgrade(request, socket, head, (ws) => {\n  ws.on('message', (data) => {\n    let parsed;\n    try { parsed = JSON.parse(String(data)); } catch { return; }\n    if (!parsed || parsed.type !== 'runtime.hello' || typeof parsed.requestId !== 'string') return;\n    ws.send(JSON.stringify({ type: 'runtime.welcome', payload: { requestId: parsed.requestId, protocolVersion: ${DESKTOP_PROTOCOL_VERSION - 1}, serverVersion: '0.0.0', connectionId: 'legacy-ready' } }));\n  });\n}));\nserver.listen(${JSON.stringify(
          endpoint.path,
        )});\nsetInterval(() => {}, 1000);\n`,
        'utf8',
      );
      const invocation = buildDaemonLaunchInvocation({
        execPath: process.execPath,
        isPackaged: false,
        runnerPath: null,
        entryPath: entry,
        dataDir,
        endpointPath: endpoint.path,
        baseEnv: {},
      });

      const error = await startBundledDaemon({
        dataDir,
        endpointPath: endpoint.path,
        invocation,
        logPath: daemonLogPath(dataDir),
        tokenPath: join(dataDir, 'runtime', 'token'),
        readinessTimeoutMs: 2_000,
        pollIntervalMs: 10,
      }).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(DaemonLaunchError);
      expect((error as DaemonLaunchError).code).toBe('not_ready');
      expect((error as DaemonLaunchError).safeReason).toContain('authenticated connections');
      const pid = Number(await readFile(pidFile, 'utf8'));
      expect(() => process.kill(pid, 0)).toThrow();
    },
    10_000,
  );

  it('ignores a stale instance record with an old startedAt and reaps on timeout', async () => {
    const dataDir = await createTempDataDir();
    dirs.push(dataDir);
    const endpoint = await resolveDesktopDaemonEndpoint(dataDir);
    const pidFile = join(dataDir, 'child.pid');
    const entry = join(dataDir, 'stale-record.mjs');
    await writeFile(
      entry,
      `import { mkdirSync, writeFileSync } from 'node:fs';\nimport { join } from 'node:path';\nconst dataDir = ${JSON.stringify(
        dataDir,
      )};\nconst runtimeDir = join(dataDir, 'runtime');\nmkdirSync(runtimeDir, { recursive: true, mode: 0o700 });\nwriteFileSync(${JSON.stringify(
        pidFile,
      )}, String(process.pid));\nwriteFileSync(join(runtimeDir, 'token'), 'stale-record-token-0123456789abcdef', { mode: 0o600 });\nwriteFileSync(join(runtimeDir, 'instance.json'), JSON.stringify({ pid: process.pid, startedAt: '2000-01-01T00:00:00.000Z', endpoint: { kind: 'unix', path: ${JSON.stringify(
        endpoint.path,
      )} }, protocolVersion: ${DESKTOP_PROTOCOL_VERSION}, serverVersion: '0.0.0', desktopManaged: true }), { mode: 0o600 });\nsetInterval(() => {}, 1000);\n`,
      'utf8',
    );
    const invocation = buildDaemonLaunchInvocation({
      execPath: process.execPath,
      isPackaged: false,
      runnerPath: null,
      entryPath: entry,
      dataDir,
      endpointPath: endpoint.path,
      baseEnv: {},
    });

    const error = await startBundledDaemon({
      dataDir,
      endpointPath: endpoint.path,
      invocation,
      logPath: daemonLogPath(dataDir),
      tokenPath: join(dataDir, 'runtime', 'token'),
      readinessTimeoutMs: 200,
      pollIntervalMs: 20,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(DaemonLaunchError);
    expect((error as DaemonLaunchError).code).toBe('timeout');
    const pid = Number(await readFile(pidFile, 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
  }, 10_000);

  it('terminates and reaps the child when readiness times out', async () => {
    const dataDir = await createTempDataDir();
    dirs.push(dataDir);
    const pidFile = join(dataDir, 'child.pid');
    const entry = join(dataDir, 'never-ready.mjs');
    await writeFile(
      entry,
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(
        pidFile,
      )}, String(process.pid));\nsetInterval(() => {}, 1000);\n`,
      'utf8',
    );
    const endpoint = await resolveDesktopDaemonEndpoint(dataDir);
    const invocation = buildDaemonLaunchInvocation({
      execPath: process.execPath,
      isPackaged: false,
      runnerPath: null,
      entryPath: entry,
      dataDir,
      endpointPath: endpoint.path,
      baseEnv: {},
    });

    const error = await startBundledDaemon({
      dataDir,
      endpointPath: endpoint.path,
      invocation,
      logPath: daemonLogPath(dataDir),
      tokenPath: join(dataDir, 'runtime', 'token'),
      readinessTimeoutMs: 250,
      pollIntervalMs: 20,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(DaemonLaunchError);
    expect((error as DaemonLaunchError).code).toBe('timeout');
    const pid = Number(await readFile(pidFile, 'utf8'));
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  }, 10_000);

  it('cancels a pending readiness wait, kills and reaps the child', async () => {
    const dataDir = await createTempDataDir();
    dirs.push(dataDir);
    const pidFile = join(dataDir, 'child.pid');
    const entry = join(dataDir, 'cancelled-ready.mjs');
    await writeFile(
      entry,
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(
        pidFile,
      )}, String(process.pid));\nsetInterval(() => {}, 1000);\n`,
      'utf8',
    );
    const endpoint = await resolveDesktopDaemonEndpoint(dataDir);
    const invocation = buildDaemonLaunchInvocation({
      execPath: process.execPath,
      isPackaged: false,
      runnerPath: null,
      entryPath: entry,
      dataDir,
      endpointPath: endpoint.path,
      baseEnv: {},
    });
    const controller = new AbortController();
    const starting = startBundledDaemon({
      dataDir,
      endpointPath: endpoint.path,
      invocation,
      logPath: daemonLogPath(dataDir),
      tokenPath: join(dataDir, 'runtime', 'token'),
      readinessTimeoutMs: 5_000,
      pollIntervalMs: 20,
      signal: controller.signal,
    }).catch((caught: unknown) => caught);

    await waitForCondition(async () => await pathExists(pidFile), 2_000, 10);
    controller.abort();
    const error = await starting;
    expect(error).toBeInstanceOf(DaemonLaunchError);
    expect((error as DaemonLaunchError).code).toBe('cancelled');
    const pid = Number(await readFile(pidFile, 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
  }, 10_000);

  it('keeps the built daemon entry present for integration fixtures', async () => {
    await expect(pathExists(builtDaemonEntryPath())).resolves.toBe(true);
  });
});
