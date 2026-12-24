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
