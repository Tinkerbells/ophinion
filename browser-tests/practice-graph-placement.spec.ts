import type { Page } from '@playwright/test';
import {
  expect,
  observeNetwork,
  readAttempts,
  readConceptIds,
  readJournal,
  removeConceptFromDaemon,
  routePracticeWire,
  test,
} from './practice-fixtures';
import {
  chooseAssessment,
  connectDaemon,
  controlHeight,
  controlWidth,
  DARK_SURFACE,
  expectNoHorizontalScroll,
  LIGHT_SURFACE,
  planRow,
  surfaceBackground,
  tabTo,
} from './practice-helpers';

type LearningDestination = 'Graph' | 'Placement' | 'Practice';

interface ConceptValues {
  readonly title: string;
  readonly description?: string;
  readonly topic?: string;
}

interface ConceptUpsertRecord {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly topic: string;
}

async function openGraph(page: Page): Promise<void> {
  await page.goto('/graph');
  await expect(page.getByRole('heading', { name: 'Graph', exact: true })).toBeVisible();
}

async function openPlacement(page: Page): Promise<void> {
  await page.goto('/placement');
  await expect(page.getByRole('heading', { name: 'Placement', exact: true })).toBeVisible();
}

async function switchDestination(page: Page, label: LearningDestination): Promise<void> {
  const showSidebar = page.getByRole('button', { name: 'Show sidebar', exact: true });
  if (await showSidebar.isVisible()) {
    await showSidebar.click();
  }
  const destination = page.getByRole('button', { name: label, exact: true });
  await expect(destination).toBeVisible();
  await destination.click();
  await expect(page.getByRole('heading', { name: label, exact: true })).toBeVisible();
}

async function fillConceptForm(page: Page, values: ConceptValues): Promise<void> {
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Concept title', exact: true }).fill(values.title);
  if (values.description !== undefined) {
    await dialog
      .getByRole('textbox', { name: 'Description (optional)', exact: true })
      .fill(values.description);
  }
  if (values.topic !== undefined) {
    await dialog.getByRole('textbox', { name: 'Topic (optional)', exact: true }).fill(values.topic);
  }
}

async function waitForDialogClosed(page: Page): Promise<void> {
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

async function createGraphConcept(page: Page, values: ConceptValues): Promise<void> {
  await page.getByRole('button', { name: 'New concept', exact: true }).click();
  await fillConceptForm(page, values);
  await page.getByRole('dialog').getByRole('button', { name: 'Save concept', exact: true }).click();
  await waitForDialogClosed(page);
  await expect(page.getByRole('button', { name: values.title, exact: true })).toBeVisible();
}

async function openConceptEditor(page: Page, title: string): Promise<void> {
  await page.getByRole('button', { name: title, exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'Edit concept', exact: true })).toBeVisible();
}

function placementRow(page: Page, title: string, mastery = 'Unseen') {
  return page.getByRole('button', { name: `${title} — ${mastery}`, exact: true });
}

async function selectPlacementConcept(
  page: Page,
  title: string,
  mastery = 'Unseen',
): Promise<void> {
  const row = placementRow(page, title, mastery);
  await expect(row).toBeVisible();
  await row.click();
  const heading = page.getByRole('heading', { name: title, exact: true });
  await expect(heading).toBeVisible();
  await expect(heading).toBeFocused();
}

function placementExplanationField(page: Page) {
  return page.getByRole('textbox', { name: 'Your explanation (optional)', exact: true });
}

function savePlacementButton(page: Page) {
  return page.getByRole('button', { name: 'Save placement', exact: true });
}

function placementSavedHeading(page: Page) {
  return page.getByRole('heading', { name: 'Placement saved', exact: true });
}

function alertWith(page: Page, text: string) {
  return page.getByRole('alert').filter({ hasText: text });
}

async function expectSurfaceBackground(page: Page, color: string): Promise<void> {
  await expect.poll(async () => surfaceBackground(page)).toBe(color);
}

async function readConceptUpserts(dataDir: string): Promise<ConceptUpsertRecord[]> {
  const records = await readJournal(dataDir);
  const upserts: ConceptUpsertRecord[] = [];
  for (const record of records) {
    if (record.outcome !== 'accepted' || !Array.isArray(record.events)) continue;
    for (const event of record.events) {
      if (event.type !== 'concept.upserted' || typeof event.payload !== 'object') continue;
      const payload = event.payload as { concept?: Record<string, unknown> } | null;
      const concept = payload?.concept;
      if (
        typeof concept?.id !== 'string' ||
        typeof concept.title !== 'string' ||
        typeof concept.topic !== 'string'
      ) {
        continue;
      }
      upserts.push({
        id: concept.id,
        title: concept.title,
        topic: concept.topic,
        ...(typeof concept.description === 'string' ? { description: concept.description } : {}),
      });
    }
  }
  return upserts;
}

async function readRemovedConceptIds(dataDir: string): Promise<string[]> {
  const records = await readJournal(dataDir);
  const ids: string[] = [];
  for (const record of records) {
    if (record.outcome !== 'accepted' || !Array.isArray(record.events)) continue;
    for (const event of record.events) {
      if (event.type !== 'concept.removed' || typeof event.payload !== 'object') continue;
      const payload = event.payload as { conceptId?: unknown } | null;
      if (typeof payload?.conceptId === 'string') ids.push(payload.conceptId);
    }
  }
  return ids;
}

