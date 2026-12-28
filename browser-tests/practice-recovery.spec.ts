import { expect, observeNetwork, readAttempts, routePracticeWire, test } from './practice-fixtures';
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
  openDestination,
  openHome,
  openSettingsModels,
  revealReference,
  sendAnswerButton,
  startStudy,
  studyActionButton,
  submitConnection,
} from './practice-helpers';

test('lost acknowledgement records one attempt across reconnect and daemon restart', async ({
  page,
  daemon,
}) => {
  const wire = await routePracticeWire(page);
  const observation = observeNetwork(page);
  const title = 'Explain CAP theorem during a partition';
  const reference = 'Under a network partition, choose consistency or availability.';
  const explanation = 'A split cluster must trade consistency against availability.';

  await page.setViewportSize({ width: 1280, height: 800 });
  await openHome(page);
  const baseOrigin = new URL(page.url()).origin;
  await connectSettingsDaemon(page, daemon.endpoint, daemon.token);
  await createFirstConcept(page, title, reference);
  await expect(studyActionButton(page, 'Start')).toBeVisible();
  await startStudy(page, 'Start');
  await expect(
    latestStudyCard(page).getByRole('heading', { name: title, exact: true }),
  ).toBeVisible();
  await beginStep(page);
  await chooseIntent(page, 'Answer');
  await answerField(page).fill(explanation);
  await revealReference(page);
  await expect(page.getByText(reference, { exact: true })).toBeVisible();
  await sendAnswerButton(page).click();
  await expect(confirmOutcomeButton(page)).toBeVisible();
  await chooseAssessment(page, 'Incorrect');
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  // Hold the daemon's acceptance frame so the pending UI is deterministic, then lose it at the wire.
  wire.armResponseHold('confirm');
  await confirmOutcomeButton(page).click();
  await wire.waitForStudyAction('confirm', 1);
  await wire.waitForHold();

  const pendingCard = latestStudyCard(page);
  await expect(pendingCard.getByText('Saving', { exact: true })).toBeVisible();
  await expect(pendingCard.getByRole('button', { name: 'Finish', exact: true })).toBeDisabled();
  await expect(confirmOutcomeButton(page)).toHaveCount(0);
  await expect(
    latestStudyCard(page).getByRole('button', { name: 'Continue', exact: true }),
  ).toBeDisabled();
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);
  const confirmRequest = wire.studyRequests.find((entry) => entry.kind === 'confirm');
  expect(
    wire.studyResponses.some((entry) => entry.payload?.requestId === confirmRequest?.requestId),
  ).toBe(true);

  // Drop the acknowledgement and tear down the socket before the page sees confirmation.
  wire.dropHeldResponseAndClose();

  // The client reconnects, reconciles authoritative state and never blindly resubmits evidence.
  await wire.waitForConnections(2);
  const recovered = latestStudyCard(page);
  await expect(recovered.getByText('Incorrect', { exact: true }).first()).toBeVisible();
  await expect(recovered.getByRole('button', { name: 'Confirm outcome', exact: true })).toHaveCount(
    0,
  );
  await expect(recovered.getByText(explanation, { exact: true })).toBeVisible();
  await expect(recovered.getByText(reference, { exact: true })).toBeVisible();
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);
  expect(wire.studyRequests.filter((entry) => entry.kind === 'confirm')).toHaveLength(1);

  const attemptsAfterReconnect = await readAttempts(daemon.dataDir);
  expect(attemptsAfterReconnect).toHaveLength(1);
  expect(attemptsAfterReconnect[0]).toMatchObject({
    conceptId: expect.any(String),
    mode: 'recall',
    outcome: 'incorrect',
    selfExplanation: explanation,
    stepId: expect.any(String),
    conceptVersion: expect.any(String),
  });
  expect(attemptsAfterReconnect[0]?.attemptId).toBeTruthy();
  expect(attemptsAfterReconnect[0]?.sessionId).toBeTruthy();

  // Finishing leaves the relearn recommendation in the refreshed plan.
  await recovered.getByRole('button', { name: 'Finish', exact: true }).click();
  await chooseStudyAction(page, 'Next');
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);

  const connectionsBeforeRestart = wire.connections.length;
  const confirmRequestsBeforeRestart = wire.studyRequests.filter(
    (entry) => entry.kind === 'confirm',
  ).length;
  await daemon.restart();

  // The live connection recovers without re-entering credentials and without resubmitting.
  await wire.waitForConnections(connectionsBeforeRestart + 1);
  await openDestination(page, 'Graph');
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('main').getByRole('button', { name: title, exact: true }),
  ).toBeVisible();
  await openDestination(page, 'Session workspace');
  await chooseStudyAction(page, 'Next');
  const relearnCard = latestStudyCard(page);
  await expect(relearnCard.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await expect(relearnCard.getByText('Relearn', { exact: true })).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);
  expect(wire.studyRequests.filter((entry) => entry.kind === 'confirm')).toHaveLength(
    confirmRequestsBeforeRestart,
  );

  // Reopening the app after the restart forgets the session credential but recovers the resume.
  const relearnUrl = page.url();
  await page.reload();
  await expect(page.getByText('Connected', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Relearn', { exact: true })).toHaveCount(0);
  await openSettingsModels(page);
  await fillConnection(page, daemon.endpoint, daemon.token);
  await submitConnection(page);
  await expect(page.getByTestId('connection-status')).toHaveText('Connected');
  await leaveSettings(page);
  await openDestination(page, 'Session workspace');
  await studyActionButton(page, 'Continue').click();
  await expect(page).toHaveURL(relearnUrl);
  const restoredCard = latestStudyCard(page);
  await expect(restoredCard.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await expect(restoredCard.getByText('Relearn', { exact: true })).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);
  expect(wire.studyRequests.filter((entry) => entry.kind === 'confirm')).toHaveLength(
    confirmRequestsBeforeRestart,
  );
  await observation.expectNoCredentialLeak(daemon.token);
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});
