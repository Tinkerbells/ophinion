import type { Page } from '@playwright/test';
import { connectLlm, expect, test } from './llm-fixtures';

async function newSessionRoute(page: Page, previous = '') {
  await expect(page).toHaveURL(
    (url) => /^\/sessions\/[^/]+$/.test(url.pathname) && url.href !== previous,
  );
  const url = page.url();
  const id = new URL(url).pathname.split('/').at(-1);
  return { url, row: `session-row-${id}` };
}

const DARK_SURFACE = 'rgb(25, 25, 25)';

test('default route shows direct entry and preserves the home draft across configuration', async ({
  page,
}) => {
  const calls: string[] = [];
  page.on('request', (request) => {
    if (request.resourceType() === 'fetch' || request.resourceType() === 'xhr') {
      calls.push(`request:${request.url()}`);
    }
  });
  page.on('websocket', (socket) => calls.push(`websocket:${socket.url()}`));

  await page.setViewportSize({ width: 1000, height: 760 });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Session workspace' })).toBeVisible();
  await expect(page.getByText('Start a learning session')).toBeVisible();
  await expect(page.getByRole('main')).toHaveCount(1);
  const message = page.getByRole('textbox', { name: 'Message' });
  await expect(message).toBeVisible();
  await expect(message).toBeFocused();
  await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled();
  await expect(page.getByText(/No models? (are|is) configured/i)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Configure', exact: true })).toHaveCount(1);
  expect(calls).toEqual([]);

  await page.getByRole('button', { name: 'Show sidebar' }).click();
  const nav = page.getByRole('navigation', { name: 'Sessions and navigation' });
  await expect(nav).toBeVisible();
  await expect(nav.getByText('Session history unavailable')).toBeVisible();
  // Measure the content box without the divider or the in-flight drawer transform.
  await expect(nav).toHaveCSS('width', '319px');

  await message.fill('Draft for next time');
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
  await expect(page.getByRole('button', { name: /Remove.*lesson.txt/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled();
  await expect(nav.getByText('Session history unavailable')).toBeVisible();

  await page.getByRole('button', { name: 'Configure', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/models$/);
  await expect(page.getByRole('heading', { name: 'Model configuration' })).toBeVisible();
  await expect(page.getByText(/No model providers are connected yet/i)).toBeVisible();
  await page.getByRole('button', { name: 'Close', exact: true }).click();

  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { name: 'Session workspace' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue('Draft for next time');
  await expect(page.getByRole('button', { name: /Remove.*lesson.txt/ })).toBeVisible();
  await expect(nav.getByText('Session history unavailable')).toBeVisible();
  expect(calls).toEqual([]);
});

test('session selection preserves per-session drafts and compact overlay closes on navigation', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1000, height: 760 });
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message' }).fill('Home draft stays');
  await page.getByRole('button', { name: 'Show sidebar' }).click();
  const nav = page.getByRole('navigation', { name: 'Sessions and navigation' });

  await nav.getByTestId('new-session').click();
  const first = await newSessionRoute(page);
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue('');
  await nav.getByTestId('new-session').click();
  const second = await newSessionRoute(page, first.url);
  const message = page.getByRole('textbox', { name: 'Message' });
  await expect(message).toHaveValue('');
  await message.fill('Second session draft');

  const firstRow = nav.getByTestId(first.row);
  const secondRow = nav.getByTestId(second.row);
  await expect(firstRow).toBeVisible();
  await expect(secondRow).toBeVisible();
  await firstRow.click();
  await expect(page).toHaveURL(first.url);
  await expect(message).toHaveValue('');

  await secondRow.click();
  await expect(page).toHaveURL(second.url);
  await expect(message).toHaveValue('Second session draft');

  await nav.getByRole('button', { name: 'Search sessions' }).click();
  const search = nav.getByRole('textbox', { name: 'Search sessions' });
  await search.fill('does not exist');
  await expect(nav.getByText('No matching sessions')).toBeVisible();
  await nav.getByRole('button', { name: 'Clear session search' }).click();
  await expect(firstRow).toBeVisible();
  await expect(secondRow).toBeVisible();

  await page.setViewportSize({ width: 420, height: 760 });
  const overlay = page.getByRole('dialog', { name: 'Sessions and navigation' });
  await expect(overlay).toBeVisible();
  await overlay.getByRole('button', { name: 'Close Sessions and navigation' }).click();
  await expect(overlay).toHaveCount(0);

  await page.getByRole('button', { name: 'Show sidebar' }).click();
  await expect(overlay).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(overlay).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Show sidebar' })).toBeFocused();

  await page.getByRole('button', { name: 'Show sidebar' }).click();
  await expect(overlay).toBeVisible();
  await overlay.getByTestId(first.row).click();
  await expect(overlay).toHaveCount(0);
  await expect(page).toHaveURL(first.url);
  await expect(page.getByRole('heading', { name: 'New session' })).toBeVisible();
});

test('keyboard shortcuts open sidebar, focus search, start a session and focus model configuration', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1000, height: 760 });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Session workspace' })).toBeVisible();
  const nav = page.getByRole('navigation', { name: 'Sessions and navigation' });

  await page.getByRole('heading', { name: 'Session workspace' }).click();
  await page.keyboard.press('Control+k');
  await expect(nav).toBeVisible();
  const search = nav.getByRole('textbox', { name: 'Search sessions' });
  await expect(search).toBeFocused();
  await search.fill('');

  await page.getByRole('heading', { name: 'Session workspace' }).click();
  await page.keyboard.press('Control+Shift+O');
  const first = await newSessionRoute(page);
  await expect(page.getByRole('heading', { name: 'New session' })).toBeVisible();
  const message = page.getByRole('textbox', { name: 'Message' });
  await expect(message).toBeFocused();

  await message.fill('Keep typing');
  await page.keyboard.press('Control+b');
  await expect(nav).toBeVisible();
  await page.keyboard.press('Control+Shift+O');
  await expect(page).toHaveURL(first.url);
  await expect(message).toHaveValue('Keep typing');

  await page.getByRole('heading', { name: 'New session' }).click();
  await page.keyboard.press('Control+Shift+M');
  await expect(page.getByRole('button', { name: 'Configure', exact: true })).toBeFocused();

  await page.getByRole('heading', { name: 'New session' }).click();
  await page.keyboard.press('Control+b');
  await expect(nav).toHaveCount(0);

  await page.getByRole('heading', { name: 'New session' }).click();
  await page.keyboard.press('/');
  await expect(nav).toBeVisible();
  await expect(nav.getByRole('textbox', { name: 'Search sessions' })).toBeFocused();
});