test('graph connects on request, creates and edits concepts, and keeps stable identity', async ({
  page,
  daemon,
}) => {
  const wire = await routePracticeWire(page);
  const observation = observeNetwork(page);
  const first = { title: 'Concept alpha', description: 'Alpha reference', topic: 'algebra' };
  const second = { title: 'Concept beta', description: 'Beta reference', topic: 'algebra' };

  await page.setViewportSize({ width: 1280, height: 800 });
  await openGraph(page);
  const baseOrigin = new URL(page.url()).origin;

  // Opening Graph never connects on its own.
  observation.expectSilent();
  await connectDaemon(page, daemon.endpoint, daemon.token);
  expect(wire.connections).toHaveLength(1);

  const emptyHeading = page.getByRole('heading', {
    name: 'No concepts in your graph',
    exact: true,
  });
  await expect(emptyHeading).toBeVisible();
  await expect(emptyHeading).toBeFocused();

  // Blank validation keeps the sheet open; a held save does not claim inclusion before confirmation.
  await page.getByRole('button', { name: 'New concept', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'New concept', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Save concept', exact: true }).click();
  await expect(dialog.getByText('Enter a concept title.', { exact: true })).toBeVisible();
  expect(wire.conceptRequests).toHaveLength(0);

  await fillConceptForm(page, first);
  wire.suppressLiveUpdates(true);
  wire.armConceptHold();
  await dialog.getByRole('button', { name: 'Save concept', exact: true }).click();
  await wire.waitForConceptRequest(1);
  await wire.waitForConceptHold();

  await expect(dialog.getByText('Saving', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Save concept', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Disconnect', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: first.title, exact: true })).toHaveCount(0);
  expect(wire.conceptRequests).toHaveLength(1);

  wire.releaseHeldConceptResponse();
  await expect(page.getByRole('button', { name: first.title, exact: true })).toBeVisible();
  await waitForDialogClosed(page);
  wire.suppressLiveUpdates(false);
  await expect(page.getByRole('button', { name: 'Disconnect', exact: true })).toBeEnabled();
  expect(await readConceptIds(daemon.dataDir)).toHaveLength(1);

  await createGraphConcept(page, second);
  await expect(page.getByText('algebra', { exact: true })).toBeVisible();
  await expect(
    page.getByText('Mastery: Unseen · Prerequisites: None', { exact: true }),
  ).toHaveCount(2);

  await openConceptEditor(page, second.title);
  const editDialog = page.getByRole('dialog');
  await expect(editDialog.getByRole('textbox', { name: 'Concept title', exact: true })).toHaveValue(
    second.title,
  );
  await expect(
    editDialog.getByRole('textbox', { name: 'Description (optional)', exact: true }),
  ).toHaveValue(second.description ?? '');
  await expect(
    editDialog.getByRole('textbox', { name: 'Topic (optional)', exact: true }),
  ).toHaveValue(second.topic ?? '');
  await editDialog
    .getByRole('textbox', { name: 'Concept title', exact: true })
    .fill('Concept beta edited');
  await editDialog
    .getByRole('textbox', { name: 'Description (optional)', exact: true })
    .fill('Beta reference edited');
  await editDialog.getByRole('textbox', { name: 'Topic (optional)', exact: true }).fill('geometry');
  const saveChanges = editDialog.getByRole('button', { name: 'Save changes', exact: true });
  await saveChanges.click();
  await expect(
    page.getByRole('button', { name: 'Concept beta edited', exact: true }),
  ).toBeVisible();
  await expect(saveChanges).toBeEnabled();
  await editDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await waitForDialogClosed(page);

  await expect(
    page.getByRole('button', { name: 'Concept beta edited', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: second.title, exact: true })).toHaveCount(0);
  await expect(page.getByText('geometry', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: first.title, exact: true })).toBeVisible();

  const upserts = await readConceptUpserts(daemon.dataDir);
  expect(upserts).toHaveLength(3);
  const createdFirst = upserts[0];
  const createdSecond = upserts[1];
  const editedSecond = upserts[2];
  expect(createdFirst?.title).toBe(first.title);
  expect(createdFirst?.description).toBe(first.description);
  expect(createdFirst?.topic).toBe(first.topic);
  expect(createdSecond?.title).toBe(second.title);
  expect(editedSecond).toMatchObject({
    id: createdSecond?.id,
    title: 'Concept beta edited',
    description: 'Beta reference edited',
    topic: 'geometry',
  });
  expect(editedSecond?.id).not.toBe(createdFirst?.id);
  expect(wire.connections).toHaveLength(1);
  await observation.expectNoCredentialLeak(daemon.token);
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});

