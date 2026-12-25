/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef,
 * packages/desktop/src/main.ts (window security defaults, navigation guards, single instance,
 * app lifecycle and menu structure).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, ipcMain, nativeTheme, net, protocol, screen, shell } from 'electron';
import { dark, light } from '@ophinion/ui/tokens';
import {
  APP_ORIGIN,
  APP_PRIVILEGED_SCHEME,
  APP_SCHEME,
  createAppProtocolHandler,
} from './app-scheme.js';
import {
  DESKTOP_BRIDGE_EVENT_CHANNEL,
  DESKTOP_BRIDGE_INVOKE_CHANNEL,
  type DesktopBridgeEvent,
} from './bridge-protocol.js';
import { createDesktopConnectionProvider } from './connection.js';
import { stopExternalDaemonInstance, stopOwnedDaemonProcess } from './daemon/daemon-control.js';
import {
  buildDaemonLaunchInvocation,
  daemonLogPath,
  daemonTokenPath,
  readDaemonInstanceRecord,
  resolveBundledDaemonPaths,
  resolveDesktopDaemonEndpoint,
  startBundledDaemon,
} from './daemon/daemon-launcher.js';
import { createDaemonManager, type DaemonManager } from './daemon/daemon-manager.js';
import {
  createDaemonStatusReporter,
  safeDaemonStatusReason,
  type DaemonStatusSink,
} from './daemon/daemon-status-reporter.js';
import {
  createQuitLifecycle,
  registerQuitSignalHandlers,
  type QuitLifecycle,
} from './daemon/quit-lifecycle.js';
import { createDesktopIpcRegistry, type DesktopIpcRegistry } from './desktop-ipc.js';
import { createDesktopStatusStore, type DesktopStatusStore } from './desktop-status.js';
import { installApplicationMenu } from './menu.js';
import {
  resolveAppDistDir,
  resolveDesktopDataDir,
  resolveDevServerUrl,
  resolvePreloadPath,
} from './paths.js';
import { showWindowWhenReady } from './show-when-ready.js';
import {
  decideMainFrameNavigation,
  decideWindowOpen,
  isTrustedIpcSender,
  shouldBlockSubframeNavigation,
} from './url-policy.js';
import {
  decideActivate,
  decideSecondInstance,
  decideWindowAllClosed,
  type WindowSnapshot,
} from './window-lifecycle.js';
import {
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  clampWindowStateToWorkAreas,
  createWindowStateStore,
  resolveWindowBounds,
  type WindowState,
  type WindowStateStore,
  type WorkArea,
} from './window-state.js';

const APP_NAME = 'Ophinion';
const WINDOW_STATE_SAVE_DEBOUNCE_MS = 400;
const LOAD_BUNDLED_EXPORT_ENV = 'OPHINION_DESKTOP_LOAD_BUNDLED';

app.setName(APP_NAME);
protocol.registerSchemesAsPrivileged([APP_PRIVILEGED_SCHEME]);

const isMac = process.platform === 'darwin';
const devServerUrl =
  app.isPackaged || process.env[LOAD_BUNDLED_EXPORT_ENV] === '1'
    ? null
    : resolveDevServerUrl(process.env);
const appOrigin = devServerUrl ?? APP_ORIGIN;
const dataDir = resolveDesktopDataDir(process.env, homedir());

let mainWindow: BrowserWindow | null = null;
let windowCreation: Promise<BrowserWindow> | null = null;
let pendingFocus = false;
let bootstrapComplete = false;
let desktopIpc: DesktopIpcRegistry | null = null;
let statusStore: DesktopStatusStore | null = null;
let daemonManager: DaemonManager | null = null;
let quitLifecycle: QuitLifecycle | null = null;
const connectionProvider = createDesktopConnectionProvider({ dataDir });

function windowSnapshot(win: BrowserWindow | null): WindowSnapshot | null {
  if (!win || win.isDestroyed()) return null;
  return {
    exists: true,
    isMinimized: win.isMinimized(),
    isVisible: win.isVisible(),
  };
}

function focusWindow(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
}

function handleSecondInstance(): void {
  const decision = decideSecondInstance(windowSnapshot(mainWindow));
  if (decision.kind === 'defer') {
    pendingFocus = true;
    if (bootstrapComplete) {
      void ensureMainWindow().catch((error: unknown) => {
        console.error(
          '[desktop] failed to create a window for a second launch',
          error instanceof Error ? error.message : 'unknown error',
        );
      });
    }
    return;
  }
  if (mainWindow) focusWindow(mainWindow);
}

function handleActivate(): void {
  const decision = decideActivate(windowSnapshot(mainWindow));
  if (decision.kind === 'create') {
    void ensureMainWindow().catch((error: unknown) => {
      console.error(
        '[desktop] failed to create a window after activation',
        error instanceof Error ? error.message : 'unknown error',
      );
    });
    return;
  }
  if (mainWindow) focusWindow(mainWindow);
}

