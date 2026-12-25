import { expect, test, type Page } from '@playwright/test';
import { openWorkspaceStory } from './support';

const SURFACE = 'adaptive-modal-sheet-surface';

async function openOverlayStory(page: Page) {
  await page.goto('/#/canvas/stories-overlay--default');
  await expect(page.getByRole('button', { name: 'Open sheet' })).toBeVisible();
}

async function dragHandle(page: Page, deltaY: number) {
  const handle = page.getByTestId('sheet-handle');
  const box = await handle.boundingBox();
  if (!box) throw new Error('Sheet handle is not visible');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + deltaY, { steps: 10 });
  await page.mouse.up();
}

test('overlay confines focus, closes on Escape and returns focus to its opener', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1000, height: 760 });
  await openWorkspaceStory(page);
  const opener = page.getByRole('button', { name: 'Review draft' });
  await opener.click();
  const dialog = page.getByRole('dialog', { name: 'Review draft' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'Review draft' })).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: 'Close' }).first()).toBeFocused();

  for (let index = 0; index < 9; index += 1) {
    await page.keyboard.press('Tab');
    const inside = await page.evaluate(
      () => document.activeElement?.closest('dialog[open]') !== null,
    );
    expect(inside).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test('desktop dialog matches Paseo geometry and 160ms fade-only motion', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 760 });
  await openWorkspaceStory(page);
  await page.getByRole('button', { name: 'Review draft' }).click();
  const dialog = page.getByRole('dialog', { name: 'Review draft' });
  const surface = dialog.getByTestId(SURFACE);
  const layer = dialog.getByTestId('adaptive-modal-sheet-layer');
  const backdrop = dialog.getByTestId('adaptive-modal-sheet-backdrop');
  await expect(dialog).toBeVisible();

  await expect(surface).toHaveCSS('max-width', '520px');
  await expect(surface).toHaveCSS('max-height', '85%');
  await expect(surface).toHaveCSS('border-bottom-left-radius', '12px');
  await expect(layer).toHaveCSS('padding-top', '24px');
  await expect(layer).toHaveCSS('transition-duration', '0.16s');
  await expect(layer).toHaveCSS('transition-property', 'opacity');
  await expect(layer).toHaveCSS('transform', 'none');
  await expect(surface).toHaveCSS('transform', 'none');
  await expect(backdrop).toHaveCSS('transition-duration', '0.16s');
  await expect
    .poll(async () => backdrop.evaluate((node) => getComputedStyle(node).opacity))
    .toBe('0.55');

  const box = await surface.boundingBox();
  expect(box?.width).toBe(520);
  expect(box?.x).toBe(240);
  expect((box?.height ?? 0) <= 760 * 0.85).toBe(true);

  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('overlay stays mounted across compact and wide resize with draft and focus intact', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1000, height: 760 });
  await openWorkspaceStory(page);
  await page.getByRole('button', { name: 'Review draft' }).click();
  const dialog = page.getByRole('dialog', { name: 'Review draft' });
  const note = dialog.getByRole('textbox', { name: 'Review note' });
  await note.fill('Draft survives resize');
  await note.focus();
  const surface = dialog.getByTestId(SURFACE);
  await expect(surface).toHaveCSS('border-bottom-left-radius', '12px');
  expect((await surface.boundingBox())?.width).toBe(520);

  await page.setViewportSize({ width: 599, height: 760 });
  await expect(note).toHaveValue('Draft survives resize');
  await expect(note).toBeFocused();
  await expect(surface).toHaveCSS('border-bottom-left-radius', '0px');
  await expect(surface).toHaveCSS('border-top-left-radius', '16px');
  await expect(surface).toHaveCSS('height', '494px');
  const compactBox = await surface.boundingBox();
  expect(compactBox?.width).toBe(599);
  expect(compactBox?.x).toBe(0);
  expect(compactBox?.y).toBe(266);
  await expect(dialog.getByTestId('adaptive-modal-sheet-backdrop')).toHaveCSS(
    'background-color',
    'rgb(10, 10, 10)',
  );

  await page.setViewportSize({ width: 600, height: 760 });
  await expect(note).toHaveValue('Draft survives resize');
  await expect(note).toBeFocused();
  await expect(surface).toHaveCSS('border-bottom-left-radius', '12px');
  const wideBox = await surface.boundingBox();
  expect(wideBox?.width).toBe(520);
  expect(wideBox?.x).toBe(40);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('clicking the backdrop requests close without altering the background draft', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1000, height: 760 });
  await openWorkspaceStory(page);
  const composer = page.getByRole('textbox', { name: 'Composer draft' });
  await composer.fill('Backdrop draft');
  await page.getByRole('button', { name: 'Review draft' }).click();
  const dialog = page.getByRole('dialog', { name: 'Review draft' });
  await expect(dialog).toBeVisible();
  await dialog.click({ position: { x: 5, y: 5 } });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(composer).toHaveValue('Backdrop draft');
  await expect(page.getByRole('button', { name: 'Review draft' })).toBeFocused();
});

test('compact sheet snaps between 65% and 90% and dismisses on pan down', async ({ page }) => {
  await page.setViewportSize({ width: 599, height: 760 });
  await openOverlayStory(page);
  const opener = page.getByRole('button', { name: 'Open sheet' });
  await opener.click();
  const dialog = page.getByRole('dialog', { name: 'Review draft' });
  const surface = dialog.getByTestId(SURFACE);
  await expect(surface).toHaveCSS('height', '494px');
  await expect(surface).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
  await expect(dialog.getByTestId('adaptive-modal-sheet-backdrop')).toHaveCSS('opacity', '0.45');
  await expect(page.getByTestId('sheet-handle')).toBeVisible();

  await dragHandle(page, -220);
  await expect(surface).toHaveCSS('height', '684px');

  // A fast down fling from 90% snaps to the lowest detent instead of dismissing.
  await dragHandle(page, 100);
  await expect(surface).toHaveCSS('height', '494px');

  await dragHandle(page, 400);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test('reduced motion keeps the compact sheet in place with a short opacity fade', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 599, height: 760 });
  await openOverlayStory(page);
  await page.getByRole('button', { name: 'Open sheet' }).click();
  const dialog = page.getByRole('dialog', { name: 'Review draft' });
  const surface = dialog.getByTestId(SURFACE);
  await expect(surface).toHaveCSS('transform', 'none');
  await expect(surface).toHaveCSS('transition-property', 'opacity');
  await expect(surface).toHaveCSS('transition-duration', '0.08s');
  await expect(surface).toHaveCSS('height', '494px');
  await expect(surface).toHaveCSS('transition-timing-function', 'cubic-bezier(0.22, 1, 0.36, 1)');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('nested overlay closes the top layer and restores focus through the stack', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1000, height: 760 });
  await openOverlayStory(page);
  const opener = page.getByRole('button', { name: 'Open sheet' });
  await opener.click();
  const parent = page.getByRole('dialog', { name: 'Review draft' });
  await parent.getByRole('button', { name: 'Discard' }).click();
  const child = page.getByRole('dialog', { name: 'Discard changes?' });
  await expect(child).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(2);

  await page.keyboard.press('Escape');
  await expect(child).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(1);
  await expect(parent.getByRole('button', { name: 'Discard' })).toBeFocused();

  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(opener).toBeFocused();
});