test('graph rejects prerequisite cycles with the draft kept, refuses removal with dependents, and removes after unlinking', async ({
  page,
  daemon,
}) => {
  const observation = observeNetwork(page);
  const first = { title: 'Cycle root', description: 'Root reference', topic: 'algebra' };
  const second = { title: 'Cycle leaf', description: 'Leaf reference', topic: 'algebra' };

  await page.setViewportSize({ width: 1280, height: 800 });
  await openGraph(page);
  const baseOrigin = new URL(page.url()).origin;
  await connectDaemon(page, daemon.endpoint, daemon.token);
  await createGraphConcept(page, first);
  await createGraphConcept(page, second);

  // Link second -> first as a valid prerequisite.
  await openConceptEditor(page, second.title);
  const leafDialog = page.getByRole('dialog');
  const rootCheckbox = leafDialog.getByRole('checkbox', { name: first.title, exact: true });
  await expect(rootCheckbox).toHaveAttribute('aria-checked', 'false');
  await rootCheckbox.click();
  await expect(rootCheckbox).toHaveAttribute('aria-checked', 'true');
  await leafDialog.getByRole('button', { name: 'Save prerequisites', exact: true }).click();
  await expect(
    page.getByText(`Mastery: Unseen · Prerequisites: ${first.title}`, { exact: true }),
  ).toBeVisible();
  await leafDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await waitForDialogClosed(page);
  await expect(
    page.getByText(`Mastery: Unseen · Prerequisites: ${first.title}`, { exact: true }),
  ).toBeVisible();

  // Link first -> second would create a cycle: refused, graph unchanged, draft selection retained.
  await openConceptEditor(page, first.title);
  const rootDialog = page.getByRole('dialog');
  const leafCheckbox = rootDialog.getByRole('checkbox', { name: second.title, exact: true });
  await expect(leafCheckbox).toHaveAttribute('aria-checked', 'false');
  await leafCheckbox.click();
  await expect(leafCheckbox).toHaveAttribute('aria-checked', 'true');
  await rootDialog.getByRole('button', { name: 'Save prerequisites', exact: true }).click();
  await expect(
    rootDialog.getByRole('heading', { name: 'Prerequisites not saved', exact: true }),
  ).toBeVisible();
  await expect(alertWith(page, 'Prerequisites not saved')).toContainText(
    'Those prerequisites would create a cycle. Choose prerequisites that do not depend on this concept.',
  );
  await expect(leafCheckbox).toHaveAttribute('aria-checked', 'true');
  await expect(rootDialog.getByRole('textbox', { name: 'Concept title', exact: true })).toHaveValue(
    first.title,
  );
  await expect(
    page.getByText('Mastery: Unseen · Prerequisites: None', { exact: true }),
  ).toBeVisible();
  await rootDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await waitForDialogClosed(page);
  await expect(
    page.getByText('Mastery: Unseen · Prerequisites: None', { exact: true }),
  ).toBeVisible();

  // Removing first is refused while second lists it as a prerequisite.
  await openConceptEditor(page, first.title);
  const removalDialog = page.getByRole('dialog');
  await removalDialog.getByRole('button', { name: 'Remove concept', exact: true }).click();
  const confirmHeading = removalDialog.getByRole('heading', {
    name: 'Remove concept?',
    exact: true,
  });
  await expect(confirmHeading).toBeVisible();
  await expect(confirmHeading).toBeFocused();
  await expect(removalDialog).toContainText(`These concepts still depend on it: ${second.title}.`);
  await removalDialog.getByRole('button', { name: 'Confirm remove', exact: true }).click();
  await expect(
    removalDialog.getByRole('heading', { name: 'Removal not confirmed', exact: true }),
  ).toBeVisible();
  await expect(alertWith(page, 'Removal not confirmed')).toContainText(
    'Other concepts still depend on this one. Remove those prerequisite links first.',
  );
  await expect(page.getByRole('button', { name: first.title, exact: true })).toBeVisible();
  expect(await readRemovedConceptIds(daemon.dataDir)).toEqual([]);
  await removalDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(
    removalDialog.getByRole('button', { name: 'Save changes', exact: true }),
  ).toBeVisible();
  await removalDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await waitForDialogClosed(page);
  await expect(page.getByRole('button', { name: first.title, exact: true })).toBeVisible();

  // Unlink the prerequisite, then the confirmed removal succeeds and clears the concept.
  await openConceptEditor(page, second.title);
  const unlinkDialog = page.getByRole('dialog');
  const linkedCheckbox = unlinkDialog.getByRole('checkbox', { name: first.title, exact: true });
  await expect(linkedCheckbox).toHaveAttribute('aria-checked', 'true');
  await linkedCheckbox.click();
  await expect(linkedCheckbox).toHaveAttribute('aria-checked', 'false');
  await unlinkDialog.getByRole('button', { name: 'Save prerequisites', exact: true }).click();
  await expect(
    page.getByText(`Mastery: Unseen · Prerequisites: ${first.title}`, { exact: true }),
  ).toHaveCount(0);
  await unlinkDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await waitForDialogClosed(page);

  const conceptIds = await readConceptIds(daemon.dataDir);
  expect(conceptIds).toHaveLength(2);
  await openConceptEditor(page, first.title);
  const finalDialog = page.getByRole('dialog');
  await finalDialog.getByRole('button', { name: 'Remove concept', exact: true }).click();
  await expect(finalDialog).not.toContainText('These concepts still depend on it:');
  await finalDialog.getByRole('button', { name: 'Confirm remove', exact: true }).click();
  await waitForDialogClosed(page);
  await expect(page.getByRole('button', { name: first.title, exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: second.title, exact: true })).toBeVisible();
  expect(await readRemovedConceptIds(daemon.dataDir)).toEqual([conceptIds[0]]);
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});

