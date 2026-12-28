import type { Page } from '@playwright/test';
import {
  expect,
  observeNetwork,
  readAttempts,
  readConceptIds,
  removeConceptFromDaemon,
  routePracticeWire,
  test,
} from './practice-fixtures';
import {
  answerField,
  beginStep,
  chooseAssessment,
  chooseIntent,
  closeStudyActions,
  confirmOutcomeButton,
  connectGraphDaemon,
  connectSettingsDaemon,
  createFirstConcept,
  latestStudyCard,
  openDestination,
  openHome,
  openStudyActions,
  revealReference,
  sendAnswerButton,
  startStudy,
  studyActionButton,
} from './practice-helpers';

function alertWith(page: Page, text: string | RegExp) {
  return page.getByRole('alert').filter({ hasText: text });
}

test('initial concept stays non-selectable until acknowledged', async ({ page, daemon }) => {
  const wire = await routePracticeWire(page);
  const observation = observeNetwork(page);
  const title = 'Explain Bayes theorem for diagnostics';
  await page.setViewportSize({ width: 1280, height: 800 });
  await openHome(page);
  const baseOrigin = new URL(page.url()).origin;
  await connectSettingsDaemon(page, daemon.endpoint, daemon.token);
  await expect(
    page.getByRole('heading', { name: 'Create your first concept', exact: true }),
  ).toBeVisible();
  await page.getByRole('textbox', { name: 'Concept title', exact: true }).fill(title);

  wire.armConceptHold();
  await page.getByRole('button', { name: 'Save concept', exact: true }).click();
  await wire.waitForConceptRequest(1);
  await wire.waitForConceptHold();
  await wire.waitForLiveUpdate('learning.graph.update');
  await wire.waitForLiveUpdate('learning.plan.update');

  const saveConcept = page.getByRole('button', { name: 'Save concept', exact: true });
  await expect(saveConcept).toBeDisabled();
  await expect(saveConcept).toHaveAttribute('aria-busy', 'true');
  await expect(
    page.getByRole('heading', { name: 'Create your first concept', exact: true }),
  ).toBeVisible();
  await expect(studyActionButton(page, 'Start')).toHaveCount(0);
  expect(wire.conceptRequests).toHaveLength(1);

  wire.releaseHeldConceptResponse();
  await expect(studyActionButton(page, 'Start')).toBeVisible();
  await expect(saveConcept).toHaveCount(0);

  await startStudy(page, 'Start');
  const heading = latestStudyCard(page).getByRole('heading', { name: title, exact: true });
  await expect(heading).toBeVisible();
  await expect(heading).toBeFocused();
  expect(wire.conceptRequests).toHaveLength(1);
  expect(await readConceptIds(daemon.dataDir)).toHaveLength(1);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});

