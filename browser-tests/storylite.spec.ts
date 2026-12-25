import { expect, test } from '@playwright/test';
import { openWorkspaceStory } from './support';

// Minimal Neutral light and dark tokens, plus built-in paper overrides.
const LIGHT_SURFACE = 'rgb(255, 255, 255)';
const LIGHT_FOREGROUND = 'rgb(10, 10, 10)';
const DARK_SURFACE = 'rgb(10, 10, 10)';
const DARK_FOREGROUND = 'rgb(250, 250, 250)';
const DARK_SELECTED = 'rgb(46, 46, 46)';
const DARK_CARD = 'rgb(23, 23, 23)';
const DARK_ON_ACCENT = 'rgb(23, 23, 23)';
const PAPER_SURFACE = 'rgb(244, 235, 217)';
const PAPER_CARET = 'rgb(42, 35, 26)';
const PAPER_MUTED = 'rgb(78, 68, 56)';

test('theme changes update a focused field, selection, icon and feedback without losing the draft', async ({
  page,
}) => {
  await openWorkspaceStory(page);
  const composer = page.getByRole('textbox', { name: 'Composer draft' });
  await composer.fill('Draft survives theme changes');
  await composer.focus();
  await expect(composer).toHaveCSS('caret-color', LIGHT_FOREGROUND);
  await expect(page.locator('.bg-surface0').first()).toHaveCSS('background-color', LIGHT_SURFACE);

  await page.getByRole('radio', { name: 'Dark' }).click();
  await expect(composer).toHaveValue('Draft survives theme changes');
  await composer.focus();
  await expect(composer).toHaveCSS('caret-color', DARK_FOREGROUND);
  await expect(page.locator('.bg-surface0').first()).toHaveCSS('background-color', DARK_SURFACE);
  await expect(page.getByRole('heading', { name: 'Workspace preview' })).toHaveCSS(
    'color',
    DARK_FOREGROUND,
  );
  await expect(page.getByRole('radio', { name: 'Dark' })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByRole('radio', { name: 'Dark' })).toHaveCSS(
    'background-color',
    DARK_SELECTED,
  );
  await expect(page.getByRole('alert').first()).toHaveCSS('background-color', DARK_CARD);
  await expect(page.getByRole('button', { name: 'Review draft' }).locator('svg')).toHaveCSS(
    'stroke',
    DARK_ON_ACCENT,
  );
});

test('overlay uses the current theme and retains its draft when appearance changes', async ({
  page,
}) => {
  await openWorkspaceStory(page);
  const composer = page.getByRole('textbox', { name: 'Composer draft' });
  await composer.fill('Outer draft survives');
  await page.getByRole('button', { name: 'Review draft' }).click();
  const dialog = page.getByRole('dialog', { name: 'Review draft' });
  await expect(dialog).toBeVisible();
  const note = dialog.getByRole('textbox', { name: 'Review note' });
  await note.fill('Overlay draft survives');
  await note.focus();

  await dialog.getByRole('radio', { name: 'Paper' }).click();
  await expect(note).toHaveValue('Overlay draft survives');
  await note.focus();
  await expect(note).toHaveCSS('caret-color', PAPER_CARET);
  const card = dialog.getByTestId('adaptive-modal-sheet-surface');
  await expect(card).toHaveCSS('background-color', PAPER_SURFACE);
  await expect(dialog.getByRole('radio', { name: 'Paper' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expect(dialog.getByRole('button', { name: 'Close' }).locator('svg')).toHaveCSS(
    'stroke',
    PAPER_MUTED,
  );

  await dialog.getByRole('radio', { name: 'Dark' }).click();
  await expect(note).toHaveValue('Overlay draft survives');
  await expect(card).toHaveCSS('background-color', DARK_SURFACE);
  await expect(dialog.getByRole('heading', { name: 'Review draft' })).toHaveCSS(
    'color',
    DARK_FOREGROUND,
  );

  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Review draft' })).toBeFocused();
  await expect(composer).toHaveValue('Outer draft survives');
  await expect(page.locator('.bg-surface0').first()).toHaveCSS('background-color', DARK_SURFACE);
});
