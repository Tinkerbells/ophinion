import { expect, observeNetwork, readAttempts, routePracticeWire, test } from './practice-fixtures';
import {
  chooseAssessment,
  connectDaemon,
  createConcept,
  explain,
  openPractice,
  openRecall,
  planRow,
  revealReference,
  saveAttemptButton,
  savedHeading,
  submitAttempt,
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
  await openPractice(page);
  const baseOrigin = new URL(page.url()).origin;
  await connectDaemon(page, daemon.endpoint, daemon.token);
  await createConcept(page, title, reference);
  await openRecall(page, 1, title);
  await explain(page, explanation);
  await revealReference(page);
  await chooseAssessment(page, 'Incorrect');

  // Hold the daemon's acceptance frame so the pending UI is deterministic, then lose it at the wire.
  wire.armResponseHold();
  await submitAttempt(page);
  await wire.waitForAttemptRequest(1);
  await wire.waitForHold();

  await expect(page.getByText('Saving', { exact: true })).toBeVisible();
  await expect(saveAttemptButton(page)).toBeDisabled();
  await expect(saveAttemptButton(page)).toHaveAttribute('aria-busy', 'true');
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);
  expect(wire.attemptResponses).toHaveLength(1);
  expect(wire.attemptResponses[0]?.payload?.status).toBe('accepted');

  // Drop the acknowledgement and tear down the socket before the page sees confirmation.
  wire.dropHeldResponseAndClose();
  expect(wire.droppedResponse).toBe(wire.attemptResponses[0]);

  // The client reconnects and replays the same transaction identity; the daemon dedupes by receipt.
  await wire.waitForAttemptRequest(2);
  const [firstRequest, replayRequest] = wire.attemptRequests;
  expect(firstRequest).toBeDefined();
  expect(replayRequest).toEqual(firstRequest);
  expect(firstRequest).toMatchObject({
    mode: 'recall',
    outcome: 'incorrect',
    selfExplanation: explanation,
  });
  expect(firstRequest?.sessionId).toBeTruthy();
  expect(firstRequest?.conceptId).toBeTruthy();
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);

  await expect(savedHeading(page)).toBeVisible();
  await expect.poll(() => wire.attemptResponses.length).toBe(2);
  expect(wire.attemptResponses[1]?.payload?.status).toBe('accepted');
  await expect(savedHeading(page)).toBeFocused();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await expect(page.getByText(`Next: ${title}`, { exact: true })).toBeVisible();

  const attemptsAfterReconnect = await readAttempts(daemon.dataDir);
  expect(attemptsAfterReconnect).toHaveLength(1);
  expect(attemptsAfterReconnect[0]).toMatchObject({
    conceptId: firstRequest?.conceptId,
    mode: 'recall',
    outcome: 'incorrect',
    selfExplanation: explanation,
  });
  expect(attemptsAfterReconnect[0]?.attemptId).toBeTruthy();
  expect(attemptsAfterReconnect[0]?.sessionId).toBeTruthy();

  await page.getByRole('button', { name: 'Finish', exact: true }).click();
  await expect(planRow(page, 1, title)).toBeVisible();
  await expect(planRow(page, 1, title)).toContainText('Relearn');

  const connectionsBeforeRestart = wire.connections.length;
  const attemptRequestsBeforeRestart = wire.attemptRequests.length;
  await daemon.restart();

  // The live connection recovers without re-entering credentials and without resubmitting.
  await expect
    .poll(() => wire.connections.length, { timeout: 20_000 })
    .toBeGreaterThan(connectionsBeforeRestart);
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await expect(planRow(page, 1, title)).toBeVisible();
  await expect(planRow(page, 1, title)).toContainText('Relearn');
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);
  expect(wire.attemptRequests).toHaveLength(attemptRequestsBeforeRestart);

  // Reopening the app after the restart forgets the session credential but recovers the plan.
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Practice', exact: true })).toBeVisible();
  await expect(page.getByText('Connected', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'No concepts yet' })).toHaveCount(0);
  await expect(planRow(page, 1, title)).toHaveCount(0);
  await connectDaemon(page, daemon.endpoint, daemon.token);
  await expect(planRow(page, 1, title)).toBeVisible();
  await expect(planRow(page, 1, title)).toContainText('Relearn');
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);
  expect(wire.attemptRequests).toHaveLength(attemptRequestsBeforeRestart);
  await observation.expectNoCredentialLeak(daemon.token);
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});
