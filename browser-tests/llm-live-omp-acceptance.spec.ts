// Opt-in live acceptance for chat through the real local daemon and the user's installed OMP.
// Plain chat and the isolated tutor use separate opt-ins. Both use only synthetic inputs.

import type { Locator, Page } from '@playwright/test';
import type { ProviderConfigSnapshot } from '../packages/protocol/src/llm/descriptor';
import {
  connectLlm,
  daemonSettingsRequest,
  readDaemonLog,
  grantLocalChat,
  openModels,
  type DaemonHandle,
} from './llm-fixtures';
import { openDestination, transcriptMessage, waitForSessionRoute } from './llm-helpers';
import {
  answerField,
  chooseAssessment,
  chooseIntent,
  confirmOutcomeButton,
  createFirstConcept,
  sendAnswerButton,
  startStudy,
  studyActionButton,
} from './practice-helpers';
import { expect, observeNetwork, readAttempts, test } from './practice-fixtures';

const LIVE_ENABLED = process.env.OPHINION_LIVE_OMP_ACCEPTANCE === '1';
const LIVE_MODEL_ID = 'alibaba-token-plan/deepseek-v4.1-flash-1214';
const OMP_PROVIDER_ID = 'omp-live';
const OMP_PROVIDER_LABEL = 'OMP Live';
const OMP_COMMAND = process.env.OPHINION_LIVE_OMP_COMMAND ?? 'omp';
const LIVE_PROVIDER_TIMEOUT_MS = 90_000;
const LIVE_TEST_TIMEOUT_MS = 150_000;
const LIVE_REPLY_TIMEOUT_MS = 105_000;

const CONCEPT_TITLE = 'Probability distributions';
const CONCEPT_REFERENCE = 'Mutually exclusive outcomes cover the entire sample space.';
const ANSWER_DRAFT = 'The sum represents the probability of some outcome occurring.';
const LIVE_QUESTION =
  'In one short sentence, why must the probabilities of a discrete distribution sum to 1?';

function studyCardByTitle(page: Page, title: string): Locator {
  return page
    .getByRole('article')
    .filter({ has: page.getByRole('heading', { name: title, exact: true }) })
    .last();
}

async function configureLiveOmp(daemon: DaemonHandle, tutoring = false): Promise<void> {
  const saved = await daemonSettingsRequest(daemon, 'setProviderConfig', {
    config: {
      id: OMP_PROVIDER_ID,
      type: 'omp',
      label: OMP_PROVIDER_LABEL,
      enabled: true,
      settings: {
        command: OMP_COMMAND,
        model: LIVE_MODEL_ID,
        mode: 'rpc',
        timeoutMs: LIVE_PROVIDER_TIMEOUT_MS,
        hostConsent: false,
      },
      tools: { enabled: tutoring, disabledTools: [] },
    },
  });
  if (saved.error !== undefined && saved.error !== null) {
    throw new Error('OMP provider configuration failed');
  }

  const refreshed = await daemonSettingsRequest(daemon, 'refreshCatalog', {
    configId: OMP_PROVIDER_ID,
  });
  if (refreshed.error !== undefined && refreshed.error !== null) {
    throw new Error('OMP provider catalog refresh failed');
  }
  const snapshot = (refreshed.result as { snapshot?: ProviderConfigSnapshot } | undefined)
    ?.snapshot;
  expect(snapshot?.settings?.model).toBe(LIVE_MODEL_ID);
  expect(snapshot?.status?.state).toBe('ready');
  expect(snapshot?.catalog?.models?.some((model) => model.id === LIVE_MODEL_ID)).toBe(true);

  await grantLocalChat(daemon);
  const modelId = `${encodeURIComponent(OMP_PROVIDER_ID)}/${LIVE_MODEL_ID}`;
  const access = await daemonSettingsRequest(daemon, 'getTutorAccess', { modelId });
  if (tutoring) {
    expect(snapshot?.capabilities.isolatedMcpTools).toBe(true);
    expect(access.result).toEqual({ available: true, enabled: false });
    const granted = await daemonSettingsRequest(daemon, 'setTutorAccess', {
      modelId,
      enabled: true,
    });
    expect(granted.result).toEqual({ available: true, enabled: true });
    return;
  }
  expect(access.result).toMatchObject({
    enabled: false,
    available: false,
    reason: expect.any(String),
  });
  const refused = await daemonSettingsRequest(daemon, 'setTutorAccess', { modelId, enabled: true });
  expect(refused.error).toMatchObject({ code: 'unsupported' });
}

