import { expect, type Locator, type Page } from '@playwright/test';

export const LIGHT_SURFACE = 'rgb(255, 255, 255)';
export const DARK_SURFACE = 'rgb(25, 25, 25)';

export function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function openSidebar(page: Page): Promise<void> {
  const showSidebar = page.getByRole('button', { name: 'Show sidebar', exact: true });
  if (await showSidebar.isVisible()) {
    await showSidebar.click();
  }
}

export async function openDestination(
  page: Page,
  label: 'Session workspace' | 'Graph' | 'Settings',
): Promise<void> {
  await openSidebar(page);
  const destination = page.getByRole('button', { name: label, exact: true });
  await expect(destination).toBeVisible();
  await destination.click();
  if (label === 'Graph') {
    await expect(page.getByRole('heading', { name: 'Graph', exact: true })).toBeVisible();
  }
}

export async function openHome(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Session workspace', exact: true })).toBeVisible();
}

export async function fillConnection(page: Page, endpoint: string, token: string): Promise<void> {
  const endpointField = page.getByRole('textbox', { name: 'Daemon endpoint' });
  await expect(endpointField).toBeVisible();
  await endpointField.fill(endpoint);
  await page.getByLabel('Access token', { exact: true }).fill(token);
}

export async function submitConnection(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
}

export async function connectGraphDaemon(
  page: Page,
  endpoint: string,
  token: string,
): Promise<void> {
  await fillConnection(page, endpoint, token);
  await submitConnection(page);
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Disconnect', exact: true })).toBeVisible();
}

export async function leaveSettings(page: Page): Promise<void> {
  if (!new URL(page.url()).pathname.startsWith('/settings')) return;
  const back = page.getByRole('button', { name: 'Back to settings', exact: true });
  if (await back.isVisible()) {
    await back.click();
  }
  const close = page.getByRole('button', { name: /^Close( settings)?$/ }).first();
  if (await close.isVisible()) {
    await close.click();
  } else {
    await page.keyboard.press('Escape');
  }
  await expect(page).not.toHaveURL(/\/settings/);
}

export async function openSettingsModels(page: Page): Promise<void> {
  await openSidebar(page);
  const settings = page.getByRole('button', { name: 'Settings', exact: true });
  await expect(settings).toBeVisible();
  await settings.click();
  await expect(page).toHaveURL(/\/settings/);
  const models = page.getByRole('button', { name: 'Models', exact: true });
  if (await models.isVisible()) await models.click();
  await expect(page.getByRole('heading', { name: 'Model configuration' })).toBeVisible();
}

export async function connectSettingsDaemon(
  page: Page,
  endpoint: string,
  token: string,
): Promise<void> {
  await openSettingsModels(page);
  await fillConnection(page, endpoint, token);
  await submitConnection(page);
  await expect(page.getByTestId('connection-status')).toHaveText('Connected');
  await leaveSettings(page);
}

export async function createFirstConcept(
  page: Page,
  title: string,
  reference?: string,
): Promise<void> {
  await expect(
    page.getByRole('heading', { name: 'Create your first concept', exact: true }),
  ).toBeVisible();
  await page.getByRole('textbox', { name: 'Concept title', exact: true }).fill(title);
  if (reference !== undefined) {
    await page.getByRole('textbox', { name: 'Reference (optional)', exact: true }).fill(reference);
  }
  await page.getByRole('button', { name: 'Save concept', exact: true }).click();
}

export function studyActionButton(
  page: Page,
  action: 'Start' | 'Continue' | 'Next' | 'Review' | 'Check my level',
): Locator {
  return page.getByRole('button', { name: action, exact: true });
}

export function studyActionsButton(page: Page): Locator {
  return page.getByRole('button', { name: 'Study actions', exact: true });
}

export function studyActionsDialog(page: Page): Locator {
  return page.getByRole('dialog', { name: 'Study actions', exact: true });
}

