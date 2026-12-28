import { expect, observeNetwork, readAttempts, test } from './practice-fixtures';
import {
  answerField,
  askQuestionButton,
  backToAnswerButton,
  beginStep,
  chooseAssessment,
  chooseIntent,
  closeStudyActions,
  confirmOutcomeButton,
  connectSettingsDaemon,
  controlHeight,
  controlWidth,
  createFirstConcept,
  DARK_SURFACE,
  expectNoHorizontalScroll,
  fillConnection,
  latestStudyCard,
  leaveSettings,
  LIGHT_SURFACE,
  openHome,
  openSettingsModels,
  openStudyActions,
  sendAnswerButton,
  startStudy,
  studyActionButton,
  studyActionsDialog,
  submitConnection,
  surfaceBackground,
  tabTo,
} from './practice-helpers';

test('wide pointer layout keeps compact control sizing and updates appearance live', async ({
  page,
  daemon,
}) => {
  const observation = observeNetwork(page);
  const title = 'Explain linear regression assumptions and diagnostics for prediction intervals';
  const reference =
    'Linearity, independence, homoscedasticity and normal residuals; inspect leverage and Cook distance.';
  const explanation = 'Residual plots reveal curvature and changing variance across fitted values.';

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: 'light' });
  await openHome(page);
  const baseOrigin = new URL(page.url()).origin;
  expect(await page.evaluate(() => matchMedia('(pointer: fine)').matches)).toBe(true);
  expect(await surfaceBackground(page)).toBe(LIGHT_SURFACE);

  await openSettingsModels(page);
  expect(await controlHeight(page.getByRole('button', { name: 'Connect', exact: true }))).toBe(32);
  expect(
    await controlHeight(page.getByRole('textbox', { name: 'Daemon endpoint', exact: true })),
  ).toBeGreaterThanOrEqual(28);
  expect(
    await controlHeight(page.getByLabel('Access token', { exact: true })),
  ).toBeGreaterThanOrEqual(28);
  await fillConnection(page, daemon.endpoint, daemon.token);
  await submitConnection(page);
  await expect(page.getByTestId('connection-status')).toHaveText('Connected');
  await leaveSettings(page);
  await expect(page.getByRole('heading', { name: 'Session workspace', exact: true })).toBeVisible();

  await expect(
    page.getByRole('heading', { name: 'Create your first concept', exact: true }),
  ).toBeVisible();
  expect(
    await controlHeight(page.getByRole('textbox', { name: 'Concept title', exact: true })),
  ).toBeGreaterThanOrEqual(28);
  expect(
    await controlHeight(page.getByRole('textbox', { name: 'Reference (optional)', exact: true })),
  ).toBeGreaterThanOrEqual(28);
  expect(await controlHeight(page.getByRole('button', { name: 'Save concept', exact: true }))).toBe(
    32,
  );
  await createFirstConcept(page, title, reference);
  await expect(studyActionButton(page, 'Start')).toBeVisible();
  expect(await controlHeight(studyActionButton(page, 'Start'))).toBe(32);
  const homeActions = await openStudyActions(page);
  for (const label of ['Next', 'Review', 'Check my level']) {
    expect(
      await controlHeight(homeActions.getByRole('button', { name: label, exact: true })),
    ).toBeGreaterThanOrEqual(32);
  }
  await closeStudyActions(page);

  await expect(page.locator('.bg-surface0').first()).toHaveCSS('background-color', LIGHT_SURFACE);
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('.bg-surface0').first()).toHaveCSS('background-color', DARK_SURFACE);
  await expect(studyActionButton(page, 'Start')).toBeVisible();
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('.bg-surface0').first()).toHaveCSS('background-color', LIGHT_SURFACE);

  await startStudy(page, 'Start');
  const card = latestStudyCard(page);
  const heading = card.getByRole('heading', { name: title, exact: true });
  await expect(heading).toBeVisible();
  await expect(heading).toBeFocused();
  await expect(page.getByText(reference, { exact: true })).toHaveCount(0);
  expect(await controlHeight(card.getByRole('button', { name: 'Begin', exact: true }))).toBe(32);

  await beginStep(page);
  await chooseIntent(page, 'Answer');
  const answerInput = answerField(page);
  expect(await controlHeight(answerInput)).toBeGreaterThanOrEqual(40);
  await answerInput.fill(explanation);
  const activeActions = await openStudyActions(page);
  const revealAction = activeActions.getByRole('button', {
    name: 'Reveal reference',
    exact: true,
  });
  expect(await controlHeight(revealAction)).toBeGreaterThanOrEqual(32);
  await expect(page.getByText(reference, { exact: true })).toHaveCount(0);
  await revealAction.click();
  await expect(studyActionsDialog(page)).toHaveCount(0);
  await expect(page.getByText(reference, { exact: true })).toBeVisible();

  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('.bg-surface0').first()).toHaveCSS('background-color', DARK_SURFACE);
  await expect(answerField(page)).toHaveValue(explanation);
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('.bg-surface0').first()).toHaveCSS('background-color', LIGHT_SURFACE);
  await expect(answerField(page)).toHaveValue(explanation);

  await sendAnswerButton(page).click();
  await expect(confirmOutcomeButton(page)).toBeVisible();
  expect(await controlHeight(page.getByRole('radio', { name: 'Partial', exact: true }))).toBe(32);
  expect(await controlHeight(confirmOutcomeButton(page))).toBe(32);
  expect(await controlHeight(page.getByRole('button', { name: 'Finish', exact: true }))).toBe(32);
  await chooseAssessment(page, 'Partial');
  await confirmOutcomeButton(page).click();
  await expect(confirmOutcomeButton(page)).toHaveCount(0);
  await expect(latestStudyCard(page).getByText('Partial', { exact: true }).first()).toBeVisible();
  expect(
    await controlHeight(
      latestStudyCard(page).getByRole('button', { name: 'Continue', exact: true }),
    ),
  ).toBe(32);
  expect(
    await controlHeight(latestStudyCard(page).getByRole('button', { name: 'Finish', exact: true })),
  ).toBe(32);
  await expectNoHorizontalScroll(page);
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});

