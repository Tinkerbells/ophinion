import { expect, test } from '@playwright/test';

const CHECKBOX = '/#/canvas/stories-checkbox--default';
const CHECKBOX_DISABLED = '/#/canvas/stories-checkbox--disabled';
const SWITCH = '/#/canvas/stories-switch--default';
const SWITCH_DISABLED = '/#/canvas/stories-switch--disabled';

test('checkbox toggles by pointer and keyboard with instant focus feedback', async ({ page }) => {
  await page.goto(CHECKBOX);
  const checkbox = page.getByRole('checkbox', { name: 'Show worked examples first' });
  const check = page.getByTestId('checkbox-worked-examples-check');

  await expect(checkbox).toBeVisible();
  await expect(checkbox).toHaveAttribute('aria-checked', 'false');
  expect(await check.evaluate((el) => getComputedStyle(el).transitionDuration)).not.toBe('0s');

  await checkbox.click();
  await expect(checkbox).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByText('1 of 2 selected. Changes stay in this preview.')).toBeVisible();
  await expect(check).toHaveCSS('opacity', '1');

  await checkbox.focus();
  expect(await checkbox.evaluate((el) => getComputedStyle(el).boxShadow)).not.toBe('none');

  await page.keyboard.press('Space');
  await expect(checkbox).toHaveAttribute('aria-checked', 'false');
  await page.keyboard.press('Enter');
  await expect(checkbox).toHaveAttribute('aria-checked', 'true');
});

test('disabled checkbox exposes its state and ignores pointer and keyboard input', async ({
  page,
}) => {
  await page.goto(CHECKBOX_DISABLED);
  const checkbox = page.getByRole('checkbox', { name: 'Show worked examples first' });
  await expect(checkbox).toBeVisible();
  await expect(checkbox).toHaveAttribute('aria-checked', 'false');
  await expect(checkbox).toHaveAttribute('aria-disabled', 'true');
  await expect(checkbox).toHaveAttribute('tabindex', '-1');

  const box = await checkbox.boundingBox();
  expect(box).not.toBeNull();
  if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(checkbox).toHaveAttribute('aria-checked', 'false');
  await checkbox.focus();
  await page.keyboard.press('Space');
  await expect(checkbox).toHaveAttribute('aria-checked', 'false');
  await page.keyboard.press('Enter');
  await expect(checkbox).toHaveAttribute('aria-checked', 'false');
});

test('switch moves its thumb by pointer and keyboard with instant focus feedback', async ({
  page,
}) => {
  await page.goto(SWITCH);
  const toggle = page.getByRole('switch', { name: 'Spaced repetition reminders' });
  const thumb = page.getByTestId('switch-reminders-thumb');
  const thumbOffset = () =>
    thumb.evaluate((el) => {
      const transform = getComputedStyle(el).transform;
      return transform === 'none' ? 0 : new DOMMatrixReadOnly(transform).m41;
    });

  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  expect(await thumb.evaluate((el) => getComputedStyle(el).transitionDuration)).not.toBe('0s');
  expect(await thumbOffset()).toBe(0);

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByText(/Reminders on/)).toBeVisible();
  await expect.poll(thumbOffset).toBe(20);

  await toggle.focus();
  expect(await toggle.evaluate((el) => getComputedStyle(el).boxShadow)).not.toBe('none');

  await page.keyboard.press('Space');
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect.poll(thumbOffset).toBe(0);
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect.poll(thumbOffset).toBe(20);
});

test('disabled switch exposes its state and ignores pointer and keyboard input', async ({
  page,
}) => {
  await page.goto(SWITCH_DISABLED);
  const toggle = page.getByRole('switch', { name: 'Spaced repetition reminders' });
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(toggle).toHaveAttribute('aria-disabled', 'true');
  await expect(toggle).toHaveAttribute('tabindex', '-1');

  const box = await toggle.boundingBox();
  expect(box).not.toBeNull();
  if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await toggle.focus();
  await page.keyboard.press('Space');
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
});

test.describe('compact touch layout', () => {
  test.use({ viewport: { width: 390, height: 800 }, hasTouch: true });

  test('checkbox and switch rows keep 44-unit touch targets without horizontal overflow', async ({
    page,
  }) => {
    await page.goto(CHECKBOX);
    const checkbox = page.getByRole('checkbox', { name: 'Show worked examples first' });
    await expect(checkbox).toBeVisible();
    expect((await checkbox.boundingBox())?.height).toBeGreaterThanOrEqual(44);

    await page.goto(SWITCH);
    const toggle = page.getByRole('switch', { name: 'Spaced repetition reminders' });
    await expect(toggle).toBeVisible();
    expect((await toggle.boundingBox())?.height).toBeGreaterThanOrEqual(44);

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
  });
});

test('reduced motion removes transitions while keeping state feedback visible', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(CHECKBOX);
  const checkbox = page.getByRole('checkbox', { name: 'Show worked examples first' });
  const check = page.getByTestId('checkbox-worked-examples-check');
  await expect(checkbox).toBeVisible();
  await expect(check).toHaveCSS('transition-duration', '0s');

  await checkbox.click();
  await expect(checkbox).toHaveAttribute('aria-checked', 'true');
  await expect(check).toHaveCSS('opacity', '1');
  await expect(check).toHaveCSS('transition-duration', '0s');

  await page.goto(SWITCH);
  const toggle = page.getByRole('switch', { name: 'Spaced repetition reminders' });
  const thumb = page.getByTestId('switch-reminders-thumb');
  await expect(toggle).toBeVisible();
  await expect(thumb).toHaveCSS('transition-duration', '0s');

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  expect(
    await thumb.evaluate((el) => new DOMMatrixReadOnly(getComputedStyle(el).transform).m41),
  ).toBe(20);
  await expect(thumb).toHaveCSS('transition-duration', '0s');
});