test('shared connection keeps confirmed data across Graph, Placement and Practice and disconnects everywhere', async ({
  page,
  daemon,
}) => {
  const wire = await routePracticeWire(page);
  const observation = observeNetwork(page);
  const concept = {
    title: 'Shared graph concept',
    description: 'Shared reference',
    topic: 'systems',
  };

  await page.setViewportSize({ width: 1280, height: 800 });
  await openGraph(page);
  const baseOrigin = new URL(page.url()).origin;
  observation.expectSilent();
  await connectDaemon(page, daemon.endpoint, daemon.token);
  expect(wire.connections).toHaveLength(1);
  await createGraphConcept(page, concept);

  await switchDestination(page, 'Placement');
  await expect(
    page.getByRole('heading', { name: 'Choose a concept to diagnose', exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Connect', exact: true })).toHaveCount(0);
  await expect(placementRow(page, concept.title)).toBeVisible();
  expect(wire.connections).toHaveLength(1);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  await selectPlacementConcept(page, concept.title);
  await chooseAssessment(page, 'Partial');
  await savePlacementButton(page).click();
  await expect(placementSavedHeading(page)).toBeVisible();
  await expect(page.getByText('Updated progress', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Back to concepts', exact: true }).click();
  await expect(placementRow(page, concept.title, 'Learning')).toBeVisible();
  expect(wire.connections).toHaveLength(1);

  await switchDestination(page, 'Practice');
  const row = planRow(page, 1, concept.title);
  await expect(row).toBeVisible();
  await expect(row).toContainText('Relearn');
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  expect(wire.connections).toHaveLength(1);
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);

  // Disconnecting in one destination clears the connection and confirmed data for all of them.
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Connect', exact: true })).toBeVisible();
  const requestsAfterDisconnect = observation.serviceRequests.length;
  const socketsAfterDisconnect = observation.sockets.length;

  await switchDestination(page, 'Graph');
  await expect(
    page.getByRole('heading', { name: 'Connect to your daemon', exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Disconnected', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: concept.title, exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Connect', exact: true })).toBeVisible();
  await expect(page.getByLabel('Access token', { exact: true })).toHaveValue('');

  await switchDestination(page, 'Placement');
  await expect(
    page.getByRole('heading', { name: 'Connect to your daemon', exact: true }),
  ).toBeVisible();
  await expect(placementRow(page, concept.title)).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: 'No concepts to place yet', exact: true }),
  ).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Connect', exact: true })).toBeVisible();

  expect(wire.connections).toHaveLength(1);
  expect(observation.serviceRequests).toHaveLength(requestsAfterDisconnect);
  expect(observation.sockets).toHaveLength(socketsAfterDisconnect);
  await observation.expectNoCredentialLeak(daemon.token);
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});

test('placement validates assessment, reveals references and records mastery outcomes', async ({
  page,
  daemon,
}) => {
  const observation = observeNetwork(page);
  const known = {
    title: 'Known placement concept',
    description: 'Known reference',
    topic: 'algebra',
  };
  const partial = {
    title: 'Partial placement concept',
    description: 'Partial reference',
    topic: 'geometry',
  };
  const incorrect = {
    title: 'Incorrect placement concept',
    description: 'Incorrect reference',
    topic: 'logic',
  };

  await page.setViewportSize({ width: 1280, height: 800 });
  await openPlacement(page);
  const baseOrigin = new URL(page.url()).origin;
  observation.expectSilent();
  await connectDaemon(page, daemon.endpoint, daemon.token);
  const emptyHeading = page.getByRole('heading', {
    name: 'No concepts to place yet',
    exact: true,
  });
  await expect(emptyHeading).toBeVisible();
  await expect(emptyHeading).toBeFocused();

  await switchDestination(page, 'Graph');
  await createGraphConcept(page, known);
  await createGraphConcept(page, partial);
  await createGraphConcept(page, incorrect);
  const conceptIds = await readConceptIds(daemon.dataDir);
  expect(conceptIds).toHaveLength(3);

  await switchDestination(page, 'Placement');
  await expect(
    page.getByRole('heading', { name: 'Choose a concept to diagnose', exact: true }),
  ).toBeVisible();
  await expect(page.getByText('algebra', { exact: true })).toBeVisible();
  await expect(page.getByText('geometry', { exact: true })).toBeVisible();
  await expect(page.getByText('logic', { exact: true })).toBeVisible();
  await expect(page.getByText('Mastery: Unseen · Topic: algebra', { exact: true })).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  // Selecting and leaving records nothing.
  await selectPlacementConcept(page, known.title);
  await page.getByRole('button', { name: 'Back to concepts', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Choose a concept to diagnose', exact: true }),
  ).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  await selectPlacementConcept(page, known.title);
  await expect(page.getByText(known.description, { exact: true })).toHaveCount(0);
  const explanationField = placementExplanationField(page);
  await explanationField.fill('Posterior equals likelihood times prior over evidence.');
  await page.getByRole('button', { name: 'Reveal reference', exact: true }).click();
  await expect(page.getByText(known.description, { exact: true })).toBeVisible();
  await expect(explanationField).toHaveValue(
    'Posterior equals likelihood times prior over evidence.',
  );
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  // Missing assessment blocks saving without losing the explanation.
  await savePlacementButton(page).click();
  await expect(alertWith(page, 'Choose a self-assessment before saving.')).toContainText(
    'Choose correct, partial or incorrect before saving.',
  );
  await expect(explanationField).toHaveValue(
    'Posterior equals likelihood times prior over evidence.',
  );
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  await chooseAssessment(page, 'Correct');
  await savePlacementButton(page).click();
  const savedKnown = placementSavedHeading(page);
  await expect(savedKnown).toBeVisible();
  await expect(savedKnown).toBeFocused();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await expect(page.getByText('Correct', { exact: true }).first()).toBeVisible();
  await expect(
    page.getByText('Mastery: Mastered (by diagnostic) · Topic: algebra', { exact: true }),
  ).toBeVisible();
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);
  const firstAttempt = (await readAttempts(daemon.dataDir))[0];
  expect(firstAttempt).toMatchObject({
    conceptId: conceptIds[0],
    mode: 'diagnostic',
    outcome: 'correct',
    selfExplanation: 'Posterior equals likelihood times prior over evidence.',
  });
  expect(firstAttempt?.attemptId).toBeTruthy();
  expect(firstAttempt?.sessionId).toBeTruthy();

  await page.getByRole('button', { name: 'Diagnose another', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Choose a concept to diagnose', exact: true }),
  ).toBeVisible();
  await expect(placementRow(page, known.title, 'Mastered')).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);

  await selectPlacementConcept(page, partial.title);
  await chooseAssessment(page, 'Partial');
  await savePlacementButton(page).click();
  await expect(placementSavedHeading(page)).toBeVisible();
  await expect(
    page.getByText('Mastery: Learning · Re-explanation required · Topic: geometry', {
      exact: true,
    }),
  ).toBeVisible();
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(2);
  expect((await readAttempts(daemon.dataDir))[1]).toMatchObject({
    conceptId: conceptIds[1],
    mode: 'diagnostic',
    outcome: 'partial',
  });
  await page.getByRole('button', { name: 'Back to concepts', exact: true }).click();
  await expect(placementRow(page, partial.title, 'Learning')).toBeVisible();
  await expect(
    page.getByText('Mastery: Learning · Topic: geometry', { exact: true }),
  ).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toHaveLength(2);

  await selectPlacementConcept(page, incorrect.title);
  await chooseAssessment(page, 'Incorrect');
  await savePlacementButton(page).click();
  await expect(placementSavedHeading(page)).toBeVisible();
  await expect(
    page.getByText('Mastery: Learning · Re-explanation required · Topic: logic', { exact: true }),
  ).toBeVisible();
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(3);
  expect((await readAttempts(daemon.dataDir))[2]).toMatchObject({
    conceptId: conceptIds[2],
    mode: 'diagnostic',
    outcome: 'incorrect',
  });
  await page.getByRole('button', { name: 'Diagnose another', exact: true }).click();
  await expect(placementRow(page, incorrect.title, 'Learning')).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toHaveLength(3);
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});

test('placement disables duplicate submissions while the diagnostic attempt is pending', async ({
  page,
  daemon,
}) => {
  const wire = await routePracticeWire(page);
  const observation = observeNetwork(page);
  const concept = {
    title: 'Duplicate placement concept',
    description: 'Duplicate reference',
    topic: 'algebra',
  };

  await page.setViewportSize({ width: 1280, height: 800 });
  await openGraph(page);
  const baseOrigin = new URL(page.url()).origin;
  await connectDaemon(page, daemon.endpoint, daemon.token);
  await createGraphConcept(page, concept);
  await switchDestination(page, 'Placement');
  await selectPlacementConcept(page, concept.title);
  await placementExplanationField(page).fill('Duplicate draft');
  await chooseAssessment(page, 'Correct');

  wire.armResponseHold();
  await savePlacementButton(page).click();
  await wire.waitForAttemptRequest(1);
  await wire.waitForHold();

  await expect(
    page.getByText('Saving your placement. Duplicate submissions are disabled.', { exact: true }),
  ).toBeVisible();
  const pendingSave = savePlacementButton(page);
  await expect(pendingSave).toBeVisible();
  await expect(pendingSave).toBeDisabled();
  await expect(pendingSave).toHaveAttribute('aria-busy', 'true');
  await expect(placementExplanationField(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Back to concepts', exact: true })).toHaveCount(0);
  expect(wire.attemptRequests).toHaveLength(1);
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);

  wire.releaseHeldResponse();
  await expect(placementSavedHeading(page)).toBeVisible();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);
  expect(wire.attemptRequests).toHaveLength(1);
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});

test('placement reconciles a lost acknowledgement without a second diagnostic attempt', async ({
  page,
  daemon,
}) => {
  const wire = await routePracticeWire(page);
  const observation = observeNetwork(page);
  const concept = {
    title: 'Lost ack placement concept',
    description: 'Lost ack reference',
    topic: 'networks',
  };
  const explanation = 'A split cluster must choose consistency or availability.';

  await page.setViewportSize({ width: 1280, height: 800 });
  await openGraph(page);
  const baseOrigin = new URL(page.url()).origin;
  await connectDaemon(page, daemon.endpoint, daemon.token);
  await createGraphConcept(page, concept);
  const conceptId = (await readConceptIds(daemon.dataDir))[0];
  await switchDestination(page, 'Placement');
  await selectPlacementConcept(page, concept.title);
  await placementExplanationField(page).fill(explanation);
  await chooseAssessment(page, 'Incorrect');

  wire.armResponseHold();
  await savePlacementButton(page).click();
  await wire.waitForAttemptRequest(1);
  await wire.waitForHold();
  await expect(page.getByText('Saving', { exact: true })).toBeVisible();
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);
  expect(wire.attemptResponses).toHaveLength(1);
  expect(wire.attemptResponses[0]?.payload?.status).toBe('accepted');

  wire.dropHeldResponseAndClose();
  expect(wire.droppedResponse).toBe(wire.attemptResponses[0]);

  // The client reconnects and replays the same transaction identity; the daemon dedupes it.
  await wire.waitForAttemptRequest(2);
  const [firstRequest, replayRequest] = wire.attemptRequests;
  expect(firstRequest).toBeDefined();
  expect(replayRequest).toEqual(firstRequest);
  expect(firstRequest).toMatchObject({
    conceptId,
    mode: 'diagnostic',
    outcome: 'incorrect',
    selfExplanation: explanation,
  });
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);

  const saved = placementSavedHeading(page);
  await expect(saved).toBeVisible();
  await expect(saved).toBeFocused();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await expect(
    page.getByText('Mastery: Learning · Re-explanation required · Topic: networks', {
      exact: true,
    }),
  ).toBeVisible();
  await expect.poll(() => wire.attemptResponses.length).toBe(2);
  expect(wire.attemptResponses[1]?.payload?.status).toBe('accepted');
  const attempts = await readAttempts(daemon.dataDir);
  expect(attempts).toHaveLength(1);
  expect(attempts[0]).toMatchObject({
    conceptId,
    mode: 'diagnostic',
    outcome: 'incorrect',
    selfExplanation: explanation,
  });

  await page.getByRole('button', { name: 'Diagnose another', exact: true }).click();
  await expect(placementRow(page, concept.title, 'Learning')).toBeVisible();
  expect(wire.attemptRequests).toHaveLength(2);
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});

