import {
  expect,
  observeNetwork,
  readAttempts,
  readConceptIds,
  readDaemonLog,
  test,
} from './practice-fixtures';
import {
  answerField,
  beginStep,
  chooseAssessment,
  chooseIntent,
  chooseStudyAction,
  confirmOutcomeButton,
  connectSettingsDaemon,
  createFirstConcept,
  fillConnection,
  latestStudyCard,
  leaveSettings,
  openHome,
  openSettingsModels,
  openStudyActions,
  revealReference,
  sendAnswerButton,
  startStudy,
  studyActionButton,
  studyActionsDialog,
  submitConnection,
} from './practice-helpers';

test('connects on request, refuses bad credentials safely, and completes one confirmed recall attempt from an empty graph', async ({
  page,
  daemon,
}) => {
  const observation = observeNetwork(page);
  const chatDraft = 'Chat draft stays with Ask';
  const title = 'Derive Bayes rule from conditional probability';
  const reference = 'P(A|B) = P(B|A) P(A) / P(B)';
  const explanation = 'Posterior equals likelihood times prior divided by evidence.';
  const editedExplanation = `${explanation} It normalizes over B.`;
  const invalidEndpointToken = 'invalid-endpoint-token-123';
  const wrongToken = 'wrong-token-456';

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: 'light' });
  await openHome(page);
  const baseOrigin = new URL(page.url()).origin;
  const messageField = page.getByRole('textbox', { name: 'Message' });
  await messageField.fill(chatDraft);

  // No daemon connection exists until the learner asks for one.
  observation.expectSilent();
  await openSettingsModels(page);
  await expect(page).toHaveURL(/\/settings\/models$/);

  // A rejected endpoint never opens a socket and never invents a plan.
  await fillConnection(page, 'ws://example.com', invalidEndpointToken);
  await submitConnection(page);
  await expect(page.getByRole('alert').filter({ hasText: 'Connection failed' })).toContainText(
    'Connection failed',
  );
  await expect(page.getByRole('heading', { name: 'No concepts yet' })).toHaveCount(0);
  await expect(page.getByText('Connected', { exact: true })).toHaveCount(0);
  observation.expectSilent();
  await observation.expectNoCredentialLeak(invalidEndpointToken);

  // A real auth refusal leaves the form editable and shows no secret or empty plan.
  await fillConnection(page, daemon.endpoint, wrongToken);
  await submitConnection(page);
  await expect(page.getByRole('alert').filter({ hasText: 'Connection failed' })).toContainText(
    'Authentication failed',
  );
  await expect(page.getByTestId('connection-status')).not.toHaveText('Connected');
  await expect(page.getByRole('textbox', { name: 'Daemon endpoint' })).toBeVisible();
  await expect(page.getByLabel('Access token', { exact: true })).toHaveValue('');
  await expect(page.getByRole('heading', { name: 'No concepts yet' })).toHaveCount(0);
  await observation.expectNoCredentialLeak(wrongToken);
  expect(await readDaemonLog(daemon.dataDir)).not.toContain(wrongToken);
  observation.expectNoExternal([baseOrigin], daemon.endpoint);

  await fillConnection(page, daemon.endpoint, daemon.token);
  await submitConnection(page);
  await expect(page.getByTestId('connection-status')).toHaveText('Connected');
  await observation.expectNoCredentialLeak(daemon.token);
  expect(await readDaemonLog(daemon.dataDir)).not.toContain(daemon.token);
  await leaveSettings(page);
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { name: 'Session workspace', exact: true })).toBeVisible();
  await expect(messageField).toHaveValue(chatDraft);
  await expect(page.getByRole('heading', { name: 'No concepts yet', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Nothing is due right now' })).toHaveCount(0);

  // First concept: validation preserves entered values and the item is not selectable until the
  // daemon confirms it in the plan.
  await expect(
    page.getByRole('heading', { name: 'Create your first concept', exact: true }),
  ).toBeVisible();
  await expect(studyActionButton(page, 'Start')).toHaveCount(0);
  const referenceField = page.getByRole('textbox', { name: 'Reference (optional)', exact: true });
  await referenceField.fill(reference);
  await page.getByRole('button', { name: 'Save concept', exact: true }).click();
  await expect(page.getByText('Enter a concept title.', { exact: true })).toBeVisible();
  await expect(referenceField).toHaveValue(reference);
  await expect(studyActionButton(page, 'Start')).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Concept title', exact: true }).fill(title);
  await page.getByRole('button', { name: 'Save concept', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Create your first concept', exact: true }),
  ).toHaveCount(0);
  await expect(studyActionButton(page, 'Start')).toBeVisible();
  expect(await readConceptIds(daemon.dataDir)).toHaveLength(1);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  // Recall: hidden reference, accessible validation and no evidence before self-assessment.
  await startStudy(page, 'Start');
  const card = latestStudyCard(page);
  const heading = card.getByRole('heading', { name: title, exact: true });
  await expect(heading).toBeVisible();
  await expect(heading).toBeFocused();
  await expect(page.getByText(reference, { exact: true })).toHaveCount(0);

  await beginStep(page);
  await chooseIntent(page, 'Answer');
  await expect(sendAnswerButton(page)).toBeDisabled();
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  // Reveal stays separate from evidence: the answer remains editable and no attempt is recorded.
  await revealReference(page);
  await expect(page.getByText(reference, { exact: true })).toBeVisible();
  const answerInput = answerField(page);
  await answerInput.fill(explanation);
  await expect(answerInput).toHaveValue(explanation);
  await answerInput.fill(editedExplanation);
  await expect(answerInput).toHaveValue(editedExplanation);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  // Answer and Ask keep separate drafts while the step remains active.
  const askDraft = 'Ask a clarification before answering';
  await chooseIntent(page, 'Ask');
  const askField = page.getByRole('textbox', { name: 'Message', exact: true });
  await expect(askField).toBeVisible();
  await askField.fill(askDraft);
  await chooseIntent(page, 'Answer');
  await expect(answerField(page)).toHaveValue(editedExplanation);
  await chooseIntent(page, 'Ask');
  await expect(askField).toHaveValue(askDraft);
  await chooseIntent(page, 'Answer');

  await expect(sendAnswerButton(page)).toBeEnabled();
  await sendAnswerButton(page).click();
  await expect(confirmOutcomeButton(page)).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  // Missing assessment is identified and dispatches nothing.
  await confirmOutcomeButton(page).click();
  await expect(
    page.getByText('Choose an assessment before confirming.', { exact: true }),
  ).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  await chooseAssessment(page, 'Partial');
  await confirmOutcomeButton(page).click();
  await expect(latestStudyCard(page).getByText('Partial', { exact: true }).first()).toBeVisible();
  await expect(confirmOutcomeButton(page)).toHaveCount(0);

  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);
  const attempts = await readAttempts(daemon.dataDir);
  expect(attempts).toHaveLength(1);
  expect(attempts[0]).toMatchObject({
    conceptId: expect.any(String),
    mode: 'recall',
    outcome: 'partial',
    selfExplanation: editedExplanation,
  });
  expect(attempts[0]?.sessionId).toBeTruthy();
  expect(attempts[0]?.attemptId).toBeTruthy();

  // Finishing is allowed even though the same concept remains due for relearning.
  const finish = latestStudyCard(page).getByRole('button', { name: 'Finish', exact: true });
  await expect(finish).toBeEnabled();
  await finish.click();
  await chooseStudyAction(page, 'Next');
  const relearnCard = latestStudyCard(page);
  await expect(relearnCard.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await expect(relearnCard.getByText('Relearn', { exact: true })).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});

test('nothing-due plan offers refresh without recording evidence', async ({ page, daemon }) => {
  const observation = observeNetwork(page);
  const title = 'Explain the bias-variance tradeoff';
  await page.setViewportSize({ width: 1280, height: 800 });
  await openHome(page);
  const baseOrigin = new URL(page.url()).origin;
  await connectSettingsDaemon(page, daemon.endpoint, daemon.token);
  await createFirstConcept(page, title);
  await expect(studyActionButton(page, 'Start')).toBeVisible();

  await startStudy(page, 'Start');
  await expect(
    latestStudyCard(page).getByRole('heading', { name: title, exact: true }),
  ).toBeVisible();
  await beginStep(page);
  await chooseIntent(page, 'Answer');
  await answerField(page).fill(
    'Bias is error from simple assumptions; variance is sensitivity to samples.',
  );
  await sendAnswerButton(page).click();
  await chooseAssessment(page, 'Correct');
  await confirmOutcomeButton(page).click();
  await expect(confirmOutcomeButton(page)).toHaveCount(0);
  await expect(latestStudyCard(page).getByText('Correct', { exact: true }).first()).toBeVisible();
  const continueButton = latestStudyCard(page).getByRole('button', {
    name: 'Continue',
    exact: true,
  });
  if (await continueButton.isEnabled()) {
    await continueButton.click();
    await expect(
      page.getByRole('heading', { name: 'Nothing is due right now', exact: true }),
    ).toBeVisible();
    const finish = page.getByRole('button', { name: 'Finish', exact: true });
    if (await finish.isVisible()) await finish.click();
  } else {
    await latestStudyCard(page).getByRole('button', { name: 'Finish', exact: true }).click();
  }

  await expect(
    page.getByRole('heading', { name: 'Nothing is due right now', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Nothing is due right now', exact: true }),
  ).toBeVisible();
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);
  const attempts = await readAttempts(daemon.dataDir);
  expect(attempts[0]).toMatchObject({ mode: 'recall', outcome: 'correct' });
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});

test('skip closes the step without credit and excludes the topic for this pass', async ({
  page,
  daemon,
}) => {
  const title = 'Explain consistency models for replicated logs';
  await page.setViewportSize({ width: 1280, height: 800 });
  await openHome(page);
  await connectSettingsDaemon(page, daemon.endpoint, daemon.token);
  await createFirstConcept(page, title);
  await startStudy(page, 'Start');
  const card = latestStudyCard(page);
  await expect(card.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Begin', exact: true })).toBeVisible();

  const actions = await openStudyActions(page);
  await actions.getByRole('button', { name: 'Skip', exact: true }).click();
  await expect(studyActionsDialog(page)).toHaveCount(0);
  const dialog = page.getByRole('dialog', { name: 'Skip this topic?', exact: true });
  await expect(
    dialog.getByRole('heading', { name: 'Skip this topic?', exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByText(
      'This closes the step without credit and excludes the topic from this pass only.',
      { exact: true },
    ),
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Keep studying', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Begin', exact: true })).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  const again = await openStudyActions(page);
  await again.getByRole('button', { name: 'Skip', exact: true }).click();
  await expect(studyActionsDialog(page)).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Skip topic', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(latestStudyCard(page).getByText('Skipped', { exact: true })).toBeVisible();
  const continueAfterSkip = latestStudyCard(page).getByRole('button', {
    name: 'Continue',
    exact: true,
  });
  await expect(continueAfterSkip).toBeVisible();
  await expect(
    latestStudyCard(page).getByRole('button', { name: 'Finish', exact: true }),
  ).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  await continueAfterSkip.click();
  await expect(
    page.getByRole('heading', { name: /^(Nothing is due right now|No eligible items left)$/ }),
  ).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
});

test('continue opens the refreshed recommendation without recording another attempt', async ({
  page,
  daemon,
}) => {
  const title = 'Explain why a hash table degrades under collisions';
  await page.setViewportSize({ width: 1280, height: 800 });
  await openHome(page);
  await connectSettingsDaemon(page, daemon.endpoint, daemon.token);
  await createFirstConcept(page, title);
  await startStudy(page, 'Start');
  await expect(
    latestStudyCard(page).getByRole('heading', { name: title, exact: true }),
  ).toBeVisible();
  await beginStep(page);
  await chooseIntent(page, 'Answer');
  await answerField(page).fill('Too many keys in one bucket turn lookup into a linear scan.');
  await sendAnswerButton(page).click();
  await chooseAssessment(page, 'Partial');
  await confirmOutcomeButton(page).click();
  await expect(confirmOutcomeButton(page)).toHaveCount(0);
  await expect(latestStudyCard(page).getByText('Partial', { exact: true }).first()).toBeVisible();

  const continueButton = page.getByRole('button', { name: 'Continue', exact: true });
  await expect(continueButton).toBeEnabled();
  await continueButton.click();
  const nextCard = latestStudyCard(page);
  const heading = nextCard.getByRole('heading', { name: title, exact: true });
  await expect(heading).toBeVisible();
  await expect(heading).toBeFocused();
  await expect(nextCard.getByText('Relearn', { exact: true })).toBeVisible();
  await beginStep(page);
  await chooseIntent(page, 'Answer');
  await expect(answerField(page)).toHaveValue('');
  await expect(sendAnswerButton(page)).toBeVisible();
  await expect(confirmOutcomeButton(page)).toHaveCount(0);
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);
});
