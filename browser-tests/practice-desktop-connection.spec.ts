import type { Page } from '@playwright/test';
import { expect, observeNetwork, test } from './practice-fixtures';
import {
  chooseStudyAction,
  controlHeight,
  expectNoHorizontalScroll,
  openDestination,
  placementRow,
  tabTo,
} from './practice-helpers';

interface FakeDesktopConfig {
  readonly endpoint: string;
  readonly token: string;
}

interface DesktopCounts {
  readonly connectionRequests: number;
  readonly transportOpens: number;
}

interface DesktopTestController {
  startDaemon(): void;
  setDaemonStatus(status: {
    readonly state: 'starting' | 'running' | 'stopped' | 'errored';
    readonly ownership: 'owned' | 'attached' | 'none';
    readonly reason?: string;
  }): void;
  dropTransport(): void;
  counts(): DesktopCounts;
}

declare global {
  interface Window {
    __desktopTest: DesktopTestController;
  }
}

async function installFakeDesktopBridge(page: Page, config: FakeDesktopConfig): Promise<void> {
  await page.addInitScript(({ endpoint, token }: FakeDesktopConfig) => {
    type Listener = (event: unknown) => void;
    let status: {
      state: 'starting' | 'running' | 'stopped' | 'errored';
      ownership: 'owned' | 'attached' | 'none';
      reason?: string;
    } = { state: 'starting', ownership: 'none' };
    let connectionReady = false;
    let connectionGets = 0;
    let transportOpens = 0;
    const listeners = new Set<Listener>();
    const pendingConnections: Array<(value: unknown) => void> = [];
    const sockets = new Map<string, WebSocket>();
    const details = { endpoint: { kind: 'unix', path: '/home/user/.ophinion/daemon.sock' }, token };

    const emit = (event: unknown): void => {
      for (const listener of Array.from(listeners)) listener(event);
    };
    const emitStatus = (next: typeof status): void => {
      status = next;
      emit({ kind: 'status', status });
    };
    const bridge = {
      invoke(command: string, payload?: unknown): Promise<unknown> {
        if (command === 'desktop.status.get') return Promise.resolve(status);
        if (command === 'desktop.connection.get') {
          connectionGets += 1;
          if (connectionReady) return Promise.resolve(details);
          return new Promise((resolve) => {
            pendingConnections.push(resolve);
          });
        }
        if (command === 'desktop.transport.open') {
          transportOpens += 1;
          const sessionId = `desktop-test-session-${transportOpens}`;
          const socket = new WebSocket(endpoint);
          sockets.set(sessionId, socket);
          const sendEvent = (event: unknown): void => emit({ kind: 'transport', sessionId, event });
          socket.onopen = () => {
            sendEvent({ type: 'open' });
          };
          socket.onmessage = (event) => {
            if (typeof event.data === 'string') {
              sendEvent({ type: 'message', data: event.data });
            }
          };
          socket.onerror = () => {
            sendEvent({ type: 'error', message: 'Desktop bridge socket error' });
          };
          socket.onclose = () => {
            sockets.delete(sessionId);
            sendEvent({ type: 'close' });
          };
          return Promise.resolve({ sessionId });
        }
        if (command === 'desktop.transport.send') {
          const request = payload as { readonly sessionId: string; readonly data: string };
          const socket = sockets.get(request.sessionId);
          if (socket === undefined) return Promise.reject(new Error('unknown session'));
          socket.send(request.data);
          return Promise.resolve(null);
        }
        if (command === 'desktop.transport.close') {
          const request = payload as { readonly sessionId: string };
          const socket = sockets.get(request.sessionId);
          sockets.delete(request.sessionId);
          socket?.close();
          return Promise.resolve(null);
        }
        return Promise.resolve(null);
      },
      subscribe(listener: Listener): () => void {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
    const controller: DesktopTestController = {
      startDaemon() {
        connectionReady = true;
        emitStatus({ state: 'running', ownership: 'owned' });
        for (const resolve of pendingConnections.splice(0)) resolve(details);
      },
      setDaemonStatus(next) {
        emitStatus(next);
      },
      dropTransport() {
        for (const socket of Array.from(sockets.values())) socket.close();
      },
      counts() {
        return { connectionRequests: connectionGets, transportOpens };
      },
    };
    Object.assign(window, { ophinionDesktop: bridge, __desktopTest: controller });
  }, config);
}

async function desktopCounts(page: Page): Promise<DesktopCounts> {
  return page.evaluate(() => window.__desktopTest.counts());
}

async function startDesktopDaemon(page: Page): Promise<void> {
  await page.evaluate(() => window.__desktopTest.startDaemon());
}

async function setDesktopDaemonStatus(
  page: Page,
  status: Parameters<DesktopTestController['setDaemonStatus']>[0],
): Promise<void> {
  await page.evaluate((next) => window.__desktopTest.setDaemonStatus(next), status);
}

async function createDesktopConcept(page: Page, title: string): Promise<void> {
  await page.getByRole('button', { name: 'New concept', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Concept title', exact: true }).fill(title);
  await dialog.getByRole('button', { name: 'Save concept', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button', { name: title, exact: true })).toBeVisible();
}

test('desktop learning connection starts automatically and shares one bridge session', async ({
  page,
  daemon,
}) => {
  const observation = observeNetwork(page);
  await installFakeDesktopBridge(page, { endpoint: daemon.endpoint, token: daemon.token });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  const baseOrigin = new URL(page.url()).origin;
  await expect(page.getByRole('heading', { name: 'Session workspace', exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Daemon endpoint' })).toHaveCount(0);
  await expect(page.getByLabel('Access token', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Connect', exact: true })).toHaveCount(0);

  await openDestination(page, 'Graph');
  const heading = page.getByRole('heading', { name: 'Desktop daemon connection', exact: true });
  await expect(heading).toBeVisible();
  await expect(
    page.getByRole('progressbar', { name: 'Starting the local daemon connection' }),
  ).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Daemon endpoint' })).toHaveCount(0);
  await expect(page.getByLabel('Access token', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Connect', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Disconnect', exact: true })).toHaveCount(0);
  expect(await desktopCounts(page)).toEqual({ connectionRequests: 1, transportOpens: 0 });

  await startDesktopDaemon(page);
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'No concepts in your graph', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Daemon endpoint' })).toHaveCount(0);
  await expect(page.getByLabel('Access token', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Connect', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Disconnect', exact: true })).toHaveCount(0);
  expect(await desktopCounts(page)).toEqual({ connectionRequests: 1, transportOpens: 1 });

  const title = 'Desktop bridge concept';
  await createDesktopConcept(page, title);

  // Opening and switching learning destinations borrows the same host and handshake.
  await openDestination(page, 'Session workspace');
  await expect(page.getByRole('heading', { name: 'Session workspace', exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Daemon endpoint' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Connect', exact: true })).toHaveCount(0);
  expect(await desktopCounts(page)).toEqual({ connectionRequests: 1, transportOpens: 1 });
  await chooseStudyAction(page, 'Check my level');
  await expect(
    page.getByRole('heading', { name: 'Choose a concept to diagnose', exact: true }),
  ).toBeVisible();
  await expect(placementRow(page, title)).toBeVisible();
  expect(await desktopCounts(page)).toEqual({ connectionRequests: 1, transportOpens: 1 });

  await openDestination(page, 'Graph');
  await expect(page.getByRole('button', { name: title, exact: true })).toBeVisible();
  expect(await desktopCounts(page)).toEqual({ connectionRequests: 1, transportOpens: 1 });

  // Connection loss shows reconnecting with the last confirmed graph and recovers in place.
  await page.evaluate(() => window.__desktopTest.dropTransport());
  await expect(page.getByText('Reconnecting', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible({ timeout: 15_000 });
  expect(await desktopCounts(page)).toEqual({ connectionRequests: 1, transportOpens: 2 });
  await expect(page.getByRole('button', { name: title, exact: true })).toBeVisible();

  // Daemon unavailability is reported safely with focus, then recovers without credentials.
  await setDesktopDaemonStatus(page, {
    state: 'errored',
    ownership: 'owned',
    reason: 'The local daemon stopped.',
  });
  const unavailableHeading = page.getByRole('heading', {
    name: 'Desktop daemon connection',
    exact: true,
  });
  await expect(unavailableHeading).toBeVisible();
  await expect(unavailableHeading).toBeFocused();
  await expect(page.getByRole('alert').filter({ hasText: 'Daemon unavailable' })).toContainText(
    'The local daemon stopped.',
  );
  await expect(page.getByRole('progressbar')).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Daemon endpoint' })).toHaveCount(0);
  await expect(page.getByLabel('Access token', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Connect', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Disconnect', exact: true })).toHaveCount(0);

  await setDesktopDaemonStatus(page, { state: 'running', ownership: 'owned' });
  await expect(page.getByRole('button', { name: title, exact: true })).toBeVisible();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  expect(await desktopCounts(page)).toEqual({ connectionRequests: 1, transportOpens: 2 });

  await expect(heading).toHaveCount(0);
  await observation.expectNoCredentialLeak(daemon.token);
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});

test.describe('compact touch', () => {
  test.use({ viewport: { width: 420, height: 760 }, hasTouch: true });

  test('desktop connection states stay reachable without credential fields or horizontal scroll', async ({
    page,
    daemon,
  }) => {
    await installFakeDesktopBridge(page, { endpoint: daemon.endpoint, token: daemon.token });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto('/');
    await expect(
      page.getByRole('heading', { name: 'Session workspace', exact: true }),
    ).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Daemon endpoint' })).toHaveCount(0);
    await expect(page.getByLabel('Access token', { exact: true })).toHaveCount(0);
    await expectNoHorizontalScroll(page);

    await openDestination(page, 'Graph');
    await expect(
      page.getByRole('heading', { name: 'Desktop daemon connection', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('progressbar', { name: 'Starting the local daemon connection' }),
    ).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Daemon endpoint' })).toHaveCount(0);
    await expect(page.getByLabel('Access token', { exact: true })).toHaveCount(0);
    await expectNoHorizontalScroll(page);

    await startDesktopDaemon(page);
    await expect(
      page.getByRole('heading', { name: 'No concepts in your graph', exact: true }),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Disconnect', exact: true })).toHaveCount(0);
    await expectNoHorizontalScroll(page);

    await setDesktopDaemonStatus(page, {
      state: 'errored',
      ownership: 'owned',
      reason: 'The local daemon stopped.',
    });
    const alert = page.getByRole('alert').filter({ hasText: 'Daemon unavailable' });
    await expect(alert).toBeVisible();
    const heading = page.getByRole('heading', {
      name: 'Desktop daemon connection',
      exact: true,
    });
    await expect(heading).toBeFocused();

    // Keyboard navigation reaches the sidebar toggle while the desktop notice has no form.
    const showSidebar = page.getByRole('button', { name: 'Show sidebar', exact: true });
    expect(await controlHeight(showSidebar)).toBeGreaterThanOrEqual(44);
    await tabTo(page, showSidebar);
    await expect(showSidebar).toBeFocused();
    await expect(alert).toBeVisible();
    await expectNoHorizontalScroll(page);
  });
});