test('placement keeps the draft and offers a return when the selected concept is removed', async ({
  page,
  daemon,
}) => {
  const observation = observeNetwork(page);
  const concept = {
    title: 'Removed placement concept',
    description: 'Removed reference',
    topic: 'algebra',
  };
  const draft = 'Draft kept after the concept disappears.';

  await page.setViewportSize({ width: 1280, height: 800 });
  await openGraph(page);
  const baseOrigin = new URL(page.url()).origin;
  await connectDaemon(page, daemon.endpoint, daemon.token);
  await createGraphConcept(page, concept);
  const conceptId = (await readConceptIds(daemon.dataDir))[0];
  expect(conceptId).toBeTruthy();

  await switchDestination(page, 'Placement');
  await selectPlacementConcept(page, concept.title);
  await placementExplanationField(page).fill(draft);
  await page.getByRole('button', { name: 'Reveal reference', exact: true }).click();
  await expect(page.getByText(concept.description, { exact: true })).toBeVisible();

  await removeConceptFromDaemon(daemon.endpoint, daemon.token, conceptId ?? '');
  const unavailable = page.getByRole('heading', {
    name: 'Concept no longer available',
    exact: true,
  });
  await expect(unavailable).toBeVisible();
  await expect(unavailable).toBeFocused();
  await expect(alertWith(page, 'This concept is no longer available')).toBeVisible();
  await expect(page.getByText(draft, { exact: true })).toBeVisible();
  await expect(savePlacementButton(page)).toHaveCount(0);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  await page.getByRole('button', { name: 'Return to concepts', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'No concepts to place yet', exact: true }),
  ).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});

