import { expect, test } from '@playwright/test';

const catalog = [
  ['stories-buttons--accent', 'Apply'],
  ['stories-buttons--busy', 'Saving'],
  ['stories-form--default', 'Search examples'],
  ['stories-form--with-error', 'Enter a reading sample before applying.'],
  ['stories-feedback--default', 'Showing the last confirmed copy'],
  ['stories-layout--default', 'Workspace preview'],
  ['stories-overlay--default', 'Open sheet'],
] as const;

for (const [id, expected] of catalog) {
  test(`StoryLite renders ${id}`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`/#/canvas/${id}`);
    await expect(page.getByText(expected, { exact: false }).first()).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test('embedded controls update a themed preview in its own document', async ({ page }) => {
  await page.goto('/#/story/stories-buttons--accent');
  const button = page
    .frameLocator('iframe[title="StoryLite isolated preview"]')
    .getByRole('button');
  await expect(button).toHaveText('Apply');
  const light = await button.evaluate((node) => getComputedStyle(node).backgroundColor);
  await page.getByRole('button', { name: 'Use dark theme' }).click();
  await expect(button).not.toHaveCSS('background-color', light);
  await page.locator('input[type="text"]').fill('Continue');
  await expect(button).toHaveText('Continue');
  await expect(button).not.toHaveCSS('background-color', light);
});

for (const width of [320, 420, 844, 940, 1440, 1920]) {
  test(`embedded shell fits the preview at ${width}px and survives story changes`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: width === 844 ? 390 : 840 });
    await page.goto('/#/story/stories-shell--default');
    const preview = page.frameLocator('iframe[title="StoryLite isolated preview"]');
    const workspace = preview.getByRole('main', { name: 'Workspace' });
    const checkBounds = async () => {
      await expect(workspace).toBeVisible();
      await expect(page.locator('iframe[title="StoryLite isolated preview"]')).toBeInViewport({
        ratio: 1,
      });
      await expect
        .poll(() =>
          workspace.evaluate((element) => {
            const root = element.ownerDocument.documentElement;
            const box = element.getBoundingClientRect();
            return [
              box.top,
              box.height - root.clientHeight,
              root.scrollWidth - root.clientWidth,
              root.scrollHeight - root.clientHeight,
            ];
          }),
        )
        .toEqual([0, 0, 0, 0]);
      await expect(preview.getByRole('button', { name: 'Send' })).toBeVisible();
    };
    await checkBounds();
    await page.getByText('Conversation', { exact: true }).click();
    await expect(preview.getByRole('article').first()).toBeVisible();
    await checkBounds();
    if (width === 1440) {
      await page.getByRole('button', { name: 'Choose canvas zoom' }).click();
      await page.getByText('200%', { exact: true }).click();
      await expect(preview.getByRole('button', { name: 'Reasoning: Medium' })).toHaveCount(0);
      await expect(preview.getByRole('dialog')).toHaveCount(0);
      await expect(preview.getByRole('textbox', { name: 'Message' })).toBeInViewport();
      await checkBounds();
    }
  });
}