test('uncertain concept save preserves values and retries with the same concept identity', async ({
  page,
  daemon,
}) => {
  const wire = await routePracticeWire(page);
  const observation = observeNetwork(page);
  const title = 'Explain memory compaction';
  const reference = 'Moving live objects together to reclaim fragmentation.';
  await page.setViewportSize({ width: 1280, height: 800 });
  await openHome(page);
  const baseOrigin = new URL(page.url()).origin;
  await connectSettingsDaemon(page, daemon.endpoint, daemon.token);

  await expect(
    page.getByRole('heading', { name: 'Create your first concept', exact: true }),
  ).toBeVisible();
  await page.getByRole('textbox', { name: 'Concept title', exact: true }).fill(title);
  await page.getByRole('textbox', { name: 'Reference (optional)', exact: true }).fill(reference);
  wire.armUncertainConceptResponse();
  wire.armReadFailure(2);
  await page.getByRole('button', { name: 'Save concept', exact: true }).click();
  await wire.waitForConceptRequest(1);
  await wire.waitForFailedReads(2);

  const uncertainState = page
    .getByRole('alert')
    .filter({ hasText: /Concept save status uncertain|concept save could not be confirmed/i });
  await expect(uncertainState).toHaveCount(1);
  await expect(uncertainState).toBeVisible();
  const uncertainTitle = page.getByRole('textbox', { name: 'Concept title', exact: true });
  if ((await uncertainTitle.count()) > 0) {
    await expect(uncertainTitle).toHaveValue(title);
    await expect(
      page.getByRole('textbox', { name: 'Reference (optional)', exact: true }),
    ).toHaveValue(reference);
  } else {
    await expect(page.getByText(title, { exact: true }).first()).toBeVisible();
    await expect(page.getByText(reference, { exact: true }).first()).toBeVisible();
  }
  expect(await readConceptIds(daemon.dataDir)).toEqual([]);
  expect(wire.conceptRequests).toHaveLength(1);
  expect(wire.sentAmbiguousResponses).toHaveLength(1);

  const retryRefresh = page.getByRole('button', { name: 'Retry refresh', exact: true });
  await expect(retryRefresh).toHaveCount(1);
  await retryRefresh.click();
  await expect(uncertainState).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: 'Create your first concept', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Concept title', exact: true })).toHaveValue(
    title,
  );
  await expect(
    page.getByRole('textbox', { name: 'Reference (optional)', exact: true }),
  ).toHaveValue(reference);
  const saveConcept = page.getByRole('button', { name: 'Save concept', exact: true });
  await expect(saveConcept).toBeEnabled();

  await saveConcept.click();
  await expect(studyActionButton(page, 'Start')).toBeVisible();
  expect(wire.conceptRequests).toHaveLength(2);
  expect(wire.conceptRequests[1]?.conceptId).toBe(wire.conceptRequests[0]?.conceptId);
  expect(await readConceptIds(daemon.dataDir)).toHaveLength(1);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});

test('lost confirmation request requires an explicit retry after absence is confirmed', async ({
  page,
  daemon,
}) => {
  const wire = await routePracticeWire(page);
  const observation = observeNetwork(page);
  const title = 'Explain write-ahead logging';
  const explanation = 'The log is flushed before the page changes so recovery can replay it.';
  await page.setViewportSize({ width: 1280, height: 800 });
  await openHome(page);
  const baseOrigin = new URL(page.url()).origin;
  await connectSettingsDaemon(page, daemon.endpoint, daemon.token);
  await createFirstConcept(page, title);
  await startStudy(page, 'Start');
  await expect(
    latestStudyCard(page).getByRole('heading', { name: title, exact: true }),
  ).toBeVisible();
  await beginStep(page);
  await chooseIntent(page, 'Answer');
  await answerField(page).fill(explanation);
  await sendAnswerButton(page).click();
  await expect(confirmOutcomeButton(page)).toBeVisible();
  await chooseAssessment(page, 'Partial');

  wire.armDropStudyRequest('confirm');
  await confirmOutcomeButton(page).click();
  await wire.waitForStudyAction('confirm', 1);
  expect(wire.droppedStudyRequest).not.toBeNull();
  await wire.waitForConnections(2);

  const notRecorded = alertWith(page, 'Confirmation was not recorded');
  await expect(notRecorded).toBeVisible();
  await expect(notRecorded).toContainText(
    'The confirmation was not recorded. Check the step and try confirming again.',
  );
  await expect(latestStudyCard(page).getByText(explanation, { exact: true })).toBeVisible();
  expect(wire.studyRequests.filter((entry) => entry.kind === 'confirm')).toHaveLength(1);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  const partial = page.getByRole('radio', { name: 'Partial', exact: true });
  if ((await partial.getAttribute('aria-checked')) !== 'true') {
    await chooseAssessment(page, 'Partial');
  }
  await expect(confirmOutcomeButton(page)).toBeEnabled();
  await confirmOutcomeButton(page).click();
  await expect(confirmOutcomeButton(page)).toHaveCount(0);
  await expect(latestStudyCard(page).getByText('Partial', { exact: true }).first()).toBeVisible();
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);
  expect(wire.studyRequests.filter((entry) => entry.kind === 'confirm')).toHaveLength(2);
  const attempts = await readAttempts(daemon.dataDir);
  expect(attempts).toHaveLength(1);
  expect(attempts[0]).toMatchObject({
    conceptId: expect.any(String),
    mode: 'recall',
    outcome: 'partial',
    selfExplanation: explanation,
    stepId: expect.any(String),
    conceptVersion: expect.any(String),
  });
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});

