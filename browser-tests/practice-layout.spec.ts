import { expect, observeNetwork, readAttempts, test } from './practice-fixtures';
import {
  chooseAssessment,
  connectDaemon,
  controlHeight,
  controlWidth,
  createConcept,
  DARK_SURFACE,
  explain,
  LIGHT_SURFACE,
  openPractice,
  openRecall,
  planRow,
  revealReference,
  savedHeading,
  submitAttempt,
  surfaceBackground,
  tabTo,
  expectNoHorizontalScroll,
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
  await openPractice(page);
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
  await expect(page.getByRole('heading', { name: 'No concepts yet', exact: true })).toBeVisible();
  expect(await controlHeight(page.getByRole('button', { name: 'Disconnect', exact: true }))).toBe(
    28,
  );
  expect(await controlHeight(page.getByRole('button', { name: 'Save concept', exact: true }))).toBe(
    32,
  );

  await page.getByRole('button', { name: 'Save concept', exact: true }).click();
  await expect(page.getByText('Enter a concept title.', { exact: true })).toBeVisible();
  await expect(
    page.getByText('You can practice the concept once the daemon confirms it in your plan.'),
  ).toBeVisible();

  await createConcept(page, title, reference);
  const row = planRow(page, 1, title);
  await expect(row).toBeVisible();
  expect(await controlHeight(page.getByRole('button', { name: 'Refresh plan', exact: true }))).toBe(
    28,
  );
  expect(await controlHeight(row)).toBeGreaterThanOrEqual(32);

  await expect(page.locator('.bg-surface0').first()).toHaveCSS('background-color', LIGHT_SURFACE);
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('.bg-surface0').first()).toHaveCSS('background-color', DARK_SURFACE);
  await expect(row).toBeVisible();
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('.bg-surface0').first()).toHaveCSS('background-color', LIGHT_SURFACE);

  await openRecall(page, 1, title);
  expect(
    await controlHeight(page.getByRole('button', { name: 'Reveal reference', exact: true })),
  ).toBe(32);
  expect(await controlHeight(page.getByRole('radio', { name: 'Partial', exact: true }))).toBe(32);
  expect(await controlHeight(page.getByRole('button', { name: 'Save attempt', exact: true }))).toBe(
    32,
  );

  await explain(page, explanation);
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('.bg-surface0').first()).toHaveCSS('background-color', DARK_SURFACE);
  await expect(page.getByRole('textbox', { name: 'Your explanation', exact: true })).toHaveValue(
    explanation,
  );
  await expect(page.getByRole('radio', { name: 'Partial', exact: true })).toBeVisible();
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('.bg-surface0').first()).toHaveCSS('background-color', LIGHT_SURFACE);

  await revealReference(page);
  await expect(page.getByText(reference, { exact: true })).toBeVisible();
  await chooseAssessment(page, 'Partial');
  await submitAttempt(page);
  await expect(savedHeading(page)).toBeVisible();
  expect(await controlHeight(page.getByRole('button', { name: 'Continue', exact: true }))).toBe(32);
  expect(await controlHeight(page.getByRole('button', { name: 'Finish', exact: true }))).toBe(32);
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
    await openPractice(page);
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
    await expect(page.getByRole('heading', { name: 'No concepts yet', exact: true })).toBeVisible();
    expect(await controlHeight(page.getByRole('button', { name: 'Disconnect', exact: true }))).toBe(
      44,
    );
    expect(
      await controlHeight(page.getByRole('button', { name: 'Save concept', exact: true })),
    ).toBe(44);
    expect(
      await controlHeight(page.getByRole('textbox', { name: 'Concept title', exact: true })),
    ).toBeGreaterThanOrEqual(40);
    await expectNoHorizontalScroll(page);

    await createConcept(page, title, reference);
    const row = planRow(page, 1, title);
    await expect(row).toBeVisible();
    expect(await controlHeight(row)).toBeGreaterThanOrEqual(44);
    await expect(row).toContainText(title);
    await expect(row).toContainText('New');
    expect(
      await controlHeight(page.getByRole('button', { name: 'Refresh plan', exact: true })),
    ).toBe(44);
    await expectNoHorizontalScroll(page);

    await openRecall(page, 1, title);
    const back = page.getByRole('button', { name: 'Back', exact: true });
    await expect(back).toBeVisible();
    expect(await controlHeight(back)).toBe(44);
    await expectNoHorizontalScroll(page);

    const explanationField = page.getByRole('textbox', {
      name: 'Your explanation',
      exact: true,
    });
    expect(await controlHeight(explanationField)).toBeGreaterThanOrEqual(44);
    await explanationField.fill(explanation);
    await expectNoHorizontalScroll(page);

    await revealReference(page);
    await expect(page.getByText(reference, { exact: true })).toBeVisible();
    await expect(explanationField).toHaveValue(explanation);
    await expectNoHorizontalScroll(page);

    const partial = page.getByRole('radio', { name: 'Partial', exact: true });
    expect(await controlHeight(partial)).toBe(44);
    expect(await controlWidth(partial)).toBeGreaterThanOrEqual(44);
    await chooseAssessment(page, 'Partial');
    const save = page.getByRole('button', { name: 'Save attempt', exact: true });
    expect(await controlHeight(save)).toBe(44);
    await expectNoHorizontalScroll(page);

    await save.click();
    await expect(savedHeading(page)).toBeVisible();
    expect(await controlHeight(page.getByRole('button', { name: 'Continue', exact: true }))).toBe(
      44,
    );
    expect(await controlHeight(page.getByRole('button', { name: 'Finish', exact: true }))).toBe(44);
    await expectNoHorizontalScroll(page);

    await page.getByRole('button', { name: 'Finish', exact: true }).click();
    await expect(planRow(page, 1, title)).toBeVisible();
    await expectNoHorizontalScroll(page);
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
  await openPractice(page);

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

  const emptyHeading = page.getByRole('heading', { name: 'No concepts yet', exact: true });
  await expect(emptyHeading).toBeVisible();
  await expect(emptyHeading).toBeFocused();

  const titleField = page.getByRole('textbox', { name: 'Concept title', exact: true });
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
  await expect(planRow(page, 1, title)).toBeVisible();

  const row = planRow(page, 1, title);
  await tabTo(page, row);
  await page.keyboard.press('Enter');
  const heading = page.getByRole('heading', { name: title, exact: true });
  await expect(heading).toBeVisible();
  await expect(heading).toBeFocused();
  await expect(page.getByText(reference, { exact: true })).toHaveCount(0);

  const explanationField = page.getByRole('textbox', {
    name: 'Your explanation',
    exact: true,
  });
  await tabTo(page, explanationField);
  await page.keyboard.type(explanation);
  await page.keyboard.press('Tab');
  const reveal = page.getByRole('button', { name: 'Reveal reference', exact: true });
  await expect(reveal).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByText(reference, { exact: true })).toBeVisible();

  const correctRadio = page.getByRole('radio', { name: 'Correct', exact: true });
  await tabTo(page, correctRadio);
  await page.keyboard.press('ArrowRight');
  const partialRadio = page.getByRole('radio', { name: 'Partial', exact: true });
  await expect(partialRadio).toBeFocused();
  await expect(partialRadio).toHaveAttribute('aria-checked', 'true');
  await expect(correctRadio).toHaveAttribute('aria-checked', 'false');
  await page.keyboard.press('Tab');

  const saveAttempt = page.getByRole('button', { name: 'Save attempt', exact: true });
  await expect(saveAttempt).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(savedHeading(page)).toBeVisible();
  await expect(savedHeading(page)).toBeFocused();
  await expect(page.getByText(`Next: ${title}`, { exact: true })).toBeVisible();

  const continueButton = page.getByRole('button', { name: 'Continue', exact: true });
  await page.keyboard.press('Tab');
  await expect(continueButton).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(savedHeading(page)).toHaveCount(0);
  await expect(heading).toBeVisible();
  await expect(heading).toBeFocused();
  await expect(explanationField).toHaveValue('');
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);
});
