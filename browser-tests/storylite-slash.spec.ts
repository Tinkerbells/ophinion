import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll } from './support';

const SHELL_STORY = '/#/canvas/stories-shell--default';
const EMPTY_STORY = '/#/canvas/stories-shell--empty-session';

test('composer slash palette filters, selects and leaves ordinary text alone', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto(SHELL_STORY);
  await expect(page.getByRole('heading', { name: 'Algebra foundations' })).toBeVisible();
  const message = page.getByRole('textbox', { name: 'Message' });
  const list = page.getByRole('listbox', { name: 'Slash commands' });

  await message.fill('/');
  await expect(list).toBeVisible();
  const option = list.getByRole('option', { name: /\/program/ });
  await expect(option).toBeVisible();
  await expect(option).toHaveAttribute('aria-selected', 'true');
  const menuBox = await list.boundingBox();
  const inputBox = await message.boundingBox();
  const optionBox = await option.boundingBox();
  expect(menuBox).not.toBeNull();
  expect(inputBox).not.toBeNull();
  expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(inputBox!.y);
  expect(menuBox!.width).toBeGreaterThan(inputBox!.width);
  expect(optionBox!.height).toBeLessThanOrEqual(44);

  await message.fill('/pr');
  await expect(option).toBeVisible();
  await message.fill('/program ');
  await expect(list).toHaveCount(0);
  await message.fill('/notes');
  await expect(list).toHaveCount(0);
  await expect(message).toHaveValue('/notes');

  await message.fill('/');
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(message).toHaveValue('/');

  await message.fill('/pr');
  await page.keyboard.press('Enter');
  await expect(list).toHaveCount(0);
  await expect(message).toHaveValue('/program ');
  await expect(message).toBeFocused();

  await message.fill('/');
  await list.getByRole('option', { name: /\/program/ }).click();
  await expect(list).toHaveCount(0);
  await expect(message).toHaveValue('/program ');
  await expect(message).toBeFocused();
});

test('compact slash palette fits the composer without horizontal scroll', async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 760 });
  await page.goto(EMPTY_STORY);
  await expect(page.getByRole('heading', { name: 'Empty session' })).toBeVisible();
  const message = page.getByRole('textbox', { name: 'Message' });
  await message.fill('/');
  const option = page.getByRole('listbox', { name: 'Slash commands' }).getByRole('option', {
    name: /\/program/,
  });
  await expect(option).toBeVisible();
  await expect(option).toBeInViewport();
  await expectNoHorizontalScroll(page);
  await page
    .getByRole('listbox', { name: 'Slash commands' })
    .getByRole('option', {
      name: /\/program/,
    })
    .click();
  await expect(message).toHaveValue('/program ');
});
