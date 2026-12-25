import { expect, type Locator, type Page } from '@playwright/test';

export const LIGHT_SURFACE = 'rgb(255, 255, 255)';
export const DARK_SURFACE = 'rgb(10, 10, 10)';

export function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function openDestination(
  page: Page,
  label: 'Practice' | 'Session workspace' | 'Reading' | 'Models',
): Promise<void> {
  const showSidebar = page.getByRole('button', { name: 'Show sidebar', exact: true });
  if (await showSidebar.isVisible()) {
    await showSidebar.click();
  }
  const destination = page.getByRole('button', { name: label, exact: true });
  await expect(destination).toBeVisible();
  await destination.click();
  if (label === 'Practice') {
    await expect(page.getByRole('heading', { name: 'Practice', exact: true })).toBeVisible();
  }
}

export async function openPractice(page: Page): Promise<void> {
  await page.goto('/practice');
  await expect(page.getByRole('heading', { name: 'Practice', exact: true })).toBeVisible();
}

export async function fillConnection(page: Page, endpoint: string, token: string): Promise<void> {
  const endpointField = page.getByRole('textbox', { name: 'Daemon endpoint' });
  await expect(endpointField).toBeVisible();
  await endpointField.fill(endpoint);
  await page.getByLabel('Access token', { exact: true }).fill(token);
}

export async function connectDaemon(page: Page, endpoint: string, token: string): Promise<void> {
  await fillConnection(page, endpoint, token);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
}

export async function disconnectDaemon(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Connect', exact: true })).toBeVisible();
}

export async function createConcept(page: Page, title: string, reference?: string): Promise<void> {
  await expect(page.getByRole('heading', { name: 'No concepts yet', exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: 'Concept title', exact: true }).fill(title);
  if (reference !== undefined) {
    await page.getByRole('textbox', { name: 'Reference (optional)', exact: true }).fill(reference);
  }
  await page.getByRole('button', { name: 'Save concept', exact: true }).click();
}

export function planRow(page: Page, position: number, title: string): Locator {
  return page.getByRole('button', {
    name: new RegExp(`^${position}\\. ${escapeRegExp(title)} — (New|Review|Relearn)$`),
  });
}

export async function openRecall(page: Page, position: number, title: string): Promise<Locator> {
  const row = planRow(page, position, title);
  await expect(row).toBeVisible();
  await row.click();
  const heading = page.getByRole('heading', { name: title, exact: true });
  await expect(heading).toBeVisible();
  await expect(heading).toBeFocused();
  return heading;
}

export async function explain(page: Page, text: string): Promise<void> {
  const field = page.getByRole('textbox', { name: 'Your explanation', exact: true });
  await expect(field).toBeVisible();
  await field.fill(text);
}

export async function revealReference(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Reveal reference', exact: true }).click();
}

export async function chooseAssessment(
  page: Page,
  assessment: 'Correct' | 'Partial' | 'Incorrect',
): Promise<void> {
  const group = page.getByRole('radiogroup', { name: 'Self-assessment', exact: true });
  await expect(group).toBeVisible();
  await group.getByRole('radio', { name: assessment, exact: true }).click();
}

export function saveAttemptButton(page: Page): Locator {
  return page.getByRole('button', { name: 'Save attempt', exact: true });
}

export async function submitAttempt(page: Page): Promise<void> {
  await saveAttemptButton(page).click();
}

export function savedHeading(page: Page): Locator {
  return page.getByRole('heading', { name: 'Progress saved', exact: true });
}

export async function expectNoHorizontalScroll(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => ({
    document: document.documentElement.scrollWidth - window.innerWidth,
    body: document.body.scrollWidth - window.innerWidth,
  }));
  expect(overflow.document).toBeLessThanOrEqual(1);
  expect(overflow.body).toBeLessThanOrEqual(1);
}

export async function controlHeight(locator: Locator): Promise<number> {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  return Math.round(box?.height ?? 0);
}

export async function controlWidth(locator: Locator): Promise<number> {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  return Math.round(box?.width ?? 0);
}

/** Presses Tab until the visible target owns keyboard focus. */
export async function tabTo(page: Page, target: Locator, maxTabs = 40): Promise<void> {
  for (let index = 0; index < maxTabs; index += 1) {
    if (await target.evaluate((node) => node === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  await expect(target).toBeFocused();
}

export async function surfaceBackground(page: Page): Promise<string> {
  return page
    .locator('.bg-surface0')
    .first()
    .evaluate((node) => getComputedStyle(node).backgroundColor);
}
