import type { Page } from '@playwright/test';
import { expect, readAttempts, test } from './practice-fixtures';
import {
  answerField,
  askQuestionButton,
  backToAnswerButton,
  beginStep,
  confirmOutcomeButton,
  connectSettingsDaemon,
  createFirstConcept,
  expectNoHorizontalScroll,
  latestStudyCard,
  openHome,
  openStudyActions,
  sendAnswerButton,
  startStudy,
  studyActionButton,
  studyActionsButton,
  studyActionsDialog,
} from './practice-helpers';

declare global {
  interface Window {
    __keyboardSim?: { inset: number };
  }
}

async function installKeyboardSimulation(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const state = { inset: 0 };
    window.__keyboardSim = state;
    const viewport = window.visualViewport;
    if (viewport) {
      Object.defineProperty(viewport, 'height', {
        configurable: true,
        get: () => window.innerHeight - state.inset,
      });
    }
  });
}

async function setKeyboardInset(page: Page, inset: number): Promise<void> {
  await page.evaluate((value) => {
    const state = window.__keyboardSim;
    if (state === undefined) return;
    state.inset = value;
    window.dispatchEvent(new Event('resize'));
    window.visualViewport?.dispatchEvent(new Event('resize'));
  }, inset);
}

test('manual learning uses direct primary actions, contextual menus and one composer without permanent bars', async ({
  page,
  daemon,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openHome(page);
  await connectSettingsDaemon(page, daemon.endpoint, daemon.token);
  const title = 'Contextual closure recall';
  await createFirstConcept(
    page,
    title,
    'A closure captures the lexical scope where it was defined.',
  );

  await expect(studyActionButton(page, 'Start')).toBeVisible();
  await expect(page.getByRole('radiogroup', { name: 'Send as', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send answer', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Next', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Review', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Check my level', exact: true })).toHaveCount(0);
  await expect(studyActionsButton(page)).toHaveCount(1);

  const homeActions = await openStudyActions(page);
  for (const label of ['Next', 'Review', 'Check my level']) {
    await expect(homeActions.getByRole('button', { name: label, exact: true })).toBeVisible();
  }
  await page.keyboard.press('Escape');
  await expect(studyActionsDialog(page)).toHaveCount(0);
  await expect(studyActionsButton(page)).toBeFocused();

  await startStudy(page, 'Start');
  const card = latestStudyCard(page);
  await expect(card.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await expect(studyActionsButton(page)).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Reveal reference', exact: true })).toHaveCount(0);
  const cardActions = await openStudyActions(page);
  for (const label of ['Reveal reference', 'Skip', 'Finish']) {
    await expect(cardActions.getByRole('button', { name: label, exact: true })).toBeVisible();
  }
  await page.keyboard.press('Escape');
  await expect(studyActionsDialog(page)).toHaveCount(0);
  await expect(studyActionsButton(page)).toBeFocused();

  await beginStep(page);
  await expect(page.getByRole('textbox', { name: 'Answer', exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toHaveCount(0);
  await expect(askQuestionButton(page)).toBeVisible();
  await expect(sendAnswerButton(page)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Submit for feedback', exact: true })).toHaveCount(
    0,
  );
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Finish', exact: true })).toBeVisible();

  await answerField(page).fill('It keeps captured bindings reachable.');
  await askQuestionButton(page).click();
  const messageField = page.getByRole('textbox', { name: 'Message', exact: true });
  await expect(messageField).toBeVisible();
  await expect(backToAnswerButton(page)).toBeVisible();
  await messageField.fill('How is this different from a global?');
  await backToAnswerButton(page).click();
  await expect(answerField(page)).toHaveValue('It keeps captured bindings reachable.');
  await askQuestionButton(page).click();
  await expect(messageField).toHaveValue('How is this different from a global?');
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
});

test('short viewports keep a readable transcript and reachable contextual controls', async ({
  page,
  daemon,
}) => {
  await installKeyboardSimulation(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await openHome(page);
  await connectSettingsDaemon(page, daemon.endpoint, daemon.token);
  const title = 'Short viewport contextual recall';
  await createFirstConcept(page, title, 'The reference stays hidden until requested.');
  await startStudy(page, 'Start');
  const card = latestStudyCard(page);
  await expect(card.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await beginStep(page);
  await expect(answerField(page)).toBeVisible();
  await answerField(page).fill('A draft kept while the keyboard is open.');
  await page.getByRole('button', { name: 'Hide sidebar', exact: true }).click();

  const scroller = page.getByTestId('transcript-scroller');
  for (const viewport of [
    { width: 320, height: 450 },
    { width: 420, height: 430 },
  ]) {
    await page.setViewportSize(viewport);
    await expect(scroller).toBeVisible();
    await expect
      .poll(async () => {
        const box = await scroller.boundingBox();
        return box?.height ?? 0;
      })
      .toBeGreaterThanOrEqual(120);
    await expectNoHorizontalScroll(page);
    await expect(answerField(page)).toBeVisible();
    await expect(answerField(page)).toBeInViewport();
    await expect(sendAnswerButton(page)).toBeVisible();
    await expect(sendAnswerButton(page)).toBeInViewport();
    await expect(studyActionsButton(page)).toBeVisible();
    await studyActionsButton(page).scrollIntoViewIfNeeded();
    await expect(studyActionsButton(page)).toBeInViewport();
  }

  await page.setViewportSize({ width: 320, height: 450 });
  await answerField(page).focus();
  await setKeyboardInset(page, 160);
  await expect(answerField(page)).toBeVisible();
  await expect(answerField(page)).toBeInViewport();
  const submit = sendAnswerButton(page);
  await expect
    .poll(async () => {
      const box = await submit.boundingBox();
      return box ? box.y + box.height : Infinity;
    })
    .toBeLessThanOrEqual(450 - 160);
  const ask = askQuestionButton(page);
  await ask.scrollIntoViewIfNeeded();
  await expect(ask).toBeInViewport();
  await studyActionsButton(page).scrollIntoViewIfNeeded();
  await expect(studyActionsButton(page)).toBeInViewport();
  await expectNoHorizontalScroll(page);
  await setKeyboardInset(page, 0);

  await sendAnswerButton(page).click();
  const partial = card.getByRole('radio', { name: 'Partial', exact: true });
  await expect(partial).toBeVisible();
  await expect(confirmOutcomeButton(page)).toBeVisible();
  await partial.scrollIntoViewIfNeeded();
  await expect(partial).toBeInViewport();
  await confirmOutcomeButton(page).scrollIntoViewIfNeeded();
  await expect(confirmOutcomeButton(page)).toBeInViewport();
  await expect
    .poll(async () => {
      const box = await scroller.boundingBox();
      return box?.height ?? 0;
    })
    .toBeGreaterThanOrEqual(120);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
});
