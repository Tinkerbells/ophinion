import { expect, observeNetwork, readAttempts, readDaemonLog, test } from './practice-fixtures';
import {
  chooseAssessment,
  connectDaemon,
  createConcept,
  explain,
  fillConnection,
  openDestination,
  openPractice,
  openRecall,
  planRow,
  revealReference,
  savedHeading,
  submitAttempt,
} from './practice-helpers';

test('connects on request, refuses bad credentials safely, and completes one confirmed recall attempt from an empty graph', async ({
  page,
  daemon,
}) => {
  const observation = observeNetwork(page);
  const chatDraft = 'Chat draft survives practice';
  const title = 'Derive Bayes rule from conditional probability';
  const reference = 'P(A|B) = P(B|A) P(A) / P(B)';
  const explanation = 'Posterior equals likelihood times prior divided by evidence.';
  const editedExplanation = `${explanation} It normalizes over B.`;
  const invalidEndpointToken = 'invalid-endpoint-token-123';
  const wrongToken = 'wrong-token-456';

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  const baseOrigin = new URL(page.url()).origin;
  await expect(page.getByRole('heading', { name: 'Session workspace' })).toBeVisible();
  await page.getByRole('textbox', { name: 'Message' }).fill(chatDraft);
  await openDestination(page, 'Practice');
  await expect(page).toHaveURL(/\/practice$/);

  // No daemon connection exists until the learner asks for one.
  observation.expectSilent();

  // A rejected endpoint never opens a socket and never invents a plan.
  await fillConnection(page, 'ws://example.com', invalidEndpointToken);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Connection failed');
  await expect(page.getByRole('heading', { name: 'No concepts yet' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Your plan' })).toHaveCount(0);
  observation.expectSilent();
  await observation.expectNoCredentialLeak(invalidEndpointToken);

  // A real auth refusal leaves the form editable and shows no secret or empty plan.
  await fillConnection(page, daemon.endpoint, wrongToken);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Connection failed');
  await expect(page.getByRole('alert')).toContainText('Authentication failed');
  await expect(page.getByText('Connected', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'No concepts yet' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Your plan' })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Daemon endpoint' })).toBeVisible();
  await expect(page.getByLabel('Access token', { exact: true })).toHaveValue('');
  await observation.expectNoCredentialLeak(wrongToken);
  expect(await readDaemonLog(daemon.dataDir)).not.toContain(wrongToken);
  observation.expectNoExternal([baseOrigin], daemon.endpoint);

  await connectDaemon(page, daemon.endpoint, daemon.token);
  await observation.expectNoCredentialLeak(daemon.token);
  expect(await readDaemonLog(daemon.dataDir)).not.toContain(daemon.token);
  await expect(page.getByRole('heading', { name: 'No concepts yet', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Your plan' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Nothing is due right now' })).toHaveCount(0);

  // First concept: validation preserves entered values, and the item is not selectable until
  // the daemon confirms it in the plan.
  await expect(planRow(page, 1, title)).toHaveCount(0);
  const referenceField = page.getByRole('textbox', { name: 'Reference (optional)', exact: true });
  await referenceField.fill(reference);
  await page.getByRole('button', { name: 'Save concept', exact: true }).click();
  await expect(page.getByText('Enter a concept title.', { exact: true })).toBeVisible();
  await expect(referenceField).toHaveValue(reference);
  await expect(planRow(page, 1, title)).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Concept title', exact: true }).fill(title);
  await page.getByRole('button', { name: 'Save concept', exact: true }).click();
  await expect(planRow(page, 1, title)).toBeVisible();
  await expect(planRow(page, 1, title)).toContainText('New');

  // Recall: hidden reference, accessible validation and no evidence before self-assessment.
  await openRecall(page, 1, title);
  await expect(page.getByText(reference, { exact: true })).toHaveCount(0);
  await submitAttempt(page);
  await expect(
    page.getByText('Write your explanation before saving.', { exact: true }),
  ).toBeVisible();
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(0);

  await explain(page, explanation);
  await submitAttempt(page);
  await expect(page.getByRole('alert')).toContainText('Choose a self-assessment before saving.');
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(0);

  await revealReference(page);
  await expect(page.getByText(reference, { exact: true })).toBeVisible();
  const explanationField = page.getByRole('textbox', { name: 'Your explanation', exact: true });
  await expect(explanationField).toHaveValue(explanation);
  await explanationField.fill(editedExplanation);
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(0);

  await chooseAssessment(page, 'Partial');
  await submitAttempt(page);
  await expect(savedHeading(page)).toBeVisible();
  await expect(savedHeading(page)).toBeFocused();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await expect(page.getByText('Partial', { exact: true }).first()).toBeVisible();
  await expect(page.getByText(`Next: ${title}`, { exact: true })).toBeVisible();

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

  // Finishing is allowed even though the same concept remains due.
  await page.getByRole('button', { name: 'Finish', exact: true }).click();
  await expect(savedHeading(page)).toHaveCount(0);
  await expect(planRow(page, 1, title)).toBeVisible();
  await expect(planRow(page, 1, title)).toContainText('Relearn');
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);

  // Chat keeps its draft and stays independent of the practice connection.
  await openDestination(page, 'Session workspace');
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue(chatDraft);
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});

test('nothing-due plan offers refresh without recording evidence', async ({ page, daemon }) => {
  const observation = observeNetwork(page);
  const title = 'Explain the bias-variance tradeoff';
  await page.setViewportSize({ width: 1280, height: 800 });
  await openPractice(page);
  const baseOrigin = new URL(page.url()).origin;
  await connectDaemon(page, daemon.endpoint, daemon.token);
  await createConcept(page, title);
  await expect(planRow(page, 1, title)).toBeVisible();

  await openRecall(page, 1, title);
  await explain(page, 'Bias is error from simple assumptions; variance is sensitivity to samples.');
  await chooseAssessment(page, 'Correct');
  await submitAttempt(page);
  await expect(savedHeading(page)).toBeVisible();
  await expect(page.getByText('Nothing else is due right now', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Finish', exact: true }).click();

  await expect(
    page.getByRole('heading', { name: 'Nothing is due right now', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Refresh plan', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Nothing is due right now', exact: true }),
  ).toBeVisible();
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);
  const attempts = await readAttempts(daemon.dataDir);
  expect(attempts[0]).toMatchObject({ mode: 'recall', outcome: 'correct' });
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});

test('continue opens the refreshed recommendation without recording another attempt', async ({
  page,
  daemon,
}) => {
  const title = 'Explain why a hash table degrades under collisions';
  await page.setViewportSize({ width: 1280, height: 800 });
  await openPractice(page);
  await connectDaemon(page, daemon.endpoint, daemon.token);
  await createConcept(page, title);
  await openRecall(page, 1, title);
  await explain(page, 'Too many keys in one bucket turn lookup into a linear scan.');
  await chooseAssessment(page, 'Partial');
  await submitAttempt(page);
  await expect(savedHeading(page)).toBeVisible();
  await expect(page.getByText(`Next: ${title}`, { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(savedHeading(page)).toHaveCount(0);
  const heading = page.getByRole('heading', { name: title, exact: true });
  await expect(heading).toBeVisible();
  await expect(heading).toBeFocused();
  await expect(page.getByRole('textbox', { name: 'Your explanation', exact: true })).toHaveValue(
    '',
  );
  await expect(page.getByRole('button', { name: 'Save attempt', exact: true })).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);
});