function getWorkAreas(): WorkArea[] {
  const primary = screen.getPrimaryDisplay();
  const displays = [
    primary,
    ...screen.getAllDisplays().filter((display) => display.id !== primary.id),
  ];
  return displays.map((display) => ({
    x: display.workArea.x,
    y: display.workArea.y,
    width: display.workArea.width,
    height: display.workArea.height,
  }));
}

function captureWindowState(win: BrowserWindow): WindowState {
  const isMaximized = win.isMaximized();
  const bounds = isMaximized ? win.getNormalBounds() : win.getBounds();
  return {
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    isMaximized,
  };
}

function setupWindowStatePersistence(win: BrowserWindow, store: WindowStateStore): void {
  let saveTimer: NodeJS.Timeout | undefined;
  const persist = (): void => {
    store.save(captureWindowState(win)).catch(() => {
      console.warn('[desktop] failed to persist window state');
    });
  };
  const schedulePersist = (): void => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(persist, WINDOW_STATE_SAVE_DEBOUNCE_MS);
    saveTimer.unref();
  };

  win.on('resize', schedulePersist);
  win.on('move', schedulePersist);
  win.on('maximize', schedulePersist);
  win.on('unmaximize', schedulePersist);
  win.on('close', () => {
    clearTimeout(saveTimer);
    try {
      store.saveSync(captureWindowState(win));
    } catch {
      console.warn('[desktop] failed to persist window state on close');
    }
  });
}

function openValidatedExternalLink(url: string): void {
  void shell.openExternal(url).catch(() => {
    console.warn('[desktop] failed to open external link');
  });
}

function setupNavigationPolicy(win: BrowserWindow): void {
  const guardMainFrame = (event: { preventDefault(): void; url: string }): void => {
    const decision = decideMainFrameNavigation(event.url, appOrigin);
    if (decision.allow) return;
    event.preventDefault();
    if (decision.openExternal) openValidatedExternalLink(decision.openExternal);
  };

  win.webContents.on('will-navigate', guardMainFrame);
  win.webContents.on('will-redirect', guardMainFrame);
  win.webContents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame) return;
    if (shouldBlockSubframeNavigation(event.url)) event.preventDefault();
  });
  win.webContents.setWindowOpenHandler((details) => {
    const decision = decideWindowOpen(details.url);
    if (decision.openExternal) openValidatedExternalLink(decision.openExternal);
    return { action: 'deny' };
  });
  win.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
}

function resolveWindowIconPath(): string | null {
  if (app.isPackaged) {
    const packaged = [process.platform === 'win32' ? 'icon.ico' : 'icon.png', 'icon.png'].map(
      (name) => path.join(process.resourcesPath, name),
    );
    return packaged.find((candidate) => existsSync(candidate)) ?? null;
  }
  const development = path.resolve(__dirname, '../assets/icon.png');
  return existsSync(development) ? development : null;
}

function themeBackgroundColor(): string {
  return nativeTheme.shouldUseDarkColors ? dark.surface0 : light.surface0;
}

async function createMainWindow(): Promise<BrowserWindow> {
  const store = createWindowStateStore({ userDataPath: app.getPath('userData') });
  const saved = await store.load();
  const restored = clampWindowStateToWorkAreas(
    saved ?? {
      width: DEFAULT_WINDOW_WIDTH,
      height: DEFAULT_WINDOW_HEIGHT,
      isMaximized: false,
    },
    getWorkAreas(),
  );
  const iconPath = resolveWindowIconPath();

  const win = new BrowserWindow({
    title: APP_NAME,
    ...resolveWindowBounds(restored),
    show: false,
    backgroundColor: themeBackgroundColor(),
    ...(iconPath ? { icon: iconPath } : {}),
    webPreferences: {
      preload: resolvePreloadPath(__dirname),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
    },
  });
  mainWindow = win;
  if (restored?.isMaximized) win.maximize();

  const registration = desktopIpc?.registerWindow({
    webContentsId: win.webContents.id,
    sendEvent: (event: DesktopBridgeEvent) => {
      if (!win.isDestroyed()) win.webContents.send(DESKTOP_BRIDGE_EVENT_CHANNEL, event);
    },
  });
  win.webContents.once('destroyed', () => registration?.dispose());
  win.webContents.on('render-process-gone', () => {
    desktopIpc?.resetWindow(win.webContents.id);
  });
  win.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      desktopIpc?.resetWindow(win.webContents.id);
    }
  });
  win.on('closed', () => {
    registration?.dispose();
    if (mainWindow === win) mainWindow = null;
  });

  setupNavigationPolicy(win);
  setupWindowStatePersistence(win, store);
  showWindowWhenReady(win, { showOnLoad: process.platform === 'linux' });

  const shouldFocus = pendingFocus;
  pendingFocus = false;
  if (shouldFocus) win.once('show', () => focusWindow(win));

  await win.loadURL(devServerUrl ? `${devServerUrl}/` : `${APP_ORIGIN}/`);
  if (pendingFocus) {
    pendingFocus = false;
    focusWindow(win);
  }
  return win;
}