test('wide pointer layout keeps compact sizing, preserves drafts and updates appearance live', async ({
  page,
  daemon,
}) => {
  const observation = observeNetwork(page);
  const concept = {
    title: 'Wide layout concept',
    description: 'Wide reference',
    topic: 'algebra',
  };

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: 'light' });
  await openGraph(page);
  const baseOrigin = new URL(page.url()).origin;
  expect(await page.evaluate(() => matchMedia('(pointer: fine)').matches)).toBe(true);
  expect(await surfaceBackground(page)).toBe(LIGHT_SURFACE);

  expect(await controlHeight(page.getByRole('button', { name: 'Connect', exact: true }))).toBe(32);
  expect(
    await controlHeight(page.getByRole('textbox', { name: 'Daemon endpoint', exact: true })),
  ).toBeGreaterThanOrEqual(28);
  expect(
    await controlHeight(page.getByLabel('Access token', { exact: true })),
  ).toBeGreaterThanOrEqual(28);

  await connectDaemon(page, daemon.endpoint, daemon.token);
  await expect(
    page.getByRole('heading', { name: 'No concepts in your graph', exact: true }),
  ).toBeVisible();
  expect(await controlHeight(page.getByRole('button', { name: 'Disconnect', exact: true }))).toBe(
    28,
  );
  expect(await controlHeight(page.getByRole('button', { name: 'New concept', exact: true }))).toBe(
    32,
  );

  await createGraphConcept(page, concept);
  await createGraphConcept(page, {
    title: 'Wide prerequisite',
    description: 'Wide prerequisite reference',
    topic: 'algebra',
  });
  expect(
    await controlHeight(page.getByRole('button', { name: 'Refresh graph', exact: true })),
  ).toBe(32);
  expect(
    await controlHeight(page.getByRole('textbox', { name: 'Search graph', exact: true })),
  ).toBeGreaterThanOrEqual(28);
  expect(await controlHeight(page.getByRole('button', { name: concept.title, exact: true }))).toBe(
    32,
  );

  // Drafts survive live light/dark changes in a sheet.
  await page.getByRole('button', { name: 'New concept', exact: true }).click();
  const createDialog = page.getByRole('dialog');
  await expect(createDialog).toBeVisible();
  const draftTitle = createDialog.getByRole('textbox', { name: 'Concept title', exact: true });
  await draftTitle.fill('Draft survives appearance change');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expectSurfaceBackground(page, DARK_SURFACE);
  await expect(draftTitle).toHaveValue('Draft survives appearance change');
  await page.emulateMedia({ colorScheme: 'light' });
  await expectSurfaceBackground(page, LIGHT_SURFACE);
  await expect(draftTitle).toHaveValue('Draft survives appearance change');
  await createDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await waitForDialogClosed(page);

  await openConceptEditor(page, concept.title);
  const editDialog = page.getByRole('dialog');
  expect(
    await controlHeight(editDialog.getByRole('textbox', { name: 'Concept title', exact: true })),
  ).toBeGreaterThanOrEqual(28);
  expect(
    await controlHeight(editDialog.getByRole('textbox', { name: 'Search concepts', exact: true })),
  ).toBeGreaterThanOrEqual(28);
  expect(
    await controlHeight(
      editDialog.getByRole('checkbox', { name: 'Wide prerequisite', exact: true }),
    ),
  ).toBeGreaterThanOrEqual(32);
  expect(
    await controlHeight(
      editDialog.getByRole('button', { name: 'Save prerequisites', exact: true }),
    ),
  ).toBe(32);
  expect(
    await controlHeight(editDialog.getByRole('button', { name: 'Remove concept', exact: true })),
  ).toBe(32);
  expect(await controlHeight(editDialog.getByRole('button', { name: 'Cancel', exact: true }))).toBe(
    32,
  );
  expect(
    await controlHeight(editDialog.getByRole('button', { name: 'Save changes', exact: true })),
  ).toBe(32);
  await editDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await waitForDialogClosed(page);

  await switchDestination(page, 'Placement');
  await expect(
    page.getByRole('heading', { name: 'Choose a concept to diagnose', exact: true }),
  ).toBeVisible();
  expect(await controlHeight(page.getByRole('button', { name: 'Disconnect', exact: true }))).toBe(
    28,
  );
  expect(await controlHeight(page.getByRole('button', { name: 'Refresh', exact: true }))).toBe(28);
  expect(await controlHeight(placementRow(page, concept.title))).toBeGreaterThanOrEqual(32);

  await selectPlacementConcept(page, concept.title);
  expect(
    await controlHeight(page.getByRole('button', { name: 'Reveal reference', exact: true })),
  ).toBe(32);
  expect(await controlHeight(page.getByRole('radio', { name: 'Partial', exact: true }))).toBe(32);
  expect(await controlHeight(savePlacementButton(page))).toBe(32);
  expect(
    await controlHeight(page.getByRole('button', { name: 'Back to concepts', exact: true })),
  ).toBe(32);

  const placementDraft = placementExplanationField(page);
  await placementDraft.fill('Placement draft survives appearance change.');
  await chooseAssessment(page, 'Partial');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expectSurfaceBackground(page, DARK_SURFACE);
  await expect(placementDraft).toHaveValue('Placement draft survives appearance change.');
  await expect(page.getByRole('radio', { name: 'Partial', exact: true })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await page.emulateMedia({ colorScheme: 'light' });
  await expectSurfaceBackground(page, LIGHT_SURFACE);
  await expect(placementDraft).toHaveValue('Placement draft survives appearance change.');
  await page.getByRole('button', { name: 'Back to concepts', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Choose a concept to diagnose', exact: true }),
  ).toBeVisible();
  await expectNoHorizontalScroll(page);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});

