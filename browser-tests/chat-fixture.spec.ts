import { expect, test, type Locator, type Page } from '@playwright/test';
import { sessionRow, waitForSessionRoute } from './llm-helpers';

const THEMES = {
  light: {
    surface0: 'rgb(255, 255, 255)',
    sidebar: 'rgb(247, 247, 247)',
    foreground: 'rgb(28, 28, 28)',
  },
  dark: {
    surface0: 'rgb(25, 25, 25)',
    sidebar: 'rgb(32, 32, 32)',
    foreground: 'rgb(240, 239, 237)',
  },
  paper: {
    surface0: 'rgb(244, 235, 217)',
    sidebar: 'rgb(239, 229, 210)',
    foreground: 'rgb(42, 35, 26)',
  },
} as const;

type ThemeName = keyof typeof THEMES;

const APPEARANCE_CASES: readonly {
  readonly theme: ThemeName;
  readonly label: string;
  readonly initialScheme: 'light' | 'dark';
}[] = [
  { theme: 'light', label: 'Light', initialScheme: 'dark' },
  { theme: 'dark', label: 'Dark', initialScheme: 'light' },
  { theme: 'paper', label: 'Paper', initialScheme: 'light' },
];

const serviceCalls = new WeakMap<Page, string[]>();

test.beforeEach(({ page }) => {
  const calls: string[] = [];
  serviceCalls.set(page, calls);
  page.on('request', (request) => {
    if (request.resourceType() === 'fetch' || request.resourceType() === 'xhr') {
      calls.push(`request:${request.url()}`);
    }
  });
  page.on('websocket', (socket) => calls.push(`websocket:${socket.url()}`));
});

test.afterEach(({ page }) => {
  expect(serviceCalls.get(page) ?? []).toEqual([]);
});

function canvas(page: Page): Locator {
  return page.locator('.bg-surface0').first();
}

function sidebarSurface(page: Page): Locator {
  return page.locator('.bg-sidebar').first();
}

function shellHeading(page: Page, name: string): Locator {
  return page.getByRole('heading', { name, exact: true });
}

async function headingColor(heading: Locator): Promise<string> {
  return heading.evaluate((node) => {
    const text = node.querySelector('div') ?? node;
    return getComputedStyle(text).color;
  });
}

async function expectOverlaySurface(locator: Locator, theme: (typeof THEMES)[ThemeName]) {
  await expect(locator).toHaveCSS('background-color', theme.surface0);
}

async function openSidebar(page: Page): Promise<Locator> {
  const nav = page.getByRole('navigation', { name: 'Sessions and navigation' });
  if ((await nav.count()) === 0) {
    await page.getByRole('button', { name: 'Show sidebar' }).click();
  }
  await expect(nav).toBeVisible();
  return nav;
}

async function chooseModel(page: Page, label: string): Promise<void> {
  await page.getByRole('button', { name: /^Model: / }).click();
  const list = page.getByRole('listbox', { name: 'Model' });
  await expect(list).toBeVisible();
  await list.getByRole('option', { name: new RegExp(label) }).click();
  await expect(page.getByRole('button', { name: `Model: ${label}` })).toBeVisible();
}

async function chooseReasoning(page: Page, label: string): Promise<void> {
  await page.getByRole('button', { name: /^Reasoning: / }).click();
  const list = page.getByRole('listbox', { name: 'Reasoning level' });
  await expect(list).toBeVisible();
  await list.getByRole('option', { name: label, exact: true }).click();
  await expect(page.getByRole('button', { name: `Reasoning: ${label}` })).toBeVisible();
}

async function controlHeight(locator: Locator): Promise<number> {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  return Math.round(box?.height ?? 0);
}

async function controlWidth(locator: Locator): Promise<number> {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  return Math.round(box?.width ?? 0);
}

async function expectNoHorizontalScroll(page: Page) {
  const overflow = await page.evaluate(() => ({
    document: document.documentElement.scrollWidth - window.innerWidth,
    body: document.body.scrollWidth - window.innerWidth,
  }));
  expect(overflow.document).toBeLessThanOrEqual(1);
  expect(overflow.body).toBeLessThanOrEqual(1);
}

