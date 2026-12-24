import { expect, type Page } from '@playwright/test';

export const WORKSPACE_STORY = '/#/canvas/stories-workspace--default';

export async function openWorkspaceStory(page: Page) {
  await page.goto(WORKSPACE_STORY);
  await expect(page.getByRole('heading', { name: 'Workspace preview' })).toBeVisible();
}

export async function expectNoHorizontalScroll(page: Page) {
  const overflow = await page.evaluate(() => ({
    document: document.documentElement.scrollWidth - window.innerWidth,
    body: document.body.scrollWidth - window.innerWidth,
  }));
  expect(overflow.document).toBeLessThanOrEqual(1);
  expect(overflow.body).toBeLessThanOrEqual(1);
}

/** Re-applies the current computed inline font sizes at 2x to model text-only enlargement. */
export async function doubleInlineText(page: Page) {
  await page.evaluate(() => {
    for (const element of document.querySelectorAll<HTMLElement>('[style*="font-size"]')) {
      const computed = getComputedStyle(element);
      const fontSize = Number.parseFloat(computed.fontSize);
      const lineHeight = Number.parseFloat(computed.lineHeight);
      if (fontSize > 0 && fontSize < 80) {
        element.style.fontSize = `${fontSize * 2}px`;
        if (lineHeight > 0) element.style.lineHeight = `${lineHeight * 2}px`;
      }
    }
  });
}
