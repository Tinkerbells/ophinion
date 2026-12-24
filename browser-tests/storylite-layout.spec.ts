import { expect, test } from '@playwright/test';
import { doubleInlineText, expectNoHorizontalScroll, openWorkspaceStory } from './support';

test('wide fine-pointer layout shows both panes with aligned 32-unit controls', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1000, height: 760 });
  await openWorkspaceStory(page);
  await expect(page.getByRole('heading', { name: 'Stale note' })).toBeVisible();
  expect(await page.getByRole('main').count()).toBeGreaterThanOrEqual(1);
  expect(await page.evaluate(() => matchMedia('(pointer: fine)').matches)).toBe(true);
  await expect(page.getByRole('radio', { name: 'Light' })).toHaveCSS('min-height', '32px');
  expect((await page.getByRole('radio', { name: 'Light' }).boundingBox())?.height).toBe(32);
  expect(
    (await page.getByRole('textbox', { name: 'Search examples' }).locator('..').boundingBox())
      ?.height,
  ).toBe(32);
  expect((await page.getByRole('button', { name: 'Stale note' }).boundingBox())?.height).toBe(32);
  expect((await page.getByRole('button', { name: 'Review draft' }).boundingBox())?.height).toBe(32);
  expect(
    (await page.getByRole('button', { name: 'Clear composer draft' }).boundingBox())?.width,
  ).toBe(32);
  await expectNoHorizontalScroll(page);
});

test('compact layout shows one pane with back navigation and touch targets', async ({ page }) => {
  await page.setViewportSize({ width: 599, height: 760 });
  await openWorkspaceStory(page);
  await expect(page.getByRole('heading', { name: 'Stale note' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Rejected change' }).click();
  await expect(page.getByRole('heading', { name: 'Rejected change' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Workspace preview' })).toHaveCount(0);
  const back = page.getByRole('button', { name: 'Back' });
  await expect(back).toBeVisible();
  expect((await back.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  expect((await page.getByRole('button', { name: 'Review draft' }).boundingBox())?.height).toBe(44);
  expect(
    (await page.getByRole('textbox', { name: 'Composer draft' }).locator('..').boundingBox())
      ?.height,
  ).toBeGreaterThanOrEqual(44);
  await back.click();
  await expect(page.getByRole('heading', { name: 'Workspace preview' })).toBeVisible();
  const row = page.getByRole('button', { name: 'Stale note' });
  expect((await row.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  expect((await page.getByRole('radio', { name: 'Light' }).boundingBox())?.height).toBe(44);
  expect(
    (await page.getByRole('textbox', { name: 'Search examples' }).locator('..').boundingBox())
      ?.height,
  ).toBe(44);
  await expectNoHorizontalScroll(page);
});

test.describe('wide touch tablet', () => {
  test.use({ viewport: { width: 900, height: 700 }, hasTouch: true });

  test('keeps both panes and full touch targets on coarse input', async ({ page }) => {
    await openWorkspaceStory(page);
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    await expect(page.getByRole('heading', { name: 'Stale note' })).toBeVisible();
    expect((await page.getByRole('radio', { name: 'Light' }).boundingBox())?.height).toBe(44);
    expect((await page.getByRole('button', { name: 'Stale note' }).boundingBox())?.height).toBe(44);
    expect((await page.getByRole('button', { name: 'Review draft' }).boundingBox())?.height).toBe(
      44,
    );
    expect(
      (await page.getByRole('button', { name: 'Clear composer draft' }).boundingBox())?.width,
    ).toBe(44);
    expect(
      (await page.getByRole('textbox', { name: 'Search examples' }).locator('..').boundingBox())
        ?.height,
    ).toBe(44);
    await expectNoHorizontalScroll(page);
  });
});

test('320-unit width with doubled text wraps labels and actions without horizontal scrolling', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await openWorkspaceStory(page);
  await doubleInlineText(page);
  await expectNoHorizontalScroll(page);
  await page.getByRole('button', { name: 'Rejected change' }).click();
  await expect(page.getByRole('heading', { name: 'Rejected change' })).toBeVisible();
  await doubleInlineText(page);
  await expect(page.getByRole('button', { name: 'Review draft' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Clear composer draft' })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.getByRole('button', { name: 'Review draft' }).click();
  await expect(page.getByRole('dialog', { name: 'Review draft' })).toBeVisible();
  await doubleInlineText(page);
  const card = page.locator('dialog[open] .bg-surface1').first();
  expect((await card.boundingBox())?.width).toBe(320);
  await expectNoHorizontalScroll(page);
  const dialogOverflow = await page
    .locator('dialog[open]')
    .evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(dialogOverflow).toBeLessThanOrEqual(1);
  await expect(
    page
      .getByRole('dialog', { name: 'Review draft' })
      .getByRole('button', { name: 'Close' })
      .first(),
  ).toBeVisible();
  await page.keyboard.press('Escape');
});