test('home configuration round-trip preserves draft and choice, then first submit starts one session', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  await expect(shellHeading(page, 'Session workspace')).toBeVisible();
  const message = page.getByRole('textbox', { name: 'Message' });
  await expect(message).toBeFocused();
  await message.fill('Draft before configuring');
  await chooseModel(page, 'Writing coach');
  await chooseReasoning(page, 'High');

  const nav = await openSidebar(page);
  await nav.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/models$/);
  await expect(page.getByRole('heading', { name: 'Model configuration' })).toBeVisible();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(shellHeading(page, 'Session workspace')).toBeVisible();
  await expect(message).toHaveValue('Draft before configuring');
  await expect(nav.getByRole('button', { name: 'Settings' })).toBeFocused();
  await expect(page.getByRole('button', { name: 'Model: Writing coach' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reasoning: High' })).toBeVisible();
  const trigger = page.getByRole('button', { name: 'Model: Writing coach' });
  await trigger.click();
  await page.getByRole('button', { name: 'Model settings' }).press('Enter');
  await expect(page.getByRole('dialog', { name: 'Settings / Models' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(message).toHaveValue('Draft before configuring');
  await expect(page.getByRole('button', { name: 'Reasoning: High' })).toBeVisible();

  await page.getByRole('button', { name: 'Send' }).click();
  const sessionId = await waitForSessionRoute(page);
  await expect(shellHeading(page, 'New session')).toBeVisible();
  await expect(message).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(sessionRow(page, sessionId)).toHaveCount(1);
  await expect(page.locator('[data-testid="session-row-fixture-history"]')).toHaveCount(1);
});

test('a failed first submit restores the question and retry succeeds in the same session', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  const message = page.getByRole('textbox', { name: 'Message' });
  await message.fill('Fail: First question');
  await page.getByRole('button', { name: 'Send' }).click();

  const sessionId = await waitForSessionRoute(page);
  await expect(shellHeading(page, 'New session')).toBeVisible();
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('Message not sent');
  await expect(alert).toContainText(
    'The message could not be sent. Check the connection and try again.',
  );
  await expect(message).toHaveValue('Fail: First question');
  await expect(page.getByRole('button', { name: 'Send edited draft' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0);
  await expect(sessionRow(page, sessionId)).toHaveCount(1);

  await page.getByRole('button', { name: 'Send edited draft' }).click();
  await expect(message).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0);
  await expect(alert).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled();
  expect(await waitForSessionRoute(page)).toBe(sessionId);
  await expect(sessionRow(page, sessionId)).toHaveCount(1);
  await expect(page.locator('[data-testid="session-row-fixture-history"]')).toHaveCount(1);
});

test('Stop swaps Send in place, preserves the next draft and reports no failure', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  const message = page.getByRole('textbox', { name: 'Message' });
  await message.fill('Why is the vertex useful?');
  await page.getByRole('button', { name: 'Send' }).click();
  await waitForSessionRoute(page);
  await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();

  await message.fill('Wait: Hold this question');
  await page.getByRole('button', { name: 'Send' }).click();
  const stop = page.getByRole('button', { name: 'Stop' });
  const send = page.getByRole('button', { name: 'Send' });
  await expect(stop).toBeVisible();
  await expect(send).toHaveCount(0);
  await expect(
    page.getByRole('status', { name: 'Assistant is replying', exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel('You: Wait: Hold this question', { exact: false })).toBeVisible();
  const stopBox = await stop.boundingBox();
  await message.fill('Next draft while waiting');
  await expect(message).toBeEnabled();
  await stop.click();
  await expect(stop).toHaveCount(0);
  await expect(send).toBeVisible();
  await expect(page.getByRole('status', { name: 'Assistant is replying' })).toHaveCount(0);
  await expect(page.getByLabel('You: Wait: Hold this question', { exact: false })).toHaveCount(0);
  const sendBox = await send.boundingBox();
  expect(sendBox).toEqual(stopBox);
  await expect(message).toHaveValue('Next draft while waiting');
  await expect(page.getByRole('alert')).toHaveCount(0);

  await send.click();
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0);
  await expect(message).toHaveValue('');
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('route changes focus the workspace appropriately for empty and non-empty sessions', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  const message = page.getByRole('textbox', { name: 'Message' });
  let nav = await openSidebar(page);
  await nav.getByTestId('new-session').click();
  const sessionId = await waitForSessionRoute(page);
  await expect(shellHeading(page, 'New session')).toBeVisible();
  await expect(message).toBeFocused();

  nav = await openSidebar(page);
  await nav.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Reading', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/reading$/);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  expect(await waitForSessionRoute(page)).toBe(sessionId);
  await expect(shellHeading(page, 'New session')).toBeVisible();
  await expect(nav.getByRole('button', { name: 'Settings' })).toBeFocused();

  nav = await openSidebar(page);
  await nav.locator('[data-testid="session-row-fixture-history"]').click();
  await expect(page).toHaveURL(/\/sessions\/fixture-history$/);
  await expect(shellHeading(page, 'Vertex refresher')).toBeVisible();
  await expect(page.getByLabel(/^Assistant: A vertex is where/)).toBeVisible();

  nav = await openSidebar(page);
  await nav.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Reading', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/reading$/);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page).toHaveURL(/\/sessions\/fixture-history$/);
  await expect(shellHeading(page, 'Vertex refresher')).toBeVisible();
  await expect(nav.getByRole('button', { name: 'Settings' })).toBeFocused();
  await expect(message).not.toBeFocused();

  nav = await openSidebar(page);
  await nav.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/models$/);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page).toHaveURL(/\/sessions\/fixture-history$/);
  await expect(shellHeading(page, 'Vertex refresher')).toBeVisible();
  await expect(nav.getByRole('button', { name: 'Settings' })).toBeFocused();
  await expect(message).not.toBeFocused();
});

for (const { theme, label, initialScheme } of APPEARANCE_CASES) {
  test(`${theme} appearance aligns picker, Reading and Models and keeps draft, choice and focus`, async ({
    page,
  }) => {
    const expected = THEMES[theme];
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ colorScheme: initialScheme });
    await page.goto('/');
    await expect(shellHeading(page, 'Session workspace')).toBeVisible();
    const message = page.getByRole('textbox', { name: 'Message' });
    await message.fill('Draft across themes');
    await chooseModel(page, 'Writing coach');
    await chooseReasoning(page, 'High');

    const nav = await openSidebar(page);
    await nav.getByRole('button', { name: 'Settings' }).click();
    await page.getByRole('button', { name: 'Reading', exact: true }).click();
    await expect(page).toHaveURL(/\/settings\/reading$/);
    await page.getByRole('button', { name: 'Edit preferences' }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit reading preferences' });
    await dialog.getByRole('radio', { name: label }).click();
    await expect(dialog.getByRole('radio', { name: label })).toBeFocused();
    await expectOverlaySurface(dialog.getByTestId('adaptive-modal-sheet-surface'), expected);
    await dialog.getByRole('button', { name: 'Apply' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Edit preferences' })).toBeFocused();

    await expect(canvas(page)).toHaveCSS('background-color', expected.surface0);
    await expect(sidebarSurface(page)).toHaveCSS('background-color', expected.sidebar);
    await expect(page.getByRole('heading', { name: 'Reading preferences', exact: true })).toHaveCSS(
      'color',
      expected.foreground,
    );
    expect(await headingColor(shellHeading(page, 'Settings / Reading'))).toBe(expected.foreground);

    await page.getByRole('button', { name: 'Models', exact: true }).click();
    await expect(page).toHaveURL(/\/settings\/models$/);
    const modelsHeading = page.getByRole('heading', { name: 'Model configuration' });
    await expect(modelsHeading).toBeVisible();
    await expect(canvas(page)).toHaveCSS('background-color', expected.surface0);
    await expect(sidebarSurface(page)).toHaveCSS('background-color', expected.sidebar);
    await expect(modelsHeading).toHaveCSS('color', expected.foreground);

    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(page).toHaveURL(/\/$/);
    await expect(shellHeading(page, 'Session workspace')).toBeVisible();
    await expect(canvas(page)).toHaveCSS('background-color', expected.surface0);
    await expect(sidebarSurface(page)).toHaveCSS('background-color', expected.sidebar);
    expect(await headingColor(shellHeading(page, 'Session workspace'))).toBe(expected.foreground);
    await expect(message).toHaveValue('Draft across themes');
    await expect(nav.getByRole('button', { name: 'Settings' })).toBeFocused();
    await expect(page.getByRole('button', { name: 'Model: Writing coach' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Reasoning: High' })).toBeVisible();

    const trigger = page.getByRole('button', { name: 'Model: Writing coach' });
    await trigger.click();
    const list = page.getByRole('listbox', { name: 'Model' });
    await expect(list).toBeVisible();
    const selected = list.getByRole('option', { name: /Writing coach/ });
    await expect(selected).toBeFocused();
    await expect(selected).toHaveAttribute('aria-selected', 'true');
    await expectOverlaySurface(list, expected);
    await expect(message).toHaveValue('Draft across themes');
    await page.keyboard.press('Escape');
    await expect(list).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(message).toHaveValue('Draft across themes');
  });
}

test('system appearance change with an open picker keeps draft, choice and focus', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  await expect(shellHeading(page, 'Session workspace')).toBeVisible();
  const message = page.getByRole('textbox', { name: 'Message' });
  await message.fill('Draft during system switch');
  await chooseModel(page, 'Writing coach');
  await chooseReasoning(page, 'High');

  await openSidebar(page);
  const trigger = page.getByRole('button', { name: 'Model: Writing coach' });
  await trigger.click();
  const list = page.getByRole('listbox', { name: 'Model' });
  const selected = list.getByRole('option', { name: /Writing coach/ });
  await expect(list).toBeVisible();
  await expect(selected).toBeFocused();
  await expect(selected).toHaveAttribute('aria-selected', 'true');
  await expect(canvas(page)).toHaveCSS('background-color', THEMES.light.surface0);
  await expect(sidebarSurface(page)).toHaveCSS('background-color', THEMES.light.sidebar);
  await expectOverlaySurface(list, THEMES.light);
  expect(await headingColor(shellHeading(page, 'Session workspace'))).toBe(THEMES.light.foreground);

  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(canvas(page)).toHaveCSS('background-color', THEMES.dark.surface0);
  await expect(sidebarSurface(page)).toHaveCSS('background-color', THEMES.dark.sidebar);
  await expectOverlaySurface(list, THEMES.dark);
  await expect(selected).toBeFocused();
  await expect(selected).toHaveAttribute('aria-selected', 'true');
  await expect(message).toHaveValue('Draft during system switch');
  expect(await headingColor(shellHeading(page, 'Session workspace'))).toBe(THEMES.dark.foreground);

  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(page.getByRole('button', { name: 'Reasoning: High' })).toBeVisible();
  await expect(message).toHaveValue('Draft during system switch');
});

test('desktop pointer controls use 32 and 28 unit heights across shell, reading and models', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  await expect(shellHeading(page, 'Session workspace')).toBeVisible();
  expect(await page.evaluate(() => matchMedia('(pointer: fine)').matches)).toBe(true);

  expect(await controlHeight(page.getByRole('button', { name: 'Show sidebar' }))).toBe(32);
  expect(await controlHeight(page.getByRole('button', { name: 'Context', exact: true }))).toBe(32);
  expect(await controlHeight(page.getByRole('button', { name: /^Model: / }))).toBe(32);
  expect(await controlHeight(page.getByRole('button', { name: /^Reasoning: / }))).toBe(32);
  expect(await controlHeight(page.getByRole('button', { name: 'Send' }))).toBe(32);
  expect(await controlHeight(page.getByRole('button', { name: 'Dictation unavailable' }))).toBe(32);
  expect(await controlHeight(page.getByRole('button', { name: 'Add attachment' }))).toBe(28);
  expect(
    await controlHeight(page.getByRole('button', { name: 'Context window: No context data' })),
  ).toBe(28);

  await page.getByRole('button', { name: 'Add attachment' }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByText('Upload files', { exact: true }).click();
  await (
    await chooser
  ).setFiles({
    name: 'lesson.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Review chapter 2'),
  });
  const removeAttachment = page.getByRole('button', { name: /Remove.*lesson\.txt/ });
  await expect(removeAttachment).toBeVisible();
  expect(await controlHeight(removeAttachment)).toBe(28);
  await removeAttachment.click();

  const nav = await openSidebar(page);
  expect(await controlHeight(nav.getByRole('button', { name: 'New session' }))).toBe(28);
  expect(await controlHeight(nav.getByRole('button', { name: 'Search sessions' }))).toBe(28);
  for (const label of ['Session workspace', 'Practice', 'Settings']) {
    expect(await controlHeight(nav.getByRole('button', { name: label, exact: true }))).toBe(32);
  }
  expect(await controlHeight(nav.locator('[data-testid="session-row-fixture-history"]'))).toBe(32);

  await nav.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Reading', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/reading$/);
  expect(await controlHeight(page.getByRole('button', { name: 'Edit preferences' }))).toBe(32);
  await page.getByRole('button', { name: 'Edit preferences' }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit reading preferences' });
  expect(await controlHeight(dialog.getByRole('button', { name: 'Close' }))).toBe(28);
  expect(await controlHeight(dialog.getByRole('button', { name: 'Apply' }))).toBe(32);
  expect(await controlHeight(dialog.getByRole('button', { name: 'Cancel' }))).toBe(32);
  for (const label of ['System', 'Light', 'Dark', 'Paper']) {
    expect(await controlHeight(dialog.getByRole('radio', { name: label }))).toBe(32);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  await page.getByRole('button', { name: 'Models', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/models$/);
  expect(await controlHeight(page.getByRole('button', { name: 'Close', exact: true }))).toBe(28);

  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  await nav.locator('[data-testid="session-row-fixture-history"]').click();
  await expect(page).toHaveURL(/\/sessions\/fixture-history$/);
  await expect(shellHeading(page, 'Vertex refresher')).toBeVisible();
  await expect(page.getByLabel(/^You: Why does a quadratic graph/)).toBeVisible();
  await expect(page.getByLabel(/^Assistant: A vertex is where/)).toBeVisible();
  expect(await controlHeight(page.getByRole('button', { name: 'Copy message' }))).toBe(28);
  expect(await controlHeight(page.getByRole('button', { name: 'Copy turn' }))).toBe(28);
  expect(
    await controlHeight(page.getByRole('button', { name: 'Fork chat from here' }).first()),
  ).toBe(28);
});

test.describe('compact touch', () => {
  test.use({ viewport: { width: 420, height: 760 }, hasTouch: true });

  test('shell, sidebar overlay, model sheet and transcript meet 44-unit touch targets', async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto('/');
    await expect(shellHeading(page, 'Session workspace')).toBeVisible();
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);

    const showSidebar = page.getByRole('button', { name: 'Show sidebar' });
    expect(await controlHeight(showSidebar)).toBe(44);
    expect(await controlWidth(showSidebar)).toBe(44);
    for (const name of [
      'Context',
      'Add attachment',
      'Model: Tutor model',
      'Context window: No context data',
      'Dictation unavailable',
      'Send',
    ]) {
      expect(await controlHeight(page.getByRole('button', { name, exact: true }))).toBe(44);
    }
    expect(await controlWidth(page.getByRole('button', { name: 'Send' }))).toBe(44);

    await showSidebar.click();
    const sidebarDialog = page.getByRole('dialog', { name: 'Sessions and navigation' });
    await expect(sidebarDialog).toBeVisible();
    expect(
      await controlHeight(
        sidebarDialog.getByRole('button', { name: 'Close Sessions and navigation' }),
      ),
    ).toBe(44);
    for (const name of [
      'New session',
      'Search sessions',
      'Recent',
      'Vertex refresher',
      'Session workspace',
      'Settings',
    ]) {
      expect(await controlHeight(sidebarDialog.getByRole('button', { name, exact: true }))).toBe(
        44,
      );
    }
    await page.keyboard.press('Escape');
    await expect(sidebarDialog).toHaveCount(0);
    await expect(showSidebar).toBeFocused();

    await showSidebar.click();
    await expect(sidebarDialog).toBeVisible();
    await sidebarDialog.locator('[data-testid="session-row-fixture-history"]').click();
    await expect(sidebarDialog).toHaveCount(0);
    await expect(page).toHaveURL(/\/sessions\/fixture-history$/);
    await expect(shellHeading(page, 'Vertex refresher')).toBeVisible();
    await expect(page.getByLabel(/^Assistant: A vertex is where/)).toBeVisible();
    for (const name of ['Copy message', 'Copy turn', 'Fork chat from here']) {
      expect(await controlHeight(page.getByRole('button', { name, exact: true }).first())).toBe(44);
    }

    const trigger = page.getByRole('button', { name: 'Model: Tutor model' });
    expect(await controlHeight(trigger)).toBe(44);
    await trigger.click();
    const sheet = page.getByRole('dialog', { name: 'Model' });
    await expect(sheet).toBeVisible();
    const options = sheet.getByRole('option');
    for (const option of await options.all()) {
      const box = await option.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    }
    for (const radio of await sheet.getByRole('radio').all()) {
      expect(await controlHeight(radio)).toBe(44);
    }
    await sheet.getByRole('option', { name: /Writing coach/ }).click();
    await expect(sheet).toHaveCount(0);
    const coachTrigger = page.getByRole('button', { name: 'Model: Writing coach' });
    await expect(coachTrigger).toBeFocused();

    await coachTrigger.click();
    await expect(sheet).toBeVisible();
    await expect(sheet.getByRole('radio', { name: 'Medium', exact: true })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    for (const radio of await sheet.getByRole('radio').all()) {
      expect(await controlHeight(radio)).toBe(44);
    }
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    await expect(coachTrigger).toBeFocused();
  });

  test('short viewport long draft scrolls internally with reachable toolbar and picker dismissal', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 520 });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto('/');
    await expect(shellHeading(page, 'Session workspace')).toBeVisible();
    const message = page.getByRole('textbox', { name: 'Message' });
    const lines = Array.from(
      { length: 14 },
      (_, index) => `Line ${index + 1}: draft content for checking overflow`,
    ).join('\n');
    await message.fill(lines);
    await message.focus();
    await page.keyboard.press('Control+End');
    await expect.poll(() => message.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
    expect(await message.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);

    for (const name of ['Add attachment', /^Model:/, 'Send']) {
      await expect(page.getByRole('button', { name })).toBeInViewport({ ratio: 1 });
    }
    await expectNoHorizontalScroll(page);
    const fullscreen = page.getByRole('button', { name: 'Fullscreen', exact: true });
    expect(await controlHeight(fullscreen)).toBe(44);
    await fullscreen.click();
    const exitFullscreen = page.getByRole('button', { name: 'Exit fullscreen', exact: true });
    await expect(exitFullscreen).toBeVisible();
    expect(await controlHeight(exitFullscreen)).toBe(44);
    await exitFullscreen.click();
    await expect(fullscreen).toBeVisible();
    await expect(message).toHaveValue(lines);
    await expect(message).toBeFocused();

    const trigger = page.getByRole('button', { name: /^Model:/ });
    await trigger.click();
    const sheet = page.getByRole('dialog', { name: 'Model' });
    await expect(sheet).toBeVisible();
    const box = await sheet.boundingBox();
    expect(box).not.toBeNull();
    expect(box?.x ?? 0).toBeGreaterThanOrEqual(0);
    expect(box?.y ?? 0).toBeGreaterThanOrEqual(0);
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(361);
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(521);
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(message).toHaveValue(lines);
    await expectNoHorizontalScroll(page);
  });
});
