import { expect, type Locator, type Page } from '@playwright/test';

export async function openSidebar(page: Page): Promise<void> {
  const showSidebar = page.getByRole('button', { name: 'Show sidebar', exact: true });
  if (await showSidebar.isVisible()) await showSidebar.click();
}

export async function openDestination(
  page: Page,
  label: 'Session workspace' | 'Practice' | 'Reading' | 'Models',
): Promise<void> {
  await openSidebar(page);
  const destination = page.getByRole('button', { name: label, exact: true });
  await expect(destination).toBeVisible();
  await destination.click();
}

export async function newChatSession(page: Page): Promise<void> {
  await openSidebar(page);
  await page.getByTestId('new-session').click();
  await expect(page).toHaveURL(/\/sessions\/local-session-\d+$/);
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

export function providerModelRowAction(
  page: Page,
  label: string,
  action: 'Hide' | 'Show' | 'Remove',
) {
  return page
    .getByText(label, { exact: true })
    .locator(`xpath=ancestor::div[.//*[@role="button" and normalize-space()="${action}"]][1]`)
    .getByRole('button', { name: action, exact: true });
}

export async function openProviderRow(page: Page, id: string, label: string): Promise<void> {
  await page.getByTestId(`provider-row-${id}`).click();
  await expect(page.getByRole('heading', { name: label, exact: true })).toBeVisible();
}
