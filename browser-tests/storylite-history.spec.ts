import { expect, test, type Page } from '@playwright/test';
import { expectNoHorizontalScroll } from './support';

async function openHistory(page: Page) {
  await page.goto('/#/canvas/stories-shell--saved-history');
  await expect(page.getByRole('heading', { name: 'Algebra foundations' })).toBeVisible();
  await expect(page.getByRole('article')).toHaveCount(18);
}

test('keyboard deletion preserves the opener on cancel and the session on failure', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openHistory(page);
  const row = page.getByRole('button', { name: 'Essay feedback', exact: true });
  const remove = page.getByRole('button', { name: 'Delete Essay feedback' });
  const dialog = page.getByRole('dialog', { name: 'Delete session' });
  await expect(page.getByRole('button', { name: 'Delete Unsent notes' })).toHaveCount(0);
  await row.focus();
  await page.keyboard.press('Tab');
  await expect(remove).toBeFocused();
  await expect(remove.locator('..')).toHaveCSS('opacity', '1');
  await page.keyboard.press('Enter');
  await expect(dialog).toContainText('Essay feedback');
  await page.keyboard.press('Escape');
  await expect(remove).toBeFocused();
  await page.keyboard.press('Enter');
  const confirm = dialog.getByRole('button', { name: 'Delete session' });
  await confirm.press('Enter');
  await expect(dialog.getByRole('alert')).toContainText(
    'The session could not be deleted. Try again.',
  );
  await expect(page.getByTestId('session-row-essay')).toBeAttached();
  await confirm.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(row).toHaveCount(0);
  await expect(page.getByTestId('new-session')).toBeFocused();
  await expect(page.getByRole('heading', { name: 'Algebra foundations' })).toBeVisible();
});

test('pointer deletion refuses a busy chat and live completion moves it to the front', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openHistory(page);
  const busy = page.getByRole('button', { name: 'Cell respiration, busy', exact: true });
  await expect(busy).toContainText('Busy');
  await busy.hover();
  const remove = page.getByRole('button', { name: 'Delete Cell respiration' });
  await expect(remove.locator('..')).toHaveCSS('opacity', '1');
  await remove.click();
  const dialog = page.getByRole('dialog', { name: 'Delete session' });
  await expect(dialog.getByRole('alert')).toContainText('Wait for the current response');
  await expect(dialog.getByRole('button', { name: 'Delete session' })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(busy).toBeVisible();
  await page.getByRole('button', { name: 'Finish turn' }).click();
  await expect(page.getByTestId(/^session-row-/).first()).toHaveAccessibleName('Cell respiration');
  await expect(page.getByRole('article')).toHaveCount(18);
});

for (const touch of [false, true]) {
  test.describe(touch ? 'compact touch history' : 'wide pointer history', () => {
    test.use({ hasTouch: touch, viewport: { width: touch ? 390 : 1280, height: 820 } });

    test('older sessions retry without replacing or duplicating loaded rows', async ({ page }) => {
      await openHistory(page);
      if (touch) await page.getByRole('button', { name: 'Show sidebar' }).tap();
      const nav = page.getByRole('navigation', { name: 'Sessions and navigation' });
      const load = nav.getByRole('button', { name: 'Load older sessions' });
      expect((await load.boundingBox())?.height).toBe(touch ? 44 : 28);
      if (touch) await load.tap();
      else await load.click();
      await expect(load).toHaveAttribute('aria-busy', 'true');
      await expect(load).toBeDisabled();
      await expect(nav.getByRole('alert')).toContainText('Older sessions unavailable');
      await expect(nav.getByTestId(/^session-row-/)).toHaveCount(4);
      if (touch) await load.tap();
      else await load.press('Enter');
      await expect(nav.getByText('End of saved history')).toBeVisible();
      await expect(load).toHaveCount(0);
      await expect(nav.getByRole('alert')).toHaveCount(0);
      await expect(nav.getByTestId(/^session-row-/)).toHaveText([
        'Algebra foundations',
        /Cell respiration\s*Busy/,
        'Essay feedback',
        'Unsent notes',
        'Number theory',
      ]);
      if (touch) {
        const remove = nav.getByRole('button', { name: 'Delete Number theory' });
        expect(await remove.boundingBox()).toMatchObject({ height: 44, width: 44 });
        await remove.tap();
        const dialog = page.getByRole('dialog', { name: 'Delete session' });
        const confirm = dialog.getByRole('button', { name: 'Delete session' });
        expect((await confirm.boundingBox())?.height).toBe(44);
        await confirm.tap();
        await expect(dialog.getByRole('alert')).toBeVisible();
        await confirm.tap();
        await expect(remove).toHaveCount(0);
        await expect(nav.getByTestId('new-session')).toBeFocused();
      }
      await expectNoHorizontalScroll(page);
    });

    test('retry prepends one restored page without moving the reading position', async ({
      page,
    }) => {
      await openHistory(page);
      const scroller = page.getByTestId('transcript-scroller');
      await expect.poll(() => scroller.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
      await scroller.evaluate((node) => {
        node.scrollTop = 0;
      });
      const load = scroller.getByRole('button', { name: 'Load older messages' });
      await expect(load).toBeInViewport();
      expect((await load.boundingBox())?.height).toBe(touch ? 44 : 28);
      if (touch) await load.tap();
      else await load.click();
      await expect(load).toHaveAttribute('aria-busy', 'true');
      await expect(load).toBeDisabled();
      await expect(scroller.getByRole('alert')).toContainText('Older messages unavailable');
      const articles = scroller.getByRole('article');
      await expect(articles).toHaveCount(18);
      const first = scroller.getByRole('article', { name: /^You: Transcript line 1\./ });
      await expect(first).toBeInViewport();
      const before = await first.evaluate((node) => node.getBoundingClientRect().top);
      if (touch) await load.tap();
      else await load.press('Enter');
      await expect(articles).toHaveCount(22);
      await expect(load).toHaveCount(0);
      await expect(scroller.getByRole('alert')).toHaveCount(0);
      await expect(articles.nth(0)).toContainText('Which skill should I review?');
      await expect(articles.nth(2)).toContainText('Can we review factoring?');
      await expect(articles.nth(3)).toContainText('Stopped');
      await expect(articles.nth(4)).toContainText('Transcript line 1.');
      await expect(scroller.getByTestId(/^reasoning-/)).toHaveCount(0);
      await expect(scroller.getByText('Start of conversation')).toBeAttached();
      await expect
        .poll(async () =>
          Math.abs(before - (await first.evaluate((node) => node.getBoundingClientRect().top))),
        )
        .toBeLessThan(2);
      await expectNoHorizontalScroll(page);
    });
  });
}