test.describe('compact touch', () => {
  test.use({ viewport: { width: 420, height: 760 }, hasTouch: true });

  test('compact touch targets and long text stay reachable without horizontal scroll', async ({
    page,
    daemon,
  }) => {
    const longWord = 'unbrokensegment'.repeat(6);
    const title = `Explain ${longWord} conditional independence assumptions for sparse graphical models`;
    const reference = `${longWord} ${Array.from(
      { length: 40 },
      (_, index) => `reference-clause-${index + 1}`,
    ).join(' ')}`;
    const explanation = `${Array.from(
      { length: 30 },
      (_, index) => `Line ${index + 1}: explain the conditional independence claim.`,
    ).join('\n')}\n${longWord}`;

    await page.emulateMedia({ colorScheme: 'light' });
    await openHome(page);
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    await openSettingsModels(page);
    const connect = page.getByRole('button', { name: 'Connect', exact: true });
    expect(await controlHeight(connect)).toBe(44);
    expect(await controlWidth(connect)).toBeGreaterThanOrEqual(44);
    expect(
      await controlHeight(page.getByRole('textbox', { name: 'Daemon endpoint', exact: true })),
    ).toBeGreaterThanOrEqual(40);
    expect(
      await controlHeight(page.getByLabel('Access token', { exact: true })),
    ).toBeGreaterThanOrEqual(40);
    await expectNoHorizontalScroll(page);
    await fillConnection(page, daemon.endpoint, daemon.token);
    await submitConnection(page);
    await expect(page.getByTestId('connection-status')).toHaveText('Connected');
    await leaveSettings(page);
    await expect(
      page.getByRole('heading', { name: 'Session workspace', exact: true }),
    ).toBeVisible();
    await expectNoHorizontalScroll(page);

    await expect(
      page.getByRole('heading', { name: 'Create your first concept', exact: true }),
    ).toBeVisible();
    expect(
      await controlHeight(page.getByRole('textbox', { name: 'Concept title', exact: true })),
    ).toBeGreaterThanOrEqual(40);
    expect(
      await controlHeight(page.getByRole('textbox', { name: 'Reference (optional)', exact: true })),
    ).toBeGreaterThanOrEqual(40);
    expect(
      await controlHeight(page.getByRole('button', { name: 'Save concept', exact: true })),
    ).toBe(44);
    await createFirstConcept(page, title, reference);
    await expect(studyActionButton(page, 'Start')).toBeVisible();
    expect(await controlHeight(studyActionButton(page, 'Start'))).toBe(44);
    await expectNoHorizontalScroll(page);
    const homeActions = await openStudyActions(page);
    for (const label of ['Next', 'Review', 'Check my level']) {
      expect(
        await controlHeight(homeActions.getByRole('button', { name: label, exact: true })),
      ).toBeGreaterThanOrEqual(44);
    }
    await closeStudyActions(page);

    await startStudy(page, 'Start');
    const card = latestStudyCard(page);
    await expect(card.getByRole('heading', { name: title, exact: true })).toBeVisible();
    const cardActions = await openStudyActions(page);
    const backOrFinish = cardActions.getByRole('button', { name: 'Finish', exact: true });
    await expect(backOrFinish).toBeVisible();
    expect(await controlHeight(backOrFinish)).toBeGreaterThanOrEqual(44);
    await closeStudyActions(page);
    expect(await controlHeight(card.getByRole('button', { name: 'Begin', exact: true }))).toBe(44);
    await expectNoHorizontalScroll(page);

    await beginStep(page);
    await chooseIntent(page, 'Answer');
    const explanationField = answerField(page);
    expect(await controlHeight(explanationField)).toBeGreaterThanOrEqual(40);
    await explanationField.fill(explanation);
    await expectNoHorizontalScroll(page);

    const activeActions = await openStudyActions(page);
    const reveal = activeActions.getByRole('button', { name: 'Reveal reference', exact: true });
    expect(await controlHeight(reveal)).toBeGreaterThanOrEqual(44);
    await reveal.click();
    await expect(studyActionsDialog(page)).toHaveCount(0);
    await expect(page.getByText(reference, { exact: true })).toBeVisible();
    await expect(explanationField).toHaveValue(explanation);
    await expectNoHorizontalScroll(page);

    await sendAnswerButton(page).click();
    await expect(confirmOutcomeButton(page)).toBeVisible();
    const partial = page.getByRole('radio', { name: 'Partial', exact: true });
    expect(await controlHeight(partial)).toBe(44);
    expect(await controlWidth(partial)).toBeGreaterThanOrEqual(44);
    await chooseAssessment(page, 'Partial');
    const confirm = confirmOutcomeButton(page);
    expect(await controlHeight(confirm)).toBe(44);
    await expectNoHorizontalScroll(page);
    await confirm.click();
    await expect(confirmOutcomeButton(page)).toHaveCount(0);
    await expect(latestStudyCard(page).getByText('Partial', { exact: true }).first()).toBeVisible();
    expect(
      await controlHeight(
        latestStudyCard(page).getByRole('button', { name: 'Continue', exact: true }),
      ),
    ).toBe(44);
    expect(
      await controlHeight(
        latestStudyCard(page).getByRole('button', { name: 'Finish', exact: true }),
      ),
    ).toBe(44);
    await expectNoHorizontalScroll(page);

    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('.bg-surface0').first()).toHaveCSS('background-color', DARK_SURFACE);
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(page.locator('.bg-surface0').first()).toHaveCSS('background-color', LIGHT_SURFACE);
    await expectNoHorizontalScroll(page);
    expect(await readAttempts(daemon.dataDir)).toHaveLength(1);
  });
});