test('refused confirmation keeps the answer and leaves explicit dismissal actions', async ({
  page,
  daemon,
}) => {
  const wire = await routePracticeWire(page);
  const title = 'Explain stop-the-world collection pause';
  const explanation = 'All mutator threads pause while live objects are marked and moved.';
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
  await answerField(page).fill(explanation);
  await sendAnswerButton(page).click();
  await expect(confirmOutcomeButton(page)).toBeVisible();
  await chooseAssessment(page, 'Incorrect');
  const conceptId = (await readConceptIds(daemon.dataDir))[0];
  expect(conceptId).toBeTruthy();

  // Another client removes the concept while the page misses the live update.
  wire.suppressLiveUpdates(true);
  await removeConceptFromDaemon(daemon.endpoint, daemon.token, conceptId ?? '');
  await expect(page.getByText(explanation, { exact: true })).toBeVisible();
  await confirmOutcomeButton(page).click();
  await wire.waitForStudyAction('confirm', 1);

  const refused = alertWith(page, /Step changed|no longer eligible|Step unavailable/);
  await expect(refused).toBeVisible();
  await expect(page.getByText(explanation, { exact: true })).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Incorrect', exact: true })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  const card = latestStudyCard(page);
  const actions = await openStudyActions(page);
  await expect(actions.getByRole('button', { name: 'Skip', exact: true })).toBeEnabled();
  await closeStudyActions(page);
  await expect(card.getByRole('button', { name: 'Finish', exact: true })).toBeEnabled();
  expect(wire.studyRequests.filter((entry) => entry.kind === 'confirm')).toHaveLength(1);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
  wire.suppressLiveUpdates(false);
});