test.describe('compact touch', () => {
  test.use({ viewport: { width: 420, height: 760 }, hasTouch: true });

  test('touch targets and long text stay reachable without horizontal scroll', async ({
    page,
    daemon,
  }) => {
    const observation = observeNetwork(page);
    const longWord = 'unbrokensegment'.repeat(6);
    const title = `Explain ${longWord} conditional independence assumptions for sparse graphical models`;
    const reference = `${longWord} ${Array.from(
      { length: 40 },
      (_, index) => `reference-clause-${index + 1}`,
    ).join(' ')}`;

    await page.emulateMedia({ colorScheme: 'light' });
    await openGraph(page);
    const baseOrigin = new URL(page.url()).origin;
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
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

    await connectDaemon(page, daemon.endpoint, daemon.token);
    await expect(
      page.getByRole('heading', { name: 'No concepts in your graph', exact: true }),
    ).toBeVisible();
    expect(await controlHeight(page.getByRole('button', { name: 'Disconnect', exact: true }))).toBe(
      44,
    );
    expect(
      await controlHeight(page.getByRole('button', { name: 'New concept', exact: true })),
    ).toBe(44);
    await expectNoHorizontalScroll(page);

    await page.getByRole('button', { name: 'New concept', exact: true }).click();
    const createDialog = page.getByRole('dialog');
    await expect(createDialog).toBeVisible();
    expect(
      await controlHeight(
        createDialog.getByRole('textbox', { name: 'Concept title', exact: true }),
      ),
    ).toBeGreaterThanOrEqual(40);
    expect(
      await controlHeight(createDialog.getByRole('button', { name: 'Cancel', exact: true })),
    ).toBe(44);
    await fillConceptForm(page, { title, description: reference, topic: 'long topic heading' });
    await expectNoHorizontalScroll(page);
    await createDialog.getByRole('button', { name: 'Save concept', exact: true }).click();
    await waitForDialogClosed(page);
    const row = page.getByRole('button', { name: title, exact: true });
    await expect(row).toBeVisible();
    await expect(row).toContainText(title);
    expect(await controlHeight(row)).toBeGreaterThanOrEqual(44);
    await expectNoHorizontalScroll(page);

    await createGraphConcept(page, {
      title: 'Foundation concept',
      description: 'Foundation reference',
      topic: 'logic',
    });

    await openConceptEditor(page, title);
    const editDialog = page.getByRole('dialog');
    expect(
      await controlHeight(
        editDialog.getByRole('button', { name: 'Save prerequisites', exact: true }),
      ),
    ).toBe(44);
    expect(
      await controlHeight(editDialog.getByRole('button', { name: 'Remove concept', exact: true })),
    ).toBe(44);
    expect(
      await controlHeight(editDialog.getByRole('button', { name: 'Cancel', exact: true })),
    ).toBe(44);
    expect(
      await controlHeight(editDialog.getByRole('button', { name: 'Save changes', exact: true })),
    ).toBe(44);
    expect(
      await controlHeight(
        editDialog.getByRole('checkbox', { name: 'Foundation concept', exact: true }),
      ),
    ).toBeGreaterThanOrEqual(44);
    await expectNoHorizontalScroll(page);
    await editDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await waitForDialogClosed(page);
    await expectNoHorizontalScroll(page);

    await switchDestination(page, 'Placement');
    await expect(
      page.getByRole('heading', { name: 'Choose a concept to diagnose', exact: true }),
    ).toBeVisible();
    await expectNoHorizontalScroll(page);
    expect(await controlHeight(page.getByRole('button', { name: 'Disconnect', exact: true }))).toBe(
      44,
    );
    expect(await controlHeight(page.getByRole('button', { name: 'Refresh', exact: true }))).toBe(
      44,
    );
    expect(await controlHeight(placementRow(page, title))).toBeGreaterThanOrEqual(44);

    await selectPlacementConcept(page, title);
    await expectNoHorizontalScroll(page);
    const explanationField = placementExplanationField(page);
    expect(await controlHeight(explanationField)).toBeGreaterThanOrEqual(44);
    const reveal = page.getByRole('button', { name: 'Reveal reference', exact: true });
    expect(await controlHeight(reveal)).toBe(44);
    await reveal.click();
    await expect(page.getByText(reference, { exact: true })).toBeVisible();
    await expectNoHorizontalScroll(page);
    const partial = page.getByRole('radio', { name: 'Partial', exact: true });
    expect(await controlHeight(partial)).toBe(44);
    expect(await controlWidth(partial)).toBeGreaterThanOrEqual(44);
    await chooseAssessment(page, 'Partial');
    const save = savePlacementButton(page);
    expect(await controlHeight(save)).toBe(44);
    await expectNoHorizontalScroll(page);
    await save.click();
    await expect(placementSavedHeading(page)).toBeVisible();
    expect(
      await controlHeight(page.getByRole('button', { name: 'Diagnose another', exact: true })),
    ).toBe(44);
    expect(
      await controlHeight(page.getByRole('button', { name: 'Back to concepts', exact: true })),
    ).toBe(44);
    await expectNoHorizontalScroll(page);

    await page.emulateMedia({ colorScheme: 'dark' });
    await expectSurfaceBackground(page, DARK_SURFACE);
    await page.emulateMedia({ colorScheme: 'light' });
    await expectSurfaceBackground(page, LIGHT_SURFACE);
    await expectNoHorizontalScroll(page);
    expect(await readAttempts(daemon.dataDir)).toHaveLength(1);
    await observation.expectNoExternal([baseOrigin], daemon.endpoint);
  });
});