test('keyboard-only navigation completes the loop and moves focus to new steps', async ({
  page,
  daemon,
}) => {
  const title = 'Explain conditional probability with two events';
  const reference = 'P(A|B) = P(A and B) / P(B) when P(B) > 0.';
  const explanation = 'Conditioning restricts the sample space to B and rescales probabilities.';

  await page.setViewportSize({ width: 1280, height: 800 });
  await openHome(page);
  await connectSettingsDaemon(page, daemon.endpoint, daemon.token);

  const titleField = page.getByRole('textbox', { name: 'Concept title', exact: true });
  await expect(titleField).toBeVisible();
  await tabTo(page, titleField);
  await page.keyboard.type(title);
  await page.keyboard.press('Tab');
  const referenceField = page.getByRole('textbox', { name: 'Reference (optional)', exact: true });
  await expect(referenceField).toBeFocused();
  await page.keyboard.type(reference);
  await page.keyboard.press('Tab');
  const saveConcept = page.getByRole('button', { name: 'Save concept', exact: true });
  await expect(saveConcept).toBeFocused();
  await page.keyboard.press('Enter');
  const start = studyActionButton(page, 'Start');
  await expect(start).toBeVisible();

  await tabTo(page, start);
  await page.keyboard.press('Enter');
  const card = latestStudyCard(page);
  const heading = card.getByRole('heading', { name: title, exact: true });
  await expect(heading).toBeVisible();
  await expect(heading).toBeFocused();
  await expect(page.getByText(reference, { exact: true })).toHaveCount(0);

  const begin = card.getByRole('button', { name: 'Begin', exact: true });
  await tabTo(page, begin);
  await page.keyboard.press('Enter');
  await expect(answerField(page)).toBeVisible();
  await tabTo(page, askQuestionButton(page), 120);
  await page.keyboard.press('Enter');
  await expect(backToAnswerButton(page)).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeVisible();
  await tabTo(page, backToAnswerButton(page), 40);
  await page.keyboard.press('Enter');
  await expect(answerField(page)).toBeVisible();
  await tabTo(page, card.getByRole('button', { name: 'Study actions', exact: true }), 140);
  await page.keyboard.press('Enter');
  const actionsDialog = studyActionsDialog(page);
  await expect(actionsDialog).toBeVisible();
  const reveal = actionsDialog.getByRole('button', { name: 'Reveal reference', exact: true });
  await tabTo(page, reveal, 40);
  await page.keyboard.press('Enter');
  await expect(actionsDialog).toHaveCount(0);
  await expect(page.getByText(reference, { exact: true })).toBeVisible();
  const explanationField = page.getByRole('textbox', { name: 'Answer', exact: true });
  await tabTo(page, explanationField, 140);
  await page.keyboard.type(explanation);

  const sendAnswer = sendAnswerButton(page);
  await tabTo(page, sendAnswer, 80);
  await page.keyboard.press('Enter');
  await expect(confirmOutcomeButton(page)).toBeVisible();

  const correctRadio = page.getByRole('radio', { name: 'Correct', exact: true });
  await tabTo(page, correctRadio, 120);
  await page.keyboard.press('ArrowRight');
  const partialRadio = page.getByRole('radio', { name: 'Partial', exact: true });
  await expect(partialRadio).toBeFocused();
  await expect(partialRadio).toHaveAttribute('aria-checked', 'true');
  await expect(correctRadio).toHaveAttribute('aria-checked', 'false');

  const confirm = confirmOutcomeButton(page);
  await tabTo(page, confirm, 120);
  await page.keyboard.press('Enter');
  await expect(confirmOutcomeButton(page)).toHaveCount(0);
  await expect(latestStudyCard(page).getByText('Partial', { exact: true }).first()).toBeVisible();
  await expect(latestStudyCard(page).getByText('Partial', { exact: true })).toHaveCount(1);

  const continueButton = latestStudyCard(page).getByRole('button', {
    name: 'Continue',
    exact: true,
  });
  await tabTo(page, continueButton, 120);
  await page.keyboard.press('Enter');
  const nextCard = latestStudyCard(page);
  const nextHeading = nextCard.getByRole('heading', { name: title, exact: true });
  await expect(nextHeading).toBeVisible();
  await expect(nextHeading).toBeFocused();
  await expect(nextCard.getByText('Partial', { exact: true })).toHaveCount(0);
  const nextBegin = nextCard.getByRole('button', { name: 'Begin', exact: true });
  await tabTo(page, nextBegin);
  await page.keyboard.press('Enter');
  await expect(answerField(page)).toHaveValue('');
  await expect(askQuestionButton(page)).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);
});