test('changed graph during recall preserves the draft and reference and returns home', async ({
  page,
  daemon,
}) => {
  const wire = await routePracticeWire(page);
  const title = 'Explain generational collection';
  const reference = 'Young objects die young, so collect the nursery often.';
  const explanation = 'Frequent nursery collections keep pause times small.';
  await page.setViewportSize({ width: 1280, height: 800 });
  await openHome(page);
  await connectSettingsDaemon(page, daemon.endpoint, daemon.token);
  await createFirstConcept(page, title, reference);
  await startStudy(page, 'Start');
  await expect(
    latestStudyCard(page).getByRole('heading', { name: title, exact: true }),
  ).toBeVisible();
  await beginStep(page);
  await chooseIntent(page, 'Answer');
  await answerField(page).fill(explanation);
  await revealReference(page);
  await expect(page.getByText(reference, { exact: true })).toBeVisible();
  const conceptId = (await readConceptIds(daemon.dataDir))[0];
  expect(conceptId).toBeTruthy();

  await removeConceptFromDaemon(daemon.endpoint, daemon.token, conceptId ?? '');
  await sendAnswerButton(page).click();

  const changed = alertWith(page, /Step changed|Answer not saved|no longer eligible/);
  await expect(changed).toBeVisible();
  await expect(answerField(page)).toHaveValue(explanation);
  await expect(page.getByText(reference, { exact: true })).toBeVisible();
  const card = latestStudyCard(page);
  await expect(card.getByRole('button', { name: 'Finish', exact: true })).toBeVisible();
  expect(wire.studyRequests.filter((entry) => entry.kind === 'confirm')).toHaveLength(0);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  await card.getByRole('button', { name: 'Finish', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Continue learning', exact: true })).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
});

test('post-ready projection failures keep confirmed work and retry reads only', async ({
  page,
  daemon,
}) => {
  const wire = await routePracticeWire(page);
  const observation = observeNetwork(page);
  const title = 'Explain virtual memory paging';
  const reference = 'Pages map virtual addresses to physical frames.';
  const explanation = 'Page faults load missing pages and evict inactive ones.';
  await page.setViewportSize({ width: 1280, height: 800 });
  await openHome(page);
  const baseOrigin = new URL(page.url()).origin;
  await connectSettingsDaemon(page, daemon.endpoint, daemon.token);

  // First concept: acceptance survives a failed plan refresh; retry reads only.
  wire.armReadFailure(2);
  await createFirstConcept(page, title, reference);
  await wire.waitForFailedReads(2);
  await expect(
    alertWith(page, 'Concept saved, but your plan could not refresh').first(),
  ).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Concept saved', exact: true })).toBeVisible();
  await expect(
    page.getByText('Your concept is confirmed in the plan. Start learning when you are ready.'),
  ).toHaveCount(0);
  expect(await readConceptIds(daemon.dataDir)).toHaveLength(1);
  expect(wire.conceptRequests).toHaveLength(1);
  await page.getByRole('button', { name: 'Retry refresh', exact: true }).first().click();
  await expect(studyActionButton(page, 'Start')).toBeVisible();
  await expect(alertWith(page, 'Concept saved, but your plan could not refresh')).toHaveCount(0);
  expect(wire.conceptRequests).toHaveLength(1);

  // Confirmation: acceptance survives a failed post-acceptance refresh; retry reads only.
  await startStudy(page, 'Start');
  await expect(
    latestStudyCard(page).getByRole('heading', { name: title, exact: true }),
  ).toBeVisible();
  await beginStep(page);
  await chooseIntent(page, 'Answer');
  await answerField(page).fill(explanation);
  await revealReference(page);
  await sendAnswerButton(page).click();
  await expect(confirmOutcomeButton(page)).toBeVisible();
  await chooseAssessment(page, 'Partial');
  wire.armReadFailure(2);
  await confirmOutcomeButton(page).click();
  await expect(latestStudyCard(page).getByText('Partial', { exact: true }).first()).toBeVisible();
  await wire.waitForFailedReads(4);
  const refreshFailure = alertWith(page, 'Could not refresh learning data. Try again.');
  await expect(refreshFailure.first()).toBeVisible();
  const continueButton = page.getByRole('button', { name: 'Continue', exact: true });
  await expect(continueButton).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Finish', exact: true })).toBeEnabled();
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);
  expect(wire.studyRequests.filter((entry) => entry.kind === 'confirm')).toHaveLength(1);

  await page.getByRole('button', { name: 'Retry refresh', exact: true }).first().click();
  await expect(refreshFailure).toHaveCount(0);
  await expect(continueButton).toBeEnabled();
  expect(wire.studyRequests.filter((entry) => entry.kind === 'confirm')).toHaveLength(1);
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);
  await continueButton.click();
  const nextCard = latestStudyCard(page);
  await expect(nextCard.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await expect(nextCard.getByText('Relearn', { exact: true })).toBeVisible();
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});

test('nothing-due plan offers retry refresh after a failed read without losing confirmed state', async ({
  page,
  daemon,
}) => {
  const wire = await routePracticeWire(page);
  const title = 'Explain cache invalidation strategies';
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
  await answerField(page).fill('Version keys or TTL bounds keep entries stale for a known window.');
  await sendAnswerButton(page).click();
  await chooseAssessment(page, 'Correct');
  await confirmOutcomeButton(page).click();
  await expect(confirmOutcomeButton(page)).toHaveCount(0);
  await expect(latestStudyCard(page).getByText('Correct', { exact: true }).first()).toBeVisible();
  await latestStudyCard(page).getByRole('button', { name: 'Finish', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Nothing is due right now', exact: true }),
  ).toBeVisible();

  wire.armReadFailure(2);
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await wire.waitForFailedReads(2);
  await expect(
    alertWith(page, 'Could not refresh learning data. Try again.').first(),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Nothing is due right now', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Retry refresh', exact: true }).click();
  await expect(alertWith(page, 'Could not refresh learning data. Try again.')).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: 'Nothing is due right now', exact: true }),
  ).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);
  expect(wire.studyRequests.filter((entry) => entry.kind === 'confirm')).toHaveLength(1);
});

