import {
  expect,
  observeNetwork,
  readAttempts,
  readConceptIds,
  removeConceptFromDaemon,
  routePracticeWire,
  test,
} from './practice-fixtures';
import type { Page } from '@playwright/test';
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

function alertWith(page: Page, text: string) {
  return page.getByRole('alert').filter({ hasText: text });
}

test('initial concept stays non-selectable and blocks Disconnect until acknowledged', async ({
  page,
  daemon,
}) => {
  const wire = await routePracticeWire(page);
  const observation = observeNetwork(page);
  const title = 'Explain Bayes theorem for diagnostics';
  await page.setViewportSize({ width: 1280, height: 800 });
  await openPractice(page);
  const baseOrigin = new URL(page.url()).origin;
  await connectDaemon(page, daemon.endpoint, daemon.token);
  await page.getByRole('textbox', { name: 'Concept title', exact: true }).fill(title);

  wire.armConceptHold();
  await page.getByRole('button', { name: 'Save concept', exact: true }).click();
  await wire.waitForConceptRequest(1);
  await wire.waitForConceptHold();
  await wire.waitForLiveUpdate('learning.graph.update');
  await wire.waitForLiveUpdate('learning.plan.update');

  await expect(page.getByText('Saving', { exact: true })).toBeVisible();
  const disconnect = page.getByRole('button', { name: 'Disconnect', exact: true });
  await expect(disconnect).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Save concept', exact: true })).toBeDisabled();
  await expect(page.getByRole('heading', { name: 'No concepts yet', exact: true })).toBeVisible();
  await expect(planRow(page, 1, title)).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Your plan' })).toHaveCount(0);
  expect(wire.conceptRequests).toHaveLength(1);

  wire.releaseHeldConceptResponse();
  await expect(planRow(page, 1, title)).toBeVisible();
  await expect(disconnect).toBeEnabled();
  await expect(page.getByText('Saving', { exact: true })).toHaveCount(0);

  const heading = await openRecall(page, 1, title);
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
  await openPractice(page);
  const baseOrigin = new URL(page.url()).origin;
  await connectDaemon(page, daemon.endpoint, daemon.token);

  await page.getByRole('textbox', { name: 'Concept title', exact: true }).fill(title);
  await page.getByRole('textbox', { name: 'Reference (optional)', exact: true }).fill(reference);
  wire.armUncertainConceptResponse();
  wire.armReadFailure(2);
  await page.getByRole('button', { name: 'Save concept', exact: true }).click();
  await wire.waitForConceptRequest(1);
  await wire.waitForFailedReads(2);

  const uncertainAlert = alertWith(page, 'Concept save status uncertain');
  await expect(uncertainAlert).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Concept save status uncertain', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Concept title', exact: true })).toHaveCount(0);
  await expect(page.getByText('Concept title', { exact: true })).toBeVisible();
  await expect(page.getByText(title, { exact: true })).toBeVisible();
  await expect(page.getByText('Reference (optional)', { exact: true })).toBeVisible();
  await expect(page.getByText(reference, { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save concept', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Retry refresh', exact: true })).toBeVisible();
  expect(await readConceptIds(daemon.dataDir)).toEqual([]);
  expect(wire.sentAmbiguousResponses).toHaveLength(1);

  await page.getByRole('button', { name: 'Retry refresh', exact: true }).click();
  await expect(uncertainAlert).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'No concepts yet', exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Concept title', exact: true })).toHaveValue(
    title,
  );
  await expect(
    page.getByRole('textbox', { name: 'Reference (optional)', exact: true }),
  ).toHaveValue(reference);
  const saveConcept = page.getByRole('button', { name: 'Save concept', exact: true });
  await expect(saveConcept).toBeEnabled();

  await saveConcept.click();
  await expect(planRow(page, 1, title)).toBeVisible();
  expect(wire.conceptRequests).toHaveLength(2);
  expect(wire.conceptRequests[1]?.conceptId).toBe(wire.conceptRequests[0]?.conceptId);
  expect(await readConceptIds(daemon.dataDir)).toHaveLength(1);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});

