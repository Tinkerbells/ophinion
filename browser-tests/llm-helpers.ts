import { expect, type Locator, type Page } from '@playwright/test';
import { connectLlm, type DaemonHandle } from './llm-fixtures';

export async function openSidebar(page: Page): Promise<void> {
  const showSidebar = page.getByRole('button', { name: 'Show sidebar', exact: true });
  if (await showSidebar.isVisible()) await showSidebar.click();
}

export async function openDestination(
  page: Page,
  label: 'Session workspace' | 'Graph' | 'Reading' | 'Models',
): Promise<void> {
  if (label === 'Session workspace' && page.url().includes('/settings/')) {
    const back = page.getByRole('button', { name: 'Back to settings' });
    if (await back.isVisible()) await back.click();
    await page.getByRole('button', { name: /^Close( settings)?$/ }).click();
    await expect(page).not.toHaveURL(/\/settings/);
    return;
  }
  await openSidebar(page);
  if (label === 'Models' || label === 'Reading') {
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(page).toHaveURL(/\/settings(?:\/models)?$/);
    if (label === 'Models' && page.url().endsWith('/settings/models')) return;
  }
  const destination = page.getByRole('button', { name: label, exact: true });
  await expect(destination).toBeVisible();
  await destination.click();
}

export async function waitForSessionRoute(page: Page, previousUrl?: string): Promise<string> {
  await expect(page).toHaveURL(
    (url) => /^\/sessions\/[^/]+$/.test(url.pathname) && url.href !== previousUrl,
  );
  return decodeURIComponent(new URL(page.url()).pathname.slice('/sessions/'.length));
}

export async function newChatSession(page: Page): Promise<string> {
  const previousUrl = page.url();
  await openSidebar(page);
  await page.getByTestId('new-session').click();
  return waitForSessionRoute(page, previousUrl);
}

export function sessionRow(page: Page, sessionId: string): Locator {
  return page.getByTestId(`session-row-${sessionId}`);
}

/** A browser reload loses the credential. Reconnect through Settings without losing the deep link. */
export async function reconnectChat(page: Page, daemon: DaemonHandle): Promise<void> {
  const route = page.url();
  await expect(
    page.getByRole('alert').filter({ hasText: 'Session history could not be loaded' }).first(),
  ).toBeVisible();
  await expect(page.getByText('Session not found', { exact: true })).toHaveCount(0);
  await openDestination(page, 'Models');
  await connectLlm(page, daemon.endpoint, daemon.token);
  await openDestination(page, 'Session workspace');
  await expect(page).toHaveURL(route);
}

export async function selectProviderType(dialog: Locator, label: string): Promise<void> {
  const trigger = dialog.getByRole('button', { name: /^Provider type:/ });
  await expect(trigger).toBeVisible();
  await trigger.click();
  const listbox = dialog.page().getByRole('listbox', { name: 'Provider type' });
  await expect(listbox).toBeVisible();
  await listbox.getByRole('option', { name: label, exact: true }).click();
}

export async function chooseOption(
  page: Page,
  triggerName: RegExp,
  listboxName: string,
  optionName: string,
): Promise<void> {
  const trigger = page.getByRole('button', { name: triggerName });
  await expect(trigger).toBeVisible();
  await trigger.click();
  const listbox = page.getByRole('listbox', { name: listboxName });
  await expect(listbox).toBeVisible();
  await listbox.getByRole('option', { name: optionName, exact: true }).click();
}

export async function sendMessage(page: Page, text: string): Promise<void> {
  const message = page.getByRole('textbox', { name: 'Message' });
  await expect(message).toBeVisible();
  await message.fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
}

export function transcriptMessage(page: Page, role: 'You' | 'Assistant', text: string) {
  return page.getByLabel(`${role}: ${text}`, { exact: false });
}

export async function chooseModel(page: Page, label: string): Promise<void> {
  await page.getByRole('button', { name: /^Model: / }).click();
  const list = page.getByRole('listbox', { name: 'Model' });
  await expect(list).toBeVisible();
  await list.getByRole('option', { name: new RegExp(`^${label}`) }).click();
  await expect(page.getByRole('button', { name: `Model: ${label}`, exact: true })).toBeVisible();
}

/** The tutor selector can show the same label even while the catalog list is filtered. */
export function catalogModelLabel(page: Page, label: string) {
  return page.getByText(label, { exact: true }).and(page.locator(':not([role="button"] *)'));
}

export function providerModelRowAction(
  page: Page,
  label: string,
  action: 'Hide' | 'Show' | 'Remove',
) {
  return catalogModelLabel(page, label)
    .locator(`xpath=ancestor::div[.//*[@role="button" and normalize-space()="${action}"]][1]`)
    .getByRole('button', { name: action, exact: true });
}

export async function openProviderRow(page: Page, id: string, label: string): Promise<void> {
  await page.getByTestId(`provider-row-${id}`).click();
  await expect(page.getByRole('heading', { name: label, exact: true })).toBeVisible();
}
