import { expect, test } from '@playwright/test';
import { openWorkspaceStory } from './support';

test('search filters examples, shows an empty result and clears with its labeled action', async ({
  page,
}) => {
  await openWorkspaceStory(page);
  const search = page.getByRole('textbox', { name: 'Search examples' });
  await search.fill('rejected');
  await expect(page.getByRole('button', { name: 'Rejected change' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stale note' })).toHaveCount(0);

  await search.fill('nothing matches this');
  await expect(page.getByText('No matching examples')).toBeVisible();
  await expect(
    page.getByText('Try a different word or clear the search to see every state.'),
  ).toBeVisible();

  const clear = page.getByRole('button', { name: 'Clear Search examples' });
  await expect(clear).toBeVisible();
  await clear.click();
  await expect(search).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Stale note' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Empty list' })).toBeVisible();
});

test('segmented choice follows focus with arrow, Home and End keys', async ({ page }) => {
  await openWorkspaceStory(page);
  const light = page.getByRole('radio', { name: 'Light' });
  await light.focus();
  await expect(light).toHaveAttribute('aria-checked', 'true');
  await expect(light).toHaveAttribute('tabindex', '0');
  expect(await light.evaluate((el) => getComputedStyle(el).boxShadow)).not.toBe('none');

  await page.keyboard.press('ArrowRight');
  const dark = page.getByRole('radio', { name: 'Dark' });
  await expect(dark).toBeFocused();
  await expect(dark).toHaveAttribute('aria-checked', 'true');
  await expect(light).toHaveAttribute('aria-checked', 'false');
  await expect(light).toHaveAttribute('tabindex', '-1');
  expect(await dark.evaluate((el) => getComputedStyle(el).boxShadow)).not.toBe('none');

  await page.keyboard.press('End');
  await expect(page.getByRole('radio', { name: 'Paper' })).toBeFocused();
  await expect(page.getByRole('radio', { name: 'Paper' })).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Home');
  await expect(page.getByRole('radio', { name: 'System' })).toBeFocused();
  await expect(page.getByRole('radio', { name: 'System' })).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByRole('radio', { name: 'Paper' })).toBeFocused();
  await expect(page.getByRole('radio', { name: 'Paper' })).toHaveAttribute('aria-checked', 'true');
  await light.focus();
  await page.keyboard.press('Enter');
  await expect(light).toHaveAttribute('aria-checked', 'true');
  await dark.focus();
  await page.keyboard.press('Space');
  await expect(dark).toHaveAttribute('aria-checked', 'true');
});

