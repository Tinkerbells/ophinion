import { expect, test } from '@playwright/test';
import { openWorkspaceStory } from './support';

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
  const card = dialog.locator('.bg-surface1').first();
  await expect(card).toHaveCSS('border-bottom-left-radius', '16px');
  expect((await card.boundingBox())?.width).toBe(540);

  await page.setViewportSize({ width: 599, height: 760 });
  await expect(note).toHaveValue('Draft survives resize');
  await expect(note).toBeFocused();
  await expect(card).toHaveCSS('border-bottom-left-radius', '0px');
  const compactBox = await card.boundingBox();
  expect(compactBox?.width).toBe(599);
  expect(compactBox?.x).toBe(0);

  await page.setViewportSize({ width: 600, height: 760 });
  await expect(note).toHaveValue('Draft survives resize');
  await expect(note).toBeFocused();
  await expect(card).toHaveCSS('border-bottom-left-radius', '16px');
  const wideBox = await card.boundingBox();
  expect(wideBox?.width).toBe(540);
  expect(wideBox?.x).toBe(30);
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
