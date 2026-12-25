import { expect, test, type Locator, type Page } from '@playwright/test';
import { doubleInlineText, expectNoHorizontalScroll } from './support';

const ORIGINAL_SAMPLE =
  'High ridges catch passing clouds and turn them into rain, while snowfields slowly release meltwater into streams far below. A mountain shapes every valley it feeds and every field beyond its slopes.';
const LIGHT_SURFACE = 'rgb(250, 247, 241)';
const DARK_SURFACE = 'rgb(20, 25, 23)';

function screen(page: Page): Locator {
  return page.locator('.bg-surface0').first();
}

async function expectNoServiceCalls(calls: string[]) {
  expect(calls).toEqual([]);
}

test('reading destination shows preferences without service calls', async ({ page }) => {
  const calls: string[] = [];
  page.on('request', (request) => {
    if (request.resourceType() === 'fetch' || request.resourceType() === 'xhr') {
      calls.push(`request:${request.url()}`);
    }
  });
  page.on('websocket', (socket) => calls.push(`websocket:${socket.url()}`));
  await page.setViewportSize({ width: 1000, height: 760 });
  await page.goto('/settings/reading');
  await expect(page.getByRole('heading', { name: 'Reading preferences' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Appearance' })).toBeVisible();
  await expect(
    page.getByText(
      'Applied for this session only. These preferences reset when you close the app.',
    ),
  ).toBeVisible();
  const paragraph = page.getByText(ORIGINAL_SAMPLE, { exact: true });
  await expect(paragraph).toBeVisible();
  expect((await paragraph.boundingBox())?.width).toBeLessThanOrEqual(510);
  await expect(
    page.getByText(
      'Water returns to the sky as vapour, gathers into clouds, and falls again on the same high ridges. Each cycle links summit to river, river to sea, and sea back to mountain rain.',
    ),
  ).toBeVisible();
  await expect(page.getByRole('main')).toHaveCount(1);
  await expectNoServiceCalls(calls);
});

test('apply replaces appearance, text size and sample together and reopen shows applied values', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1000, height: 760 });
  await page.goto('/settings/reading');
  const opener = page.getByRole('button', { name: 'Edit preferences' });
  await opener.click();
  const dialog = page.getByRole('dialog', { name: 'Edit reading preferences' });
  await expect(dialog).toBeVisible();
  const sample = dialog.getByRole('textbox', { name: 'Reading sample' });
  await dialog.getByRole('radio', { name: 'Dark' }).click();
  await dialog.getByRole('radio', { name: 'Larger' }).click();
  await sample.fill('A quiet dawn over the ridge.\n\nSnow keeps the path cold.');
  await dialog.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(screen(page)).toHaveCSS('background-color', DARK_SURFACE);
  await expect(page.getByText('Dark', { exact: true })).toBeVisible();
  await expect(page.getByText('Larger', { exact: true })).toBeVisible();
  await expect(page.getByText('A quiet dawn over the ridge.', { exact: true })).toBeVisible();
  await expect(page.getByText('Snow keeps the path cold.', { exact: true })).toBeVisible();
  await expect(opener).toBeFocused();

  await opener.click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('radio', { name: 'Dark' })).toHaveAttribute('aria-checked', 'true');
  await expect(dialog.getByRole('radio', { name: 'Larger' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expect(sample).toHaveValue('A quiet dawn over the ridge.\n\nSnow keeps the path cold.');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test('blank reading sample keeps the draft, links the error and accepts a correction', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1000, height: 760 });
  await page.goto('/settings/reading');
  await page.getByRole('button', { name: 'Edit preferences' }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit reading preferences' });
  const sample = dialog.getByRole('textbox', { name: 'Reading sample' });
  await sample.fill('   \n\t  ');
  await dialog.getByRole('button', { name: 'Apply' }).click();
  await expect(dialog).toBeVisible();
  await expect(sample).toHaveAttribute('aria-invalid', 'true');
  const describedBy = await sample.getAttribute('aria-describedby');
  expect(describedBy).toBeTruthy();
  await expect(dialog.getByRole('alert')).toHaveText('Enter a reading sample before applying.');
  const description = dialog.locator(`#${describedBy}`);
  await expect(description).toHaveText('Enter a reading sample before applying.');
  await expect(sample).toHaveValue('   \n\t  ');

  await sample.fill('Recovered passage for the session.');
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await expect(sample).not.toHaveAttribute('aria-invalid', 'true');
  await dialog.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('Recovered passage for the session.', { exact: true })).toBeVisible();
});

test('dirty cancel confirmation keeps editing on Escape or Keep editing and discards all values together', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1000, height: 760 });
  await page.goto('/settings/reading');
  await page.getByRole('button', { name: 'Edit preferences' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit reading preferences' });
  const sample = editor.getByRole('textbox', { name: 'Reading sample' });
  await editor.getByRole('radio', { name: 'Paper' }).click();
  await editor.getByRole('radio', { name: 'Larger' }).click();
  await sample.fill('Discard this passage.');
  await editor.getByRole('button', { name: 'Cancel' }).click();
  const confirm = page.getByRole('dialog', { name: 'Discard changes?' });
  await expect(confirm).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(2);
  await expect(page.getByRole('dialog', { name: 'Edit reading preferences' })).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  await expect(editor).toBeVisible();
  await expect(sample).toHaveValue('Discard this passage.');
  await expect(editor.getByRole('radio', { name: 'Paper' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expect(editor.getByRole('button', { name: 'Cancel' })).toBeFocused();

  await editor.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: 'Keep editing' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(editor).toBeVisible();
  await expect(sample).toHaveValue('Discard this passage.');
  await expect(editor.getByRole('button', { name: 'Cancel' })).toBeFocused();

  await editor.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toBeVisible();
  const topLabel = await page.locator('dialog[open]').last().getAttribute('aria-labelledby');
  for (let index = 0; index < 5; index += 1) {
    await page.keyboard.press('Tab');
    const stillTop = await page.evaluate(
      (label) =>
        document.activeElement?.closest('dialog[open]')?.getAttribute('aria-labelledby') === label,
      topLabel,
    );
    expect(stillTop).toBe(true);
  }
  await confirm.getByRole('button', { name: 'Discard changes' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(screen(page)).toHaveCSS('background-color', LIGHT_SURFACE);
  await expect(page.getByText('System', { exact: true })).toBeVisible();
  await expect(page.getByText('Standard', { exact: true })).toBeVisible();
  await expect(page.getByText(ORIGINAL_SAMPLE, { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Appearance' })).toBeFocused();
});

test('compact navigation keeps selection across the 599/600 boundary and preserves an open draft', async ({
  page,
}) => {
  await page.setViewportSize({ width: 599, height: 760 });
  await page.goto('/settings/reading');
  await expect(
    page.getByRole('heading', { name: 'Reading preferences', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Appearance' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Appearance' }).click();
  await expect(page.getByRole('heading', { name: 'Appearance' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Reading preferences', exact: true })).toHaveCount(
    0,
  );
  await expect(page.getByRole('button', { name: 'Back' })).toBeVisible();

  await page.getByRole('button', { name: 'Edit preferences' }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit reading preferences' });
  const sample = dialog.getByRole('textbox', { name: 'Reading sample' });
  await sample.fill('Draft across resize');
  await sample.focus();
  const card = dialog.getByTestId('adaptive-modal-sheet-surface');
  await expect(card).toHaveCSS('border-bottom-left-radius', '0px');

  await page.setViewportSize({ width: 600, height: 760 });
  await expect(sample).toHaveValue('Draft across resize');
  await expect(sample).toBeFocused();
  await expect(card).toHaveCSS('border-bottom-left-radius', '12px');
  await expect(
    page.getByRole('heading', { name: 'Reading preferences', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Appearance' })).toBeVisible();

  await page.setViewportSize({ width: 599, height: 760 });
  await expect(sample).toHaveValue('Draft across resize');
  await expect(sample).toBeFocused();
  await expect(card).toHaveCSS('border-bottom-left-radius', '0px');
  await expect(page.getByRole('heading', { name: 'Appearance' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Reading preferences', exact: true })).toHaveCount(
    0,
  );

  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await page
    .getByRole('dialog', { name: 'Discard changes?' })
    .getByRole('button', { name: 'Discard changes' })
    .click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Appearance' })).toBeVisible();
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByRole('heading', { name: 'Reading preferences' })).toBeVisible();
});

test('keyboard-only flow completes an edit and applies it', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 760 });
  await page.goto('/settings/reading');
  await expect(page.getByRole('heading', { name: 'Reading preferences' })).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Show sidebar' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Appearance' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Reading' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Edit preferences' })).toBeFocused();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Edit reading preferences' });
  await expect(dialog).toBeVisible();

  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('radio', { name: 'System' })).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(dialog.getByRole('radio', { name: 'Dark' })).toBeFocused();
  await expect(dialog.getByRole('radio', { name: 'Dark' })).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('radio', { name: 'Standard' })).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(dialog.getByRole('radio', { name: 'Larger' })).toBeFocused();
  await page.keyboard.press('Tab');
  const sample = dialog.getByRole('textbox', { name: 'Reading sample' });
  await expect(sample).toBeFocused();
  await page.keyboard.press('Control+A');
  await page.keyboard.type('Keyboard passage.');
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: 'Apply' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('Dark', { exact: true })).toBeVisible();
  await expect(page.getByText('Larger', { exact: true })).toBeVisible();
  await expect(page.getByText('Keyboard passage.', { exact: true })).toBeVisible();
  await expect(screen(page)).toHaveCSS('background-color', DARK_SURFACE);
  await expect(page.getByRole('button', { name: 'Edit preferences' })).toBeFocused();
});

test('compact 320-unit width with doubled text reflows without horizontal scrolling', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto('/settings/reading');
  await expectNoHorizontalScroll(page);
  await doubleInlineText(page);
  await page.getByRole('button', { name: 'Appearance' }).click();
  await expect(page.getByRole('heading', { name: 'Appearance' })).toBeVisible();
  await doubleInlineText(page);
  await expectNoHorizontalScroll(page);
  await page.getByRole('button', { name: 'Edit preferences' }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit reading preferences' });
  await expect(dialog).toBeVisible();
  await doubleInlineText(page);
  const card = dialog.getByTestId('adaptive-modal-sheet-surface');
  expect((await card.boundingBox())?.width).toBe(320);
  await expect(dialog.getByRole('button', { name: 'Apply' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeVisible();
  await expect(dialog.getByRole('radio', { name: 'System' })).toBeVisible();
  const sample = dialog.getByRole('textbox', { name: 'Reading sample' });
  await sample.fill('   ');
  await dialog.getByRole('button', { name: 'Apply' }).click();
  const error = dialog.getByRole('alert');
  await expect(error).toHaveText('Enter a reading sample before applying.');
  const errorBox = await error.boundingBox();
  expect(errorBox).not.toBeNull();
  if (errorBox) expect(errorBox.x + errorBox.width).toBeLessThanOrEqual(321);
  await expectNoHorizontalScroll(page);
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await page
    .getByRole('dialog', { name: 'Discard changes?' })
    .getByRole('button', { name: 'Discard changes' })
    .click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test.describe('wide touch tablet', () => {
  test.use({ viewport: { width: 900, height: 700 }, hasTouch: true });

  test('shows both reading panes with 44-unit controls', async ({ page }) => {
    await page.goto('/settings/reading');
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    await expect(page.getByRole('heading', { name: 'Reading preferences' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Appearance' })).toBeVisible();
    expect(
      (await page.getByRole('button', { name: 'Edit preferences' }).boundingBox())?.height,
    ).toBe(44);
    expect((await page.getByRole('button', { name: 'Appearance' }).boundingBox())?.height).toBe(44);
    await page.getByRole('button', { name: 'Edit preferences' }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit reading preferences' });
    expect((await dialog.getByRole('button', { name: 'Apply' }).boundingBox())?.height).toBe(44);
    expect((await dialog.getByRole('radio', { name: 'System' }).boundingBox())?.height).toBe(44);
    expect(
      (await dialog.getByRole('textbox', { name: 'Reading sample' }).locator('..').boundingBox())
        ?.height,
    ).toBeGreaterThanOrEqual(44);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });
});

test('story previews are not part of the production application', async ({ page }) => {
  await page.goto('/gallery');
  await expect(page.getByRole('heading', { name: 'Workspace preview' })).toHaveCount(0);
  await expect(page.getByText('Review draft')).toHaveCount(0);
});
