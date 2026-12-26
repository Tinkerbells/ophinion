import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll } from './support';

for (const width of [320, 390, 599, 600, 844, 1280, 1920]) {
  test(`settings routes fit at ${width} and return to the workspace`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 844 ? 390 : 844 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/');
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await button('Show sidebar').click();
    await button('Settings').click();
    if (width < 600) await button('Models').click();
    else await expect(page.getByRole('dialog', { name: 'Settings / Models' })).toBeVisible();
    await expect(page.getByLabel('Daemon endpoint')).toBeVisible();
    await expectNoHorizontalScroll(page);
    if (width < 600) await button('Back to settings').click();
    await button('Appearance').click();
    await button('Dark').click();
    await expect(button('Dark')).toHaveAttribute('aria-current', 'true');
    await button('Advanced').click();
    await page.getByRole('switch', { name: 'Separate fonts' }).click();
    await page.getByRole('button', { name: /^Prompt font size:/ }).click();
    await page.getByRole('option', { name: '18 px', exact: true }).click();
    await expectNoHorizontalScroll(page);
    for (const box of await page
      .getByRole('button')
      .evaluateAll((nodes) =>
        nodes
          .filter((n) => !n.closest('[aria-hidden="true"]') && n.getClientRects().length)
          .map((n) => n.getBoundingClientRect().right),
      ))
      expect(box).toBeLessThanOrEqual(width + 1);
    if (width < 600) {
      await button('Back to settings').click();
      await button('Close settings').click();
    } else await page.keyboard.press('Escape');
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole('textbox', { name: 'Message' })).toHaveCSS('font-size', '18px');
  });
}

test('appearance remembers the light palette and validates manual font choices', async ({
  page,
}) => {
  await page.goto('/settings/appearance');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('Paper').click();
  await button('Dark').click();
  await button('Light').click();
  await expect(button('Paper')).toHaveAttribute('aria-current', 'true');
  const family = page.getByRole('textbox', { name: 'Monospace font family' });
  await family.fill('serif');
  await family.press('Enter');
  await expect(page.getByText('Choose a fixed-width font, such as monospace.')).toBeVisible();
  await family.press('Escape');
  await expect(family).toHaveValue('');
  await family.fill('monospace');
  await family.press('Enter');
  await button('Reset monospace font to default').click();
  await expect(family).toHaveValue('');
});
