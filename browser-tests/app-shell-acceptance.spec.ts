import { expect, test, type Locator } from '@playwright/test';

const LIGHT_SURFACE = 'rgb(255, 255, 255)';
const DARK_SURFACE = 'rgb(25, 25, 25)';

async function controlHeight(locator: Locator): Promise<number> {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  return Math.round(box?.height ?? 0);
}

test('production shell stays unavailable without fixture models and keeps desktop pointer sizes', async ({
  page,
}) => {
  const calls: string[] = [];
  page.on('request', (request) => {
    if (request.resourceType() === 'fetch' || request.resourceType() === 'xhr') {
      calls.push(`request:${request.url()}`);
    }
  });
  page.on('websocket', (socket) => calls.push(`websocket:${socket.url()}`));

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Session workspace' })).toBeVisible();
  const message = page.getByRole('textbox', { name: 'Message' });
  await expect(message).toBeFocused();
  await expect(page.getByRole('button', { name: /^Model: / })).toHaveCount(0);
  await expect(page.getByText('No models are configured for this session.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Configure', exact: true })).toHaveCount(1);
  expect(await page.evaluate(() => matchMedia('(pointer: fine)').matches)).toBe(true);
  expect(await controlHeight(page.getByRole('button', { name: 'Show sidebar' }))).toBe(32);
  expect(await controlHeight(page.getByRole('button', { name: 'Send' }))).toBe(32);
  expect(await controlHeight(page.getByRole('button', { name: 'Configure', exact: true }))).toBe(
    28,
  );

  await message.fill('Draft in production');
  await page.getByRole('button', { name: 'Show sidebar' }).click();
  let nav = page.getByRole('navigation', { name: 'Sessions and navigation' });
  await expect(nav).toBeVisible();
  expect(await controlHeight(nav.getByRole('button', { name: 'New session' }))).toBe(28);
  expect(await controlHeight(nav.getByRole('button', { name: 'Search sessions' }))).toBe(28);
  await expect(nav.getByRole('button', { name: /^(Practice|Placement)$/ })).toHaveCount(0);
  for (const label of ['Session workspace', 'Graph', 'Settings']) {
    expect(await controlHeight(nav.getByRole('button', { name: label, exact: true }))).toBe(32);
  }

  await page.getByRole('button', { name: 'Configure', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/models$/);
  await expect(page.getByRole('heading', { name: 'Model configuration' })).toBeVisible();
  await expect(page.getByText(/No model providers are connected yet/i)).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Settings / Models' })).toBeFocused();
  expect(await controlHeight(page.getByRole('button', { name: 'Close', exact: true }))).toBe(28);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(message).toHaveValue('Draft in production');
  await expect(page.getByRole('button', { name: 'Configure', exact: true })).toBeFocused();
  await expect(page.getByRole('button', { name: /^Model: / })).toHaveCount(0);

  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('.bg-surface0').first()).toHaveCSS('background-color', DARK_SURFACE);
  await expect(nav).toBeVisible();
  nav = page.getByRole('navigation', { name: 'Sessions and navigation' });
  await nav.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/models$/);
  await expect(page.locator('.bg-surface0').first()).toHaveCSS('background-color', DARK_SURFACE);
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('.bg-surface0').first()).toHaveCSS('background-color', LIGHT_SURFACE);
  expect(calls).toEqual([]);
});

test('direct reading load keeps the first tab stop on settings search', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 760 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/settings/reading');
  await expect(page.getByRole('heading', { name: 'Reading preferences' })).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('textbox', { name: 'Search settings' })).toBeFocused();
});