test('explicit disconnect resets drafts, selection and initial form state', async ({
  page,
  daemon,
}) => {
  const observation = observeNetwork(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await openHome(page);
  const baseOrigin = new URL(page.url()).origin;
  await connectSettingsDaemon(page, daemon.endpoint, daemon.token);

  await expect(
    page.getByRole('heading', { name: 'Create your first concept', exact: true }),
  ).toBeVisible();
  await page.getByRole('textbox', { name: 'Concept title', exact: true }).fill('Unsaved concept');
  await page
    .getByRole('textbox', { name: 'Reference (optional)', exact: true })
    .fill('Unsaved reference');
  await openDestination(page, 'Graph');
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Connect to your daemon', exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel('Access token', { exact: true })).toHaveValue('');
  await connectGraphDaemon(page, daemon.endpoint, daemon.token);
  await openDestination(page, 'Session workspace');
  await expect(
    page.getByRole('heading', { name: 'Create your first concept', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Concept title', exact: true })).toHaveValue('');
  await expect(
    page.getByRole('textbox', { name: 'Reference (optional)', exact: true }),
  ).toHaveValue('');

  const title = 'Explain generational GC';
  const reference = 'Young objects die young; promote survivors.';
  const explanation = 'Nursery collections keep pause times short.';
  await createFirstConcept(page, title, reference);
  await startStudy(page, 'Start');
  await expect(
    latestStudyCard(page).getByRole('heading', { name: title, exact: true }),
  ).toBeVisible();
  await beginStep(page);
  await chooseIntent(page, 'Answer');
  await answerField(page).fill(explanation);

  // Navigating away keeps the session-local draft within the same connection.
  await openDestination(page, 'Graph');
  await openDestination(page, 'Session workspace');
  await expect(page.getByRole('heading', { name: 'Continue learning', exact: true })).toBeVisible();
  await studyActionButton(page, 'Continue').click();
  await expect(
    latestStudyCard(page).getByRole('heading', { name: title, exact: true }),
  ).toBeVisible();
  await expect(answerField(page)).toHaveValue(explanation);

  // Disconnecting changes the connection identity, so the unsent draft is not carried over.
  await openDestination(page, 'Graph');
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Connect to your daemon', exact: true }),
  ).toBeVisible();
  await connectGraphDaemon(page, daemon.endpoint, daemon.token);
  await openDestination(page, 'Session workspace');
  await expect(page.getByRole('heading', { name: 'Continue learning', exact: true })).toBeVisible();
  await studyActionButton(page, 'Continue').click();
  const resumedCard = latestStudyCard(page);
  await expect(resumedCard.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await expect(answerField(page)).toHaveValue('');

  await answerField(page).fill(explanation);
  await sendAnswerButton(page).click();
  await chooseAssessment(page, 'Partial');
  await openDestination(page, 'Graph');
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Connect to your daemon', exact: true }),
  ).toBeVisible();
  await connectGraphDaemon(page, daemon.endpoint, daemon.token);
  await openDestination(page, 'Session workspace');
  await expect(page.getByRole('heading', { name: 'Continue learning', exact: true })).toBeVisible();
  await studyActionButton(page, 'Continue').click();
  const secondResume = latestStudyCard(page);
  await expect(secondResume.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Partial', exact: true })).toHaveAttribute(
    'aria-checked',
    'false',
  );
  await expect(confirmOutcomeButton(page)).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});