test('uncertain attempt shows Save status uncertain and never offers resubmission', async ({
  page,
  daemon,
}) => {
  const wire = await routePracticeWire(page);
  const observation = observeNetwork(page);
  const title = 'Explain write-ahead logging';
  const reference = 'Append the intended change to durable storage before mutating state.';
  const explanation = 'The log is flushed before the page changes so recovery can replay it.';
  await page.setViewportSize({ width: 1280, height: 800 });
  await openPractice(page);
  const baseOrigin = new URL(page.url()).origin;
  await connectDaemon(page, daemon.endpoint, daemon.token);
  await createConcept(page, title, reference);
  await openRecall(page, 1, title);
  await explain(page, explanation);
  await revealReference(page);
  await chooseAssessment(page, 'Partial');

  wire.armUncertainAttemptResponse();
  wire.armReadFailure(2);
  await submitAttempt(page);
  await wire.waitForAttemptRequest(1);
  await wire.waitForFailedReads(2);

  const uncertainAlert = alertWith(page, 'Save status uncertain');
  await expect(uncertainAlert).toBeVisible();
  await expect(page.getByText('Saving', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Your explanation', exact: true })).toHaveCount(0);
  await expect(page.getByText('Your explanation', { exact: true })).toBeVisible();
  await expect(page.getByText(explanation, { exact: true })).toBeVisible();
  await expect(page.getByText(reference, { exact: true })).toBeVisible();
  await expect(page.getByText('Self-assessment', { exact: true })).toBeVisible();
  await expect(page.getByText('Partial', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save attempt', exact: true })).toHaveCount(0);
  const retry = page.getByRole('button', { name: 'Retry refresh', exact: true });
  const back = page.getByRole('button', { name: 'Return to plan', exact: true });
  await expect(retry).toBeVisible();
  await expect(back).toBeVisible();
  await expect(back).toBeDisabled();
  expect(wire.attemptRequests).toHaveLength(1);
  expect(wire.sentAmbiguousResponses).toHaveLength(1);
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);

  await retry.click();
  await expect(back).toBeEnabled();
  await expect(uncertainAlert).toBeVisible();
  await expect(page.getByText(explanation, { exact: true })).toBeVisible();
  await expect(page.getByText(reference, { exact: true })).toBeVisible();
  expect(wire.attemptRequests).toHaveLength(1);
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);

  await back.click();
  await expect(uncertainAlert).toHaveCount(0);
  await expect(planRow(page, 1, title)).toBeVisible();
  await expect(planRow(page, 1, title)).toContainText('Relearn');
  expect(wire.attemptRequests).toHaveLength(1);
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});

test('refused attempt keeps Attempt not saved and an enabled Save attempt', async ({
  page,
  daemon,
}) => {
  const wire = await routePracticeWire(page);
  const title = 'Explain stop-the-world collection pause';
  const explanation = 'All mutator threads pause while live objects are marked and moved.';
  await page.setViewportSize({ width: 1280, height: 800 });
  await openPractice(page);
  await connectDaemon(page, daemon.endpoint, daemon.token);
  await createConcept(page, title);
  await openRecall(page, 1, title);
  await explain(page, explanation);
  await chooseAssessment(page, 'Incorrect');
  const conceptId = (await readConceptIds(daemon.dataDir))[0];
  expect(conceptId).toBeTruthy();

  // Another client removes the concept while the page misses the live update.
  wire.suppressLiveUpdates(true);
  await removeConceptFromDaemon(daemon.endpoint, daemon.token, conceptId ?? '');
  await expect(page.getByRole('textbox', { name: 'Your explanation', exact: true })).toHaveValue(
    explanation,
  );
  await submitAttempt(page);

  await expect(alertWith(page, 'Attempt not saved')).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Your explanation', exact: true })).toHaveValue(
    explanation,
  );
  await expect(page.getByRole('radio', { name: 'Incorrect', exact: true })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  const save = saveAttemptButton(page);
  await expect(save).toBeVisible();
  await expect(save).toBeEnabled();
  expect(wire.attemptRequests).toHaveLength(1);
  expect(wire.attemptResponses[0]?.payload?.status).toBe('rejected');
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
  wire.suppressLiveUpdates(false);
});

test('plan eligibility change during recall preserves the draft and offers Return to plan', async ({
  page,
  daemon,
}) => {
  const wire = await routePracticeWire(page);
  const title = 'Explain generational collection';
  const reference = 'Young objects die young, so collect the nursery often.';
  const explanation = 'Frequent nursery collections keep pause times small.';
  await page.setViewportSize({ width: 1280, height: 800 });
  await openPractice(page);
  await connectDaemon(page, daemon.endpoint, daemon.token);
  await createConcept(page, title, reference);
  await openRecall(page, 1, title);
  await explain(page, explanation);
  await revealReference(page);
  await chooseAssessment(page, 'Partial');
  const conceptId = (await readConceptIds(daemon.dataDir))[0];
  expect(conceptId).toBeTruthy();

  await removeConceptFromDaemon(daemon.endpoint, daemon.token, conceptId ?? '');
  const changedAlert = alertWith(page, 'This concept is no longer in your plan');
  await expect(changedAlert).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Your explanation', exact: true })).toHaveValue(
    explanation,
  );
  await expect(page.getByText(reference, { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save attempt', exact: true })).toHaveCount(0);
  const back = page.getByRole('button', { name: 'Return to plan', exact: true });
  await expect(back).toBeVisible();
  expect(wire.attemptRequests).toHaveLength(0);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  await back.click();
  await expect(changedAlert).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'No concepts yet', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Your plan' })).toHaveCount(0);
});

test('post-ready projection failures keep plan, recall and confirmation visible and retry reads only', async ({
  page,
  daemon,
}) => {
  const wire = await routePracticeWire(page);
  const observation = observeNetwork(page);
  const title = 'Explain virtual memory paging';
  const reference = 'Pages map virtual addresses to physical frames.';
  const explanation = 'Page faults load missing pages and evict inactive ones.';
  await page.setViewportSize({ width: 1280, height: 800 });
  await openPractice(page);
  const baseOrigin = new URL(page.url()).origin;
  await connectDaemon(page, daemon.endpoint, daemon.token);
  await createConcept(page, title, reference);
  const row = planRow(page, 1, title);
  await expect(row).toBeVisible();

  // Plan list: refresh failure keeps the confirmed plan and offers reads-only retry.
  wire.armReadFailure(2);
  await page.getByRole('button', { name: 'Refresh plan', exact: true }).click();
  await wire.waitForFailedReads(2);
  const planAlert = alertWith(page, 'Plan could not refresh');
  await expect(planAlert).toBeVisible();
  await expect(row).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Connect to your daemon' })).toHaveCount(0);
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Retry refresh', exact: true }).click();
  await expect(planAlert).toHaveCount(0);
  await expect(row).toBeVisible();
  await expect(page.getByText('Refreshing plan', { exact: true })).toHaveCount(0);
  expect(wire.failedReadRequests).toHaveLength(2);
  expect(wire.attemptRequests).toHaveLength(0);

  // Recall: refresh failure keeps the draft, reference and assessment; saving waits for fresh data.
  await openRecall(page, 1, title);
  await explain(page, explanation);
  await revealReference(page);
  await chooseAssessment(page, 'Partial');
  wire.armReadFailure(2);
  await page.getByRole('button', { name: 'Refresh plan', exact: true }).click();
  await wire.waitForFailedReads(4);
  const recallAlert = alertWith(page, 'Plan could not refresh');
  await expect(recallAlert).toBeVisible();
  const explanationField = page.getByRole('textbox', {
    name: 'Your explanation',
    exact: true,
  });
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await expect(explanationField).toHaveValue(explanation);
  await expect(page.getByText(reference, { exact: true })).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Partial', exact: true })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  const save = saveAttemptButton(page);
  await expect(save).toBeVisible();
  await expect(save).toBeDisabled();
  expect(wire.attemptRequests).toHaveLength(0);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  // Rows are not selectable while the snapshot is stale.
  await expect(row).toBeDisabled();
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await expect(explanationField).toHaveValue(explanation);

  await page.getByRole('button', { name: 'Retry refresh', exact: true }).click();
  await expect(recallAlert).toHaveCount(0);
  await expect(explanationField).toHaveValue(explanation);
  await expect(save).toBeEnabled();
  await expect(page.getByText('Refreshing plan', { exact: true })).toHaveCount(0);
  expect(wire.failedReadRequests).toHaveLength(4);

  // Confirmation: acceptance survives a failed post-acceptance refresh; retry reads only.
  await page.getByRole('radio', { name: 'Correct', exact: true }).click();
  wire.armReadFailure(2);
  await save.click();
  await expect(savedHeading(page)).toBeVisible();
  const confirmedAlert = alertWith(page, 'Progress saved, but your plan could not refresh');
  await expect(confirmedAlert).toBeVisible();
  await wire.waitForFailedReads(6);
  await expect(page.getByText('Next recommendation', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Finish', exact: true })).toBeEnabled();
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);
  expect(wire.attemptRequests).toHaveLength(1);
  await page.getByRole('button', { name: 'Retry refresh', exact: true }).click();
  await expect(confirmedAlert).toHaveCount(0);
  await expect(page.getByText('Nothing else is due right now', { exact: true })).toBeVisible();
  expect(wire.attemptRequests).toHaveLength(1);
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);

  // Nothing due: refresh failure keeps the state visible and offers retry plus refresh.
  await page.getByRole('button', { name: 'Finish', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Nothing is due right now', exact: true }),
  ).toBeVisible();
  wire.armReadFailure(2);
  await page.getByRole('button', { name: 'Refresh plan', exact: true }).click();
  await wire.waitForFailedReads(8);
  const dueAlert = alertWith(page, 'Plan could not refresh');
  await expect(dueAlert).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Nothing is due right now', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry refresh', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Refresh plan', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Retry refresh', exact: true }).click();
  await expect(dueAlert).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: 'Nothing is due right now', exact: true }),
  ).toBeVisible();
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});