test('busy and disabled actions keep their name and bounds and block repeat presses', async ({
  page,
}) => {
  await openWorkspaceStory(page);
  const save = page.getByRole('button', { name: 'Save example' });
  const disabled = page.getByRole('button', { name: 'Disabled action' });
  const attempts = page.getByText(/Recorded attempts:/);
  await expect(disabled).toBeDisabled();
  await expect(disabled).toHaveCSS('opacity', '0.5');
  const saveColors = await save.evaluate((element) => {
    const style = getComputedStyle(element);
    return { backgroundColor: style.backgroundColor, color: style.color };
  });
  const disabledColors = await disabled.evaluate((element) => {
    const style = getComputedStyle(element);
    return { backgroundColor: style.backgroundColor, color: style.color };
  });
  expect(disabledColors.backgroundColor).toBe(saveColors.backgroundColor);
  expect(disabledColors.color).toBe(saveColors.color);
  await disabled.hover();
  expect(await disabled.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(
    saveColors.backgroundColor,
  );
  const before = await save.boundingBox();
  expect(before).not.toBeNull();
  const disabledBox = await disabled.boundingBox();
  expect(disabledBox).not.toBeNull();
  await save.click();
  await expect(attempts).toHaveText('Recorded attempts: 1');
  await page.mouse.click(
    disabledBox.x + disabledBox.width / 2,
    disabledBox.y + disabledBox.height / 2,
  );
  await expect(attempts).toHaveText('Recorded attempts: 1');

  await page.getByRole('button', { name: 'Show saving' }).click();
  await expect(save).toHaveAttribute('aria-busy', 'true');
  await expect(save).toBeDisabled();
  await expect(save).toHaveAccessibleName('Save example');
  const busyBox = await save.boundingBox();
  expect(busyBox).not.toBeNull();
  if (before && busyBox) {
    expect(Math.abs(busyBox.width - before.width)).toBeLessThan(0.5);
    expect(Math.abs(busyBox.height - before.height)).toBeLessThan(0.5);
  }
  if (busyBox) {
    await page.mouse.click(busyBox.x + busyBox.width / 2, busyBox.y + busyBox.height / 2);
  }
  await expect(attempts).toHaveText('Recorded attempts: 1');
  await page.getByRole('button', { name: 'Finish save' }).click();
  await save.click();
  await expect(attempts).toHaveText('Recorded attempts: 2');
});

test('feedback examples distinguish states by text and use safe rejection copy', async ({
  page,
}) => {
  await openWorkspaceStory(page);
  await expect(page.getByText('Stale', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stale note' })).toHaveAttribute(
    'aria-current',
    'true',
  );
  await expect(page.getByRole('alert')).toContainText('Showing the last confirmed copy');

  await page.getByRole('button', { name: 'Unconfirmed change' }).click();
  await expect(page.getByRole('button', { name: 'Unconfirmed change' })).toHaveAttribute(
    'aria-current',
    'true',
  );
  await expect(page.getByRole('button', { name: 'Stale note' })).not.toHaveAttribute(
    'aria-current',
    'true',
  );
  await expect(page.getByText('Unconfirmed', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('Visible but not saved yet');

  await page.getByRole('button', { name: 'Rejected change' }).click();
  await expect(page.getByText('Rejected', { exact: true })).toBeVisible();
  const rejected = page.getByRole('alert');
  await expect(rejected).toContainText('The change was not saved');
  await expect(rejected).toContainText('Reason: a newer version of this note exists.');
  await expect(rejected).not.toContainText(/TypeError|stack trace|Exception/i);

  await page.getByRole('button', { name: 'Unavailable service' }).click();
  await expect(page.getByText('Error', { exact: true })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('Could not load this section');

  await page.getByRole('button', { name: 'Loading notes' }).click();
  const progress = page.getByRole('progressbar', { name: 'Loading saved notes' });
  await expect(progress).toBeVisible();
  await expect(progress).toHaveAttribute('aria-busy', 'true');
  await expect(page.getByText('Loading saved notes')).toBeVisible();

  await page.getByRole('button', { name: 'Empty list' }).click();
  await expect(page.getByRole('heading', { name: 'Empty list' })).toBeVisible();
  await expect(page.getByText('Nothing saved yet')).toBeVisible();
  await expect(
    page.getByText('Add your first note to see it here. This list works without a connection.'),
  ).toBeVisible();
});

test('hover, selection and keyboard focus stay independent and rows keep their geometry', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1000, height: 760 });
  await openWorkspaceStory(page);
  const selected = page.getByRole('button', { name: 'Stale note' });
  const hovered = page.getByRole('button', { name: 'Unconfirmed change' });
  const other = page.getByRole('button', { name: 'Rejected change' });
  const rows = [selected, hovered, other];
  const before = await Promise.all(rows.map((row) => row.boundingBox()));
  await expect(selected).toHaveAttribute('aria-current', 'true');
  const selectedBackground = await selected.evaluate(
    (element) => getComputedStyle(element).backgroundColor,
  );
  const restBackground = await hovered.evaluate(
    (element) => getComputedStyle(element).backgroundColor,
  );
  await hovered.hover();
  await expect
    .poll(() => hovered.evaluate((element) => getComputedStyle(element).backgroundColor))
    .not.toBe(restBackground);
  await hovered.evaluate((element) =>
    Promise.all(element.getAnimations().map((animation) => animation.finished)),
  );
  const hoverBackground = await hovered.evaluate(
    (element) => getComputedStyle(element).backgroundColor,
  );
  expect(hoverBackground).not.toBe(selectedBackground);
  await expect(selected).toHaveAttribute('aria-current', 'true');

  await selected.focus();
  await expect(selected).toBeFocused();
  expect(await selected.evaluate((element) => getComputedStyle(element).boxShadow)).not.toBe(
    'none',
  );
  await expect(selected).toHaveCSS('background-color', selectedBackground);
  expect(await hovered.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(
    hoverBackground,
  );

  await page.keyboard.press('Tab');
  await expect(hovered).toBeFocused();
  expect(await hovered.evaluate((element) => getComputedStyle(element).boxShadow)).not.toBe('none');
  expect(await selected.evaluate((element) => getComputedStyle(element).boxShadow)).toBe('none');
  await expect(selected).toHaveCSS('background-color', selectedBackground);
  await expect(selected.locator('svg')).toHaveCount(1);
  await expect(hovered.locator('svg')).toHaveCount(0);

  await hovered.click();
  await expect(hovered).toHaveAttribute('aria-current', 'true');
  await expect(selected).not.toHaveAttribute('aria-current', 'true');
  await hovered.evaluate((element) =>
    Promise.all(element.getAnimations().map((animation) => animation.finished)),
  );
  const after = await Promise.all(rows.map((row) => row.boundingBox()));
  for (const [index, box] of after.entries()) {
    const original = before[index];
    expect(original).not.toBeNull();
    expect(box).not.toBeNull();
    if (original && box) {
      expect(Math.abs(box.x - original.x)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(box.y - original.y)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(box.width - original.width)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(box.height - original.height)).toBeLessThanOrEqual(0.5);
    }
  }
});

test('system and paper appearances resolve through the appearance control', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await openWorkspaceStory(page);
  const surface = page.locator('.bg-surface0').first();
  await page.getByRole('radio', { name: 'System' }).click();
  const systemDark = await surface.evaluate((element) => getComputedStyle(element).backgroundColor);
  await page.getByRole('radio', { name: 'Dark' }).click();
  const dark = await surface.evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(systemDark).toBe(dark);

  await page.emulateMedia({ colorScheme: 'light' });
  await page.getByRole('radio', { name: 'System' }).click();
  const systemLight = await surface.evaluate(
    (element) => getComputedStyle(element).backgroundColor,
  );
  await page.getByRole('radio', { name: 'Light' }).click();
  const light = await surface.evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(systemLight).toBe(light);
  expect(light).not.toBe(dark);

  await page.getByRole('radio', { name: 'Paper' }).click();
  const paper = await surface.evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(paper).not.toBe(light);
  expect(paper).not.toBe(dark);
  const channels = paper.match(/\d+/g)?.map(Number) ?? [];
  expect(channels[0]).toBeGreaterThan(channels[2] ?? 0);
});

test('overlay controls update with paper and dark appearance while keeping focus', async ({
  page,
}) => {
  await openWorkspaceStory(page);
  await page.getByRole('button', { name: 'Review draft' }).click();
  const dialog = page.getByRole('dialog', { name: 'Review draft' });
  const card = dialog.getByTestId('adaptive-modal-sheet-surface');
  const paper = dialog.getByRole('radio', { name: 'Paper' });
  await paper.click();
  await expect(paper).toBeFocused();
  await expect(paper).toHaveAttribute('aria-checked', 'true');
  const paperOption = await paper.evaluate((element) => {
    const style = getComputedStyle(element);
    return { backgroundColor: style.backgroundColor, borderColor: style.borderColor };
  });
  const paperCard = await card.evaluate((element) => getComputedStyle(element).backgroundColor);

  await page.keyboard.press('ArrowLeft');
  const dark = dialog.getByRole('radio', { name: 'Dark' });
  await expect(dark).toBeFocused();
  await expect(dark).toHaveAttribute('aria-checked', 'true');
  await expect(paper).toHaveAttribute('aria-checked', 'false');
  const darkOption = await dark.evaluate((element) => {
    const style = getComputedStyle(element);
    return { backgroundColor: style.backgroundColor, borderColor: style.borderColor };
  });
  expect(darkOption.backgroundColor).not.toBe(paperOption.backgroundColor);
  expect(await dark.evaluate((element) => getComputedStyle(element).boxShadow)).not.toBe('none');
  const darkCard = await card.evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(darkCard).not.toBe(paperCard);
});