async function ensureMainWindow(): Promise<BrowserWindow> {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
  if (!windowCreation) {
    windowCreation = createMainWindow().finally(() => {
      windowCreation = null;
    });
  }
  return windowCreation;
}

function createDesktopDaemonManager(status: DaemonStatusSink): DaemonManager {
  return createDaemonManager({
    dataDir,
    status,
    readLiveInstance: () => connectionProvider.readLiveInstance(),
    readToken: () => connectionProvider.readToken(),
    startBundled: async (signal) => {
      const endpoint = await resolveDesktopDaemonEndpoint(dataDir);
      const paths = resolveBundledDaemonPaths({
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        appPath: app.getAppPath(),
        desktopDistDir: __dirname,
      });
      const invocation = buildDaemonLaunchInvocation({
        execPath: process.execPath,
        isPackaged: app.isPackaged,
        runnerPath: paths.runnerPath,
        entryPath: paths.entryPath,
        dataDir,
        endpointPath: endpoint.path,
        baseEnv: process.env,
      });
      return await startBundledDaemon({
        dataDir,
        endpointPath: endpoint.path,
        invocation,
        logPath: daemonLogPath(dataDir),
        tokenPath: daemonTokenPath(dataDir),
        ...(signal !== undefined ? { signal } : {}),
      });
    },
    stopOwnedProcess: (input) => stopOwnedDaemonProcess(input),
    stopExternalManaged: (input) =>
      stopExternalDaemonInstance({
        record: input.record,
        token: input.token,
        readRecord: () => readDaemonInstanceRecord(dataDir),
        ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
      }),
  });
}

async function bootstrap(): Promise<void> {
  await app.whenReady();

  const appDistDir = resolveAppDistDir({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    moduleDir: __dirname,
  });
  protocol.handle(
    APP_SCHEME,
    createAppProtocolHandler({
      appDistDir,
      fetchFile: (fileUrl) => net.fetch(fileUrl),
    }),
  );

  statusStore = createDesktopStatusStore({ state: 'starting', ownership: 'none' });
  const statusReporter = createDaemonStatusReporter(statusStore);
  daemonManager = createDesktopDaemonManager(statusReporter);
  desktopIpc = createDesktopIpcRegistry({
    getStatus: () => statusStore?.get() ?? { state: 'stopped', ownership: 'none' },
    getConnection: async () => {
      try {
        const connection = await connectionProvider.getConnection();
        const current = statusStore?.get();
        if (current !== undefined && current.state !== 'running') {
          const ownership = daemonManager?.getSession()?.ownership ?? 'attached';
          statusReporter.running(ownership);
        }
        return { endpoint: connection.endpoint, token: connection.token };
      } catch (error) {
        const current = statusStore?.get();
        if (
          current !== undefined &&
          current.state === 'running' &&
          current.ownership === 'attached'
        ) {
          statusReporter.errored('none', error);
        }
        throw error;
      }
    },
  });
  statusStore.subscribe((status) => desktopIpc?.broadcastStatus(status));

  ipcMain.handle(DESKTOP_BRIDGE_INVOKE_CHANNEL, (event, command: unknown, payload: unknown) => {
    const frame = event.senderFrame;
    if (
      !frame ||
      frame.parent !== null ||
      !isTrustedIpcSender({ isMainFrame: true, url: frame.url }, appOrigin)
    ) {
      return Promise.reject(new Error('Desktop bridge sender is not trusted.'));
    }
    return desktopIpc
      ? desktopIpc.invoke(event.sender.id, command, payload)
      : Promise.reject(new Error('Desktop bridge is not ready.'));
  });

  installApplicationMenu({
    isMac,
    appName: app.name,
    isPackaged: app.isPackaged,
  });

  app.on('activate', handleActivate);
  app.on('window-all-closed', () => {
    if (decideWindowAllClosed(process.platform) === 'quit') app.quit();
  });
  quitLifecycle = createQuitLifecycle({
    app,
    closeTransportSessions: () => desktopIpc?.closeAll(),
    stopOwnedDaemon: async () => {
      await daemonManager?.stopOwned();
    },
    onStopError: (error) => {
      console.warn('[desktop] daemon stop failed:', safeDaemonStatusReason(error));
    },
  });
  app.on('before-quit', (event) => {
    quitLifecycle?.handleBeforeQuit(event);
  });
  registerQuitSignalHandlers({
    signals: process,
    quit: () => app.quit(),
  });

  await ensureMainWindow();
  bootstrapComplete = true;
  void daemonManager.start().catch((error: unknown) => {
    console.warn('[desktop] daemon startup failed:', safeDaemonStatusReason(error));
  });
}

function runDesktop(): void {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }

  app.on('second-instance', () => {
    handleSecondInstance();
  });

  void bootstrap().catch((error: unknown) => {
    console.error(
      '[desktop] startup failed',
      error instanceof Error ? error.message : 'unknown error',
    );
    app.exit(1);
  });
}

runDesktop();