test('explicit disconnect resets drafts, selection and initial form state', async ({
  page,
  daemon,
}) => {
  const observation = observeNetwork(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await openPractice(page);
  const baseOrigin = new URL(page.url()).origin;
  await connectDaemon(page, daemon.endpoint, daemon.token);

  await page.getByRole('textbox', { name: 'Concept title', exact: true }).fill('Unsaved concept');
  await page
    .getByRole('textbox', { name: 'Reference (optional)', exact: true })
    .fill('Unsaved reference');
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
  const connectionHeading = page.getByRole('heading', {
    name: 'Connect to your daemon',
    exact: true,
  });
  await expect(connectionHeading).toBeVisible();
  await expect(connectionHeading).toBeFocused();
  await expect(page.getByLabel('Access token', { exact: true })).toHaveValue('');
  await expect(page.getByRole('heading', { name: 'No concepts yet' })).toHaveCount(0);

  await connectDaemon(page, daemon.endpoint, daemon.token);
  await expect(page.getByRole('heading', { name: 'No concepts yet', exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Concept title', exact: true })).toHaveValue('');
  await expect(
    page.getByRole('textbox', { name: 'Reference (optional)', exact: true }),
  ).toHaveValue('');

  const title = 'Explain generational GC';
  const reference = 'Young objects die young; promote survivors.';
  const explanation = 'Nursery collections keep pause times short.';
  await createConcept(page, title, reference);
  await openRecall(page, 1, title);
  await explain(page, explanation);
  await revealReference(page);
  await chooseAssessment(page, 'Partial');
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(connectionHeading).toBeVisible();
  await expect(connectionHeading).toBeFocused();
  await expect(page.getByRole('textbox', { name: 'Your explanation', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Disconnect', exact: true })).toHaveCount(0);

  await connectDaemon(page, daemon.endpoint, daemon.token);
  const planHeading = page.getByRole('heading', { name: 'Your plan', exact: true });
  await expect(planHeading).toBeVisible();
  await expect(planHeading).toBeFocused();
  await expect(planRow(page, 1, title)).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Your explanation', exact: true })).toHaveCount(0);

  await openRecall(page, 1, title);
  await expect(page.getByRole('textbox', { name: 'Your explanation', exact: true })).toHaveValue(
    '',
  );
  await expect(page.getByRole('button', { name: 'Reveal reference', exact: true })).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Partial', exact: true })).toHaveAttribute(
    'aria-checked',
    'false',
  );
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});