test('compact keyboard-only navigation searches and selects a session', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 760 });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Session workspace' })).toBeVisible();
  const nav = page.getByRole('navigation', { name: 'Sessions and navigation' });
  await page.getByRole('heading', { name: 'Session workspace' }).click();
  await page.keyboard.press('Control+Shift+O');
  const first = await newSessionRoute(page);
  await page.getByRole('heading', { name: 'New session' }).click();
  await page.keyboard.press('Control+Shift+O');
  await newSessionRoute(page, first.url);
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByRole('button', { name: 'Connect to daemon' })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByRole('button', { name: 'Context', exact: true })).toBeFocused();
  await page.keyboard.press('Control+b');
  await expect(nav).toBeVisible();
  await page.keyboard.press('Control+b');
  await expect(nav).toHaveCount(0);

  await page.setViewportSize({ width: 420, height: 760 });
  await expect(page.getByRole('button', { name: 'Show sidebar' })).toBeFocused();
  await page.keyboard.press('Control+k');
  const overlay = page.getByRole('dialog', { name: 'Sessions and navigation' });
  await expect(overlay).toBeVisible();
  const search = overlay.getByRole('textbox', { name: 'Search sessions' });
  await expect(search).toBeFocused();
  await search.fill('New');
  await expect(overlay.getByRole('button', { name: 'Settings' })).toBeVisible();

  for (let step = 0; step < 8; step += 1) {
    const focusedTestId = await page.evaluate(() =>
      document.activeElement?.getAttribute('data-testid'),
    );
    if (focusedTestId === first.row) break;
    await page.keyboard.press('Tab');
  }
  await expect(overlay.getByTestId(first.row)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(overlay).toHaveCount(0);
  await expect(page).toHaveURL(first.url);
  await expect(page.getByRole('heading', { name: 'New session' })).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        () => document.querySelector('[role="main"]')?.contains(document.activeElement) ?? false,
      ),
    )
    .toBe(true);
});