export async function openStudyActions(page: Page): Promise<Locator> {
  const dialog = studyActionsDialog(page);
  if (!(await dialog.isVisible())) {
    const trigger = studyActionsButton(page);
    await expect(trigger).toBeVisible();
    await trigger.click();
  }
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function closeStudyActions(page: Page): Promise<void> {
  const dialog = studyActionsDialog(page);
  if (!(await dialog.isVisible())) return;
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
}

export async function chooseStudyAction(
  page: Page,
  action: 'Start' | 'Continue' | 'Next' | 'Review' | 'Check my level' | 'Finish',
): Promise<void> {
  if (
    (action === 'Start' || action === 'Continue') &&
    !(await studyActionsDialog(page).isVisible())
  ) {
    const direct = studyActionButton(page, action);
    if (await direct.isVisible()) {
      await direct.click();
      return;
    }
  }
  const dialog = await openStudyActions(page);
  await dialog.getByRole('button', { name: action, exact: true }).click();
  await expect(studyActionsDialog(page)).toHaveCount(0);
}

export async function finishStudy(page: Page): Promise<void> {
  const inline = page.getByRole('button', { name: 'Finish', exact: true });
  if (await inline.isVisible()) {
    await inline.click();
    return;
  }
  await chooseStudyAction(page, 'Finish');
}

export async function startStudy(
  page: Page,
  action: 'Start' | 'Continue' | 'Next' | 'Review' | 'Check my level' = 'Start',
): Promise<void> {
  if (action === 'Start' || action === 'Continue') {
    const button = studyActionButton(page, action);
    await expect(button).toBeVisible();
    await button.click();
    return;
  }
  await chooseStudyAction(page, action);
}

export function latestStudyCard(page: Page): Locator {
  return page.getByRole('article').last();
}

export async function beginStep(page: Page): Promise<void> {
  const card = latestStudyCard(page);
  const begin = card.getByRole('button', { name: 'Begin', exact: true });
  if (await begin.isVisible()) await begin.click();
}

export function askQuestionButton(page: Page): Locator {
  return page.getByRole('button', { name: 'Ask a question', exact: true });
}

export function backToAnswerButton(page: Page): Locator {
  return page.getByRole('button', { name: 'Back to answer', exact: true });
}

export async function chooseIntent(page: Page, intent: 'Answer' | 'Ask'): Promise<void> {
  if (intent === 'Ask') {
    const ask = askQuestionButton(page);
    if (await ask.isVisible()) await ask.click();
    await expect(backToAnswerButton(page)).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeVisible();
    return;
  }
  const back = backToAnswerButton(page);
  if (await back.isVisible()) await back.click();
  await expect(askQuestionButton(page)).toBeVisible();
  await expect(answerField(page)).toBeVisible();
}

export function answerField(page: Page): Locator {
  return page.getByRole('textbox', { name: 'Answer', exact: true });
}

export function sendAnswerButton(page: Page): Locator {
  return page.getByRole('button', { name: 'Submit manually', exact: true });
}

export function submitForFeedbackButton(page: Page): Locator {
  return page.getByRole('button', { name: 'Submit for feedback', exact: true });
}

export async function answerStep(page: Page, text: string): Promise<void> {
  await chooseIntent(page, 'Answer');
  const field = answerField(page);
  await expect(field).toBeVisible();
  await field.fill(text);
  await sendAnswerButton(page).click();
}

export function revealReferenceButton(page: Page): Locator {
  return page.getByRole('button', { name: 'Reveal reference', exact: true });
}

export async function revealReference(page: Page): Promise<void> {
  const dialog = await openStudyActions(page);
  await dialog.getByRole('button', { name: 'Reveal reference', exact: true }).click();
  await expect(studyActionsDialog(page)).toHaveCount(0);
}

export async function chooseAssessment(
  page: Page,
  assessment: 'Correct' | 'Partial' | 'Incorrect',
): Promise<void> {
  const group = page.getByRole('radiogroup', { name: 'Self-assessment', exact: true });
  await expect(group).toBeVisible();
  await group.getByRole('radio', { name: assessment, exact: true }).click();
}

export function confirmOutcomeButton(page: Page): Locator {
  return page.getByRole('button', { name: 'Confirm outcome', exact: true });
}

export async function confirmOutcome(
  page: Page,
  assessment: 'Correct' | 'Partial' | 'Incorrect',
): Promise<void> {
  await chooseAssessment(page, assessment);
  await confirmOutcomeButton(page).click();
}

export async function skipTopic(page: Page): Promise<void> {
  const dialog = await openStudyActions(page);
  await dialog.getByRole('button', { name: 'Skip', exact: true }).click();
  await expect(studyActionsDialog(page)).toHaveCount(0);
  const confirm = page.getByRole('dialog', { name: 'Skip this topic?', exact: true });
  await expect(
    confirm.getByRole('heading', { name: 'Skip this topic?', exact: true }),
  ).toBeVisible();
  await confirm.getByRole('button', { name: 'Skip topic', exact: true }).click();
  await expect(confirm).toHaveCount(0);
}

export async function openPlacementPicker(page: Page): Promise<void> {
  await chooseStudyAction(page, 'Check my level');
  await expect(
    page.getByRole('heading', { name: 'Choose a concept to diagnose', exact: true }),
  ).toBeVisible();
}

export async function closePlacementPicker(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Choose a concept to diagnose', exact: true }),
  ).toHaveCount(0);
}

export function placementRow(page: Page, title: string, mastery = 'Unseen'): Locator {
  return page.getByRole('button', { name: `${title} — ${mastery}`, exact: true });
}

export async function selectPlacementConcept(
  page: Page,
  title: string,
  mastery = 'Unseen',
): Promise<Locator> {
  const row = placementRow(page, title, mastery);
  await expect(row).toBeVisible();
  await row.click();
  const heading = latestStudyCard(page).getByRole('heading', { name: title, exact: true });
  await expect(heading).toBeVisible();
  return heading;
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