test('keyboard-only navigation completes Graph and Placement flows and restores focus', async ({
  page,
  daemon,
}) => {
  const observation = observeNetwork(page);
  const concept = {
    title: 'Keyboard concept',
    description: 'Keyboard reference',
    topic: 'geometry',
  };
  const explanation = 'Conditioning restricts the sample space to the given event.';

  await page.setViewportSize({ width: 1280, height: 800 });
  await openGraph(page);
  const baseOrigin = new URL(page.url()).origin;
  const endpointField = page.getByRole('textbox', { name: 'Daemon endpoint', exact: true });
  await tabTo(page, endpointField);
  await page.keyboard.type(daemon.endpoint);
  const tokenField = page.getByLabel('Access token', { exact: true });
  await page.keyboard.press('Tab');
  await expect(tokenField).toBeFocused();
  await page.keyboard.type(daemon.token);
  const connect = page.getByRole('button', { name: 'Connect', exact: true });
  await page.keyboard.press('Tab');
  await expect(connect).toBeFocused();
  await page.keyboard.press('Enter');

  const emptyHeading = page.getByRole('heading', {
    name: 'No concepts in your graph',
    exact: true,
  });
  await expect(emptyHeading).toBeVisible();
  await expect(emptyHeading).toBeFocused();

  const newConcept = page.getByRole('button', { name: 'New concept', exact: true });
  await tabTo(page, newConcept);
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  const titleField = dialog.getByRole('textbox', { name: 'Concept title', exact: true });
  await tabTo(page, titleField);
  await page.keyboard.type(concept.title);
  await page.keyboard.press('Tab');
  const descriptionField = dialog.getByRole('textbox', {
    name: 'Description (optional)',
    exact: true,
  });
  await expect(descriptionField).toBeFocused();
  await page.keyboard.type(concept.description);
  await page.keyboard.press('Tab');
  const topicField = dialog.getByRole('textbox', { name: 'Topic (optional)', exact: true });
  await expect(topicField).toBeFocused();
  await page.keyboard.type(concept.topic);
  const saveConcept = dialog.getByRole('button', { name: 'Save concept', exact: true });
  await tabTo(page, saveConcept);
  await page.keyboard.press('Enter');

  const row = page.getByRole('button', { name: concept.title, exact: true });
  await expect(row).toBeVisible();
  await waitForDialogClosed(page);

  // Escape closes the edit sheet and restores focus to the row that opened it.
  await tabTo(page, row);
  await page.keyboard.press('Enter');
  const editDialog = page.getByRole('dialog');
  await expect(editDialog).toBeVisible();
  await expect(
    editDialog.getByRole('heading', { name: 'Edit concept', exact: true }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await waitForDialogClosed(page);
  await expect(row).toBeFocused();

  // Open the sidebar and switch destinations with the keyboard only.
  const showSidebar = page.getByRole('button', { name: 'Show sidebar', exact: true });
  await tabTo(page, showSidebar, 120);
  await page.keyboard.press('Enter');
  const placementDestination = page.getByRole('button', { name: 'Placement', exact: true });
  await expect(placementDestination).toBeVisible();
  await tabTo(page, placementDestination, 160);
  await page.keyboard.press('Enter');
  const chooseHeading = page.getByRole('heading', {
    name: 'Choose a concept to diagnose',
    exact: true,
  });
  await expect(chooseHeading).toBeVisible();
  await expect(chooseHeading).toBeFocused();

  const placementRowButton = placementRow(page, concept.title);
  await tabTo(page, placementRowButton, 80);
  await page.keyboard.press('Enter');
  const conceptHeading = page.getByRole('heading', { name: concept.title, exact: true });
  await expect(conceptHeading).toBeVisible();
  await expect(conceptHeading).toBeFocused();

  const explanationField = placementExplanationField(page);
  await tabTo(page, explanationField);
  await page.keyboard.type(explanation);
  await page.keyboard.press('Tab');
  const reveal = page.getByRole('button', { name: 'Reveal reference', exact: true });
  await expect(reveal).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByText(concept.description, { exact: true })).toBeVisible();

  const correctRadio = page.getByRole('radio', { name: 'Correct', exact: true });
  await tabTo(page, correctRadio);
  await page.keyboard.press('ArrowRight');
  const partialRadio = page.getByRole('radio', { name: 'Partial', exact: true });
  await expect(partialRadio).toBeFocused();
  await expect(partialRadio).toHaveAttribute('aria-checked', 'true');
  await expect(correctRadio).toHaveAttribute('aria-checked', 'false');
  await page.keyboard.press('Tab');

  const savePlacement = savePlacementButton(page);
  await expect(savePlacement).toBeFocused();
  await page.keyboard.press('Enter');
  const saved = placementSavedHeading(page);
  await expect(saved).toBeVisible();
  await expect(saved).toBeFocused();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();

  const diagnoseAnother = page.getByRole('button', { name: 'Diagnose another', exact: true });
  await page.keyboard.press('Tab');
  await expect(diagnoseAnother).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(chooseHeading).toBeVisible();
  await expect(chooseHeading).toBeFocused();
  await expect(placementRow(page, concept.title, 'Learning')).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
});