test('session destination contributes its context pane through the shell registry', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Session workspace' })).toBeVisible();
  const context = page.getByRole('complementary', { name: 'Context' });
  await expect(context).toHaveCount(0);
  await page.getByRole('heading', { name: 'Session workspace' }).click();
  await page.keyboard.press('Control+Shift+O');
  const message = page.getByRole('textbox', { name: 'Message' });
  await message.fill('Keep this while inspecting context');
  const trigger = page.getByRole('button', { name: 'Context', exact: true });
  await trigger.click();
  await expect(context).toBeVisible();
  await expect(context.getByRole('heading', { name: 'Session context' })).toBeVisible();
  await expect(context.getByText('New session', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Hide context' })).toBeVisible();

  await context.getByRole('button', { name: 'Close context', exact: true }).click();
  await expect(context).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await page.setViewportSize({ width: 420, height: 760 });
  await trigger.click();
  const drawer = page.getByRole('dialog', { name: 'Context' });
  await expect(drawer).toBeVisible();
  await page.keyboard.press('Control+Shift+O');
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(message).toHaveValue('Keep this while inspecting context');
});

test('reading destination shares the shell, keeps session draft and reading theme across navigation', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1000, height: 760 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Show sidebar' }).click();
  const nav = page.getByRole('navigation', { name: 'Sessions and navigation' });
  await nav.getByRole('button', { name: 'New session' }).click();
  const session = await newSessionRoute(page);
  await page.getByRole('textbox', { name: 'Message' }).fill('Keep this draft');
  await expect(page.getByRole('heading', { name: 'New session' })).toBeVisible();

  await nav.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Reading', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/reading$/);
  await expect(page.getByRole('heading', { name: 'Reading preferences' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Appearance' })).toBeVisible();

  await page.getByRole('button', { name: 'Edit preferences' }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit reading preferences' });
  await dialog.getByRole('radio', { name: 'Dark' }).click();
  await dialog.getByRole('button', { name: 'Apply' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.bg-surface0').first()).toHaveCSS('background-color', DARK_SURFACE);

  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page).toHaveURL(session.url);
  await expect(page.getByRole('heading', { name: 'New session' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue('Keep this draft');
  await expect(page.locator('.bg-surface0').first()).toHaveCSS('background-color', DARK_SURFACE);

  await nav.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Reading', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Reading preferences' })).toBeVisible();
  await expect(page.getByText('Dark', { exact: true }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue('Keep this draft');
});

test('missing session link identifies the missing session and offers recovery', async ({
  page,
  daemon,
}) => {
  await page.setViewportSize({ width: 1000, height: 760 });
  await page.goto('/sessions/missing-session-link');
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  await page.getByRole('button', { name: 'Show sidebar' }).click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await connectLlm(page, daemon.endpoint, daemon.token);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Session not found' })).toBeVisible();
  await expect(
    page.getByText(
      'This session is not available in this workspace. Start a new session or return to the session workspace.',
    ),
  ).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveCount(0);

  await page.getByRole('button', { name: 'Start a new session' }).click();
  await newSessionRoute(page, new URL('/sessions/missing-session-link', page.url()).href);
  await expect(page.getByRole('heading', { name: 'New session' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeVisible();
});