/** Selects the exact catalog id through the searchable model picker and confirms selection. */
async function selectLiveModel(page: Page): Promise<void> {
  const trigger = page.getByRole('button', { name: /^Model: / });
  await expect(trigger).toBeVisible();
  await trigger.click();
  const picker = page.getByRole('listbox', { name: 'Model' });
  await expect(picker).toBeVisible();
  const search = picker.getByRole('textbox', { name: 'Search models' });
  await expect(search).toBeVisible();
  await search.fill(LIVE_MODEL_ID);
  const options = picker.getByRole('option');
  await expect(options).toHaveCount(1);
  await expect(options.first()).toBeEnabled();
  await options.first().click();
  await expect(picker).toHaveCount(0);

  await trigger.click();
  const reopened = page.getByRole('listbox', { name: 'Model' });
  await expect(reopened).toBeVisible();
  const reopenedSearch = reopened.getByRole('textbox', { name: 'Search models' });
  await reopenedSearch.fill(LIVE_MODEL_ID);
  const selected = reopened.getByRole('option');
  await expect(selected).toHaveCount(1);
  await expect(selected).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Escape');
  await expect(reopened).toHaveCount(0);
}

test.setTimeout(LIVE_TEST_TIMEOUT_MS);

test('live OMP tutor offers a program through task MCP without generating or applying it', async ({
  page,
  daemon,
}) => {
  // A real guided turn consumes the user's model quota and requires its own opt-in.
  test.skip(
    process.env.OPHINION_LIVE_OMP_TUTOR !== '1',
    'Requires explicit opt-in for a guided turn.',
  );
  await configureLiveOmp(daemon, true);
  await openModels(page);
  await connectLlm(page, daemon.endpoint, daemon.token);
  await openDestination(page, 'Session workspace');
  await selectLiveModel(page);
  await expect(page.getByText('Tutor off', { exact: true })).toHaveCount(0);
  const goal =
    'Offer me a study program for a JavaScript interview in two weeks, focused on promises and async functions. Use the program offer card, but do not generate it yet.';
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill(goal);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const offer = page.getByRole('article', { name: 'Program offer', exact: true });
  await expect(offer.getByRole('button', { name: 'Generate program', exact: true })).toBeEnabled({
    timeout: LIVE_REPLY_TIMEOUT_MS,
  });
  await expect(
    page.getByRole('article', { name: /^Program (generation|review|applied)$/ }),
  ).toHaveCount(0);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
  const log = await readDaemonLog(daemon.dataDir);
  expect(log.includes(goal) || log.includes(daemon.token)).toBe(false);
});

test('live OMP chat sends one fixed question with the exact catalog model and preserves the study answer draft', async ({
  page,
  daemon,
}) => {
  test.skip(!LIVE_ENABLED, 'Set OPHINION_LIVE_OMP_ACCEPTANCE=1 to run the plain chat test.');
  // Configure the real installed OMP provider before opening the UI. The daemon probe runs
  // `omp models --json --no-extensions` and must report the exact catalog selector ready.
  await configureLiveOmp(daemon);

  const observation = observeNetwork(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: 'light' });

  await openModels(page);
  const baseOrigin = new URL(page.url()).origin;
  await connectLlm(page, daemon.endpoint, daemon.token);
  const providerRow = page.getByTestId(`provider-row-${OMP_PROVIDER_ID}`);
  await expect(providerRow).toContainText('Ready');
  await openDestination(page, 'Session workspace');
  await expect(page.getByRole('heading', { name: 'Session workspace', exact: true })).toBeVisible();

  // Select the exact id while the home composer owns the selection so the session inherits it.
  await selectLiveModel(page);
  await createFirstConcept(page, CONCEPT_TITLE, CONCEPT_REFERENCE);
  await expect(studyActionButton(page, 'Start')).toBeVisible();

  const beforeStart = page.url();
  await startStudy(page, 'Start');
  const sessionId = await waitForSessionRoute(page, beforeStart);
  const card = studyCardByTitle(page, CONCEPT_TITLE);
  await expect(card).toBeVisible();
  await expect(card.getByRole('heading', { name: CONCEPT_TITLE, exact: true })).toBeVisible();
  await expect(
    card.getByText(`Explain ${CONCEPT_TITLE} from memory.`, { exact: true }),
  ).toBeVisible();

  // Manual learning step: write an unsent Answer draft, then ask exactly one live question.
  await card.getByRole('button', { name: 'Begin', exact: true }).click();
  await chooseIntent(page, 'Answer');
  await answerField(page).fill(ANSWER_DRAFT);
  await expect(answerField(page)).toHaveValue(ANSWER_DRAFT);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  await chooseIntent(page, 'Ask');
  const askField = page.getByRole('textbox', { name: 'Message', exact: true });
  await expect(askField).toBeVisible();
  await askField.fill(LIVE_QUESTION);
  await page.getByRole('button', { name: 'Send', exact: true }).click();

  await expect(transcriptMessage(page, 'You', LIVE_QUESTION)).toHaveCount(1, {
    timeout: LIVE_REPLY_TIMEOUT_MS,
  });
  const answerLocator = page.locator('[data-testid^="message-answer-"]').last();
  await expect(answerLocator).toBeVisible({ timeout: LIVE_REPLY_TIMEOUT_MS });
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0, {
    timeout: LIVE_REPLY_TIMEOUT_MS,
  });
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: 'Message not sent' })).toHaveCount(0);

  const assistantArticle = page.getByRole('article', { name: /^Assistant:/ });
  await expect(assistantArticle).toHaveCount(1);
  await expect(assistantArticle).toHaveAttribute('aria-label', /^Assistant: .+/);
  const reply = (
    await assistantArticle.locator('[data-testid^="message-answer-"]').innerText()
  ).trim();
  expect(reply.length).toBeGreaterThan(0);
  await expect(assistantArticle.getByText('Stopped', { exact: true })).toHaveCount(0);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  // Returning to Answer keeps the unsent draft, and no attempt exists until confirmation.
  await chooseIntent(page, 'Answer');
  await expect(answerField(page)).toHaveValue(ANSWER_DRAFT);
  await sendAnswerButton(page).click();
  await expect(confirmOutcomeButton(page)).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  await chooseAssessment(page, 'Partial');
  await confirmOutcomeButton(page).click();
  await expect(card.getByText('Partial', { exact: true }).first()).toBeVisible();
  await expect(confirmOutcomeButton(page)).toHaveCount(0);
  await expect
    .poll(async () => (await readAttempts(daemon.dataDir)).length, { timeout: 15_000 })
    .toBe(1);
  const attempts = await readAttempts(daemon.dataDir);
  expect(attempts).toHaveLength(1);
  expect(attempts[0]).toMatchObject({
    sessionId,
    mode: 'recall',
    outcome: 'partial',
    selfExplanation: ANSWER_DRAFT,
    stepId: expect.any(String),
  });

  // Browser traffic stays on the app origin and the loopback daemon; credentials never leak.
  observation.expectNoExternal([baseOrigin], daemon.endpoint);
  await observation.expectNoCredentialLeak(daemon.token);
  expect((await readDaemonLog(daemon.dataDir)).includes(daemon.token)).toBe(false);
});
