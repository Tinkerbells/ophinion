// Integrated chat-first study acceptance against a real local daemon and deterministic fake
// provider. Covers `/program` application, local unsaved chats, mixed model chat, draft isolation,
// revision, Stop, confirmation and reloaded history.

import type { Locator, Page } from '@playwright/test';
import {
  configureHttpProvider,
  connectLlm,
  daemonSettingsRequest,
  expect,
  expectNoExternalOrSecretLeaks,
  FAKE_PROVIDER_SECRET,
  grantLocalChat,
  lastUserMessage,
  openModels,
  setTutorConsent,
  test,
  type DaemonHandle,
  type FakeProviderServer,
} from './llm-fixtures';
import {
  openDestination,
  openSidebar,
  reconnectChat,
  sendMessage,
  sessionRow,
  transcriptMessage,
  waitForSessionRoute,
} from './llm-helpers';
import {
  answerField,
  chooseAssessment,
  chooseIntent,
  confirmOutcomeButton,
  createFirstConcept,
  revealReference,
  sendAnswerButton,
  startStudy,
  studyActionButton,
  submitForFeedbackButton,
} from './practice-helpers';
import { observeNetwork, readAttempts } from './practice-fixtures';

const CONCEPT_TITLE = 'Bayes rule from conditional probability';
const CONCEPT_REFERENCE = 'P(A|B) = P(B|A) P(A) / P(B)';
const CONCEPT_TOPIC = 'probability';
const FIRST_ANSWER = 'Posterior equals likelihood times prior divided by evidence.';
const REVISED_ANSWER = `${FIRST_ANSWER} It normalizes over B.`;
const PROGRAM_DOCUMENT = {
  schemaVersion: 1,
  program: 'chat-first-learning',
  concepts: [
    {
      id: 'bayes-rule',
      title: CONCEPT_TITLE,
      description: CONCEPT_REFERENCE,
      topic: CONCEPT_TOPIC,
      prerequisites: [],
    },
  ],
};

interface ProgramGenerationSummary {
  readonly id: string;
  readonly status: string;
}

function studyCardByTitle(page: Page, title: string): Locator {
  return page
    .getByRole('article')
    .filter({ has: page.getByRole('heading', { name: title, exact: true }) })
    .last();
}

async function latestProgramGeneration(daemon: DaemonHandle): Promise<ProgramGenerationSummary> {
  const response = await daemonSettingsRequest(daemon, 'listProgramGenerations', { limit: 1 });
  if (response.error !== undefined && response.error !== null) {
    throw new Error('Program generation list failed');
  }
  const result = response.result as
    { generations?: Array<{ id?: unknown; status?: unknown }> } | undefined;
  const first = result?.generations?.[0];
  if (first === undefined || typeof first.id !== 'string' || typeof first.status !== 'string') {
    throw new Error('Program generation was not listed');
  }
  return { id: first.id, status: first.status };
}

async function openChatWithProgramCapableProvider(
  page: Page,
  daemon: DaemonHandle,
  provider: FakeProviderServer,
): Promise<void> {
  provider.requiredAuthorization = `Bearer ${FAKE_PROVIDER_SECRET}`;
  // The fake provider returns a valid program document for generation and normal replies for chat.
  provider.reply = (request) => {
    const programPrompt = request.messages.some(
      (message) =>
        message.role === 'system' &&
        message.content.includes('You author Ophinion learning program documents'),
    );
    if (programPrompt) return JSON.stringify(PROGRAM_DOCUMENT);
    return `Reply to: ${lastUserMessage(request.messages)}`;
  };
  await configureHttpProvider(daemon, {
    id: 'http-main',
    label: 'Fake Main',
    baseUrl: provider.baseUrl,
    model: 'alpha',
    apiKey: FAKE_PROVIDER_SECRET,
    timeoutMs: 15_000,
  });
  await grantLocalChat(daemon);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: 'light' });
  await openModels(page);
  await connectLlm(page, daemon.endpoint, daemon.token);
  await openDestination(page, 'Session workspace');
  await expect(page.getByRole('heading', { name: 'Session workspace', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Model: Alpha Model', exact: true })).toBeVisible();
}

test('local /program application starts study in the same chat with drafts, revision, confirmation and reloaded history', async ({
  page,
  daemon,
  provider,
}) => {
  const observation = observeNetwork(page);
  await openChatWithProgramCapableProvider(page, daemon, provider);

  // Generate and apply a program from the home chat. The local session is not saved yet because
  // `/program` replies are local-only.
  const homeUrl = page.url();
  await sendMessage(page, '/program focus on conditional probability');
  const sessionId = await waitForSessionRoute(page, homeUrl);
  const sessionUrl = page.url();
  const programReply = page.getByRole('article').filter({ hasText: 'Program generation' }).last();
  await expect(programReply).toContainText('Status: ready');
  await expect.poll(async () => (await latestProgramGeneration(daemon)).status).toBe('ready');
  const generation = await latestProgramGeneration(daemon);

  await sendMessage(page, `/program apply ${generation.id}`);
  const appliedReply = page.getByRole('article').filter({ hasText: 'Status: applied' }).last();
  await expect(appliedReply).toBeVisible();
  await expect(appliedReply).toContainText(generation.id);

  // Starting study from the session actions saves the local session under the same identity and title.
  await startStudy(page, 'Next');
  const card = studyCardByTitle(page, CONCEPT_TITLE);
  const heading = card.getByRole('heading', { name: CONCEPT_TITLE, exact: true });
  await expect(heading).toBeVisible();
  await expect(heading).toBeFocused();
  expect(new URL(page.url()).pathname).toBe(new URL(sessionUrl).pathname);
  await openSidebar(page);
  await expect(sessionRow(page, sessionId)).toContainText(CONCEPT_TITLE);
  await expect(
    card.getByText(`Explain ${CONCEPT_TITLE} from memory.`, { exact: true }),
  ).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  await card.getByRole('button', { name: 'Begin', exact: true }).click();
  await chooseIntent(page, 'Answer');
  const answerInput = answerField(page);
  await answerInput.fill(FIRST_ANSWER);
  await revealReference(page);
  await expect(card.getByText(CONCEPT_REFERENCE, { exact: true })).toBeVisible();
  await expect(card.getByText('Reference revealed', { exact: true })).toBeVisible();
  await expect(answerInput).toHaveValue(FIRST_ANSWER);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  // Answer and Ask own separate drafts while the active step stays open.
  await chooseIntent(page, 'Ask');
  const messageBox = page.getByRole('textbox', { name: 'Message', exact: true });
  const heldQuestion = 'Hold: clarify how the denominator normalizes';
  await messageBox.fill(heldQuestion);
  await chooseIntent(page, 'Answer');
  await expect(answerField(page)).toHaveValue(FIRST_ANSWER);
  await chooseIntent(page, 'Ask');
  await expect(messageBox).toHaveValue(heldQuestion);

  // Stop an ordinary model question without sending the next draft or disturbing the step.
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const stop = page.getByRole('button', { name: 'Stop', exact: true });
  await expect(stop).toBeVisible();
  await expect.poll(() => provider.chatRequestsFor(heldQuestion).length).toBe(1);
  const nextAskDraft = 'Keep this chat draft after Stop';
  await messageBox.fill(nextAskDraft);
  const abortedBefore = provider.abortedChatRequests.length;
  await stop.click();
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible();
  await expect(messageBox).toHaveValue(nextAskDraft);
  await expect.poll(() => provider.abortedChatRequests.length).toBe(abortedBefore + 1);
  await expect(transcriptMessage(page, 'You', heldQuestion)).toHaveCount(0);
  await expect(transcriptMessage(page, 'Assistant', `Reply to: ${heldQuestion}`)).toHaveCount(0);
  await expect(
    card.getByText('Write your answer in the composer below.', { exact: true }),
  ).toBeVisible();
  await expect(confirmOutcomeButton(page)).toHaveCount(0);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  await chooseIntent(page, 'Answer');
  await expect(answerField(page)).toHaveValue(FIRST_ANSWER);
  await chooseIntent(page, 'Ask');
  await expect(messageBox).toHaveValue(nextAskDraft);

  // A normal model question while the step is active mixes chat and study in one transcript.
  const askQuestion = 'What does the normalizer sum over?';
  await messageBox.fill(askQuestion);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(transcriptMessage(page, 'You', askQuestion)).toBeVisible();
  await expect(transcriptMessage(page, 'Assistant', `Reply to: ${askQuestion}`)).toBeVisible();
  await expect.poll(() => provider.chatRequestsFor(askQuestion).length).toBe(1);
  await chooseIntent(page, 'Answer');
  await expect(answerField(page)).toHaveValue(FIRST_ANSWER);

  // Submitting an answer allows a revision before confirmation; stale assessments cannot confirm.
  await sendAnswerButton(page).click();
  await expect(confirmOutcomeButton(page)).toBeVisible();
  await expect(card.getByText(FIRST_ANSWER, { exact: true })).toBeVisible();
  await chooseAssessment(page, 'Incorrect');
  const incorrectRadio = page.getByRole('radio', { name: 'Incorrect', exact: true });
  await expect(incorrectRadio).toHaveAttribute('aria-checked', 'true');

  await chooseIntent(page, 'Answer');
  const revisedInput = answerField(page);
  await expect(revisedInput).toHaveValue('');
  await revisedInput.fill(REVISED_ANSWER);
  await sendAnswerButton(page).click();
  await expect(card.getByText(REVISED_ANSWER, { exact: true })).toBeVisible();
  await expect(card.getByText(FIRST_ANSWER, { exact: true })).toHaveCount(0);
  await expect(page.getByRole('radio', { name: 'Incorrect', exact: true })).toHaveAttribute(
    'aria-checked',
    'false',
  );
  await confirmOutcomeButton(page).click();
  await expect(
    page.getByText('Choose an assessment before confirming.', { exact: true }),
  ).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  await chooseAssessment(page, 'Partial');
  await confirmOutcomeButton(page).click();
  await expect(card.getByText('Partial', { exact: true }).first()).toBeVisible();
  await expect(confirmOutcomeButton(page)).toHaveCount(0);
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);
  const attempts = await readAttempts(daemon.dataDir);
  expect(attempts).toHaveLength(1);
  expect(attempts[0]).toMatchObject({
    sessionId,
    mode: 'recall',
    outcome: 'partial',
    selfExplanation: REVISED_ANSWER,
    stepId: expect.any(String),
  });

  // Reload and reconnect: the same session keeps the confirmed study card and ordinary chat turn;
  // the local-only `/program` exchange is not persisted history.
  const providerRequestsBeforeReload = provider.chatRequests.length;
  await page.reload();
  await reconnectChat(page, daemon);
  expect(new URL(page.url()).pathname).toBe(new URL(sessionUrl).pathname);
  const restoredCard = studyCardByTitle(page, CONCEPT_TITLE);
  await expect(
    restoredCard.getByRole('heading', { name: CONCEPT_TITLE, exact: true }),
  ).toBeVisible();
  await expect(
    restoredCard.getByText(`Explain ${CONCEPT_TITLE} from memory.`, { exact: true }),
  ).toBeVisible();
  await expect(restoredCard.getByText(REVISED_ANSWER, { exact: true })).toBeVisible();
  await expect(restoredCard.getByText(FIRST_ANSWER, { exact: true })).toHaveCount(0);
  await expect(restoredCard.getByText(CONCEPT_REFERENCE, { exact: true })).toBeVisible();
  await expect(restoredCard.getByText('Partial', { exact: true }).first()).toBeVisible();
  await expect(
    restoredCard.getByRole('button', { name: 'Confirm outcome', exact: true }),
  ).toHaveCount(0);
  await expect(transcriptMessage(page, 'You', askQuestion)).toBeVisible();
  await expect(transcriptMessage(page, 'Assistant', `Reply to: ${askQuestion}`)).toBeVisible();
  await expect(transcriptMessage(page, 'You', heldQuestion)).toHaveCount(0);
  await expect(transcriptMessage(page, 'You', '/program')).toHaveCount(0);
  await expect(page.getByText('Status: applied', { exact: false })).toHaveCount(0);
  const articles = await page.getByRole('article').allInnerTexts();
  expect(articles.findIndex((text) => text.includes(CONCEPT_TITLE))).toBeGreaterThanOrEqual(0);
  expect(articles.findIndex((text) => text.includes(askQuestion))).toBeGreaterThan(
    articles.findIndex((text) => text.includes(CONCEPT_TITLE)),
  );
  await openSidebar(page);
  await expect(sessionRow(page, sessionId)).toContainText(CONCEPT_TITLE);
  expect(provider.chatRequests).toHaveLength(providerRequestsBeforeReload);
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);
  await expectNoExternalOrSecretLeaks(page, observation, daemon);
});

test('Graph-created concept and a local-only /program result keep the same session id across study and model chat', async ({
  page,
  daemon,
  provider,
}) => {
  const observation = observeNetwork(page);
  await openChatWithProgramCapableProvider(page, daemon, provider);

  await openDestination(page, 'Graph');
  await expect(page.getByRole('heading', { name: 'Graph', exact: true })).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'No concepts in your graph', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'New concept', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Concept title', exact: true }).fill(CONCEPT_TITLE);
  await dialog
    .getByRole('textbox', { name: 'Description (optional)', exact: true })
    .fill(CONCEPT_REFERENCE);
  await dialog.getByRole('textbox', { name: 'Topic (optional)', exact: true }).fill(CONCEPT_TOPIC);
  await dialog.getByRole('button', { name: 'Save concept', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('button', { name: CONCEPT_TITLE, exact: true })).toBeVisible();

  await openDestination(page, 'Session workspace');
  await expect(page.getByRole('heading', { name: 'Session workspace', exact: true })).toBeVisible();
  const homeUrl = page.url();
  await sendMessage(page, '/program show');
  const sessionId = await waitForSessionRoute(page, homeUrl);
  const sessionUrl = page.url();
  await expect(
    page.getByRole('article').filter({ hasText: 'No program generations yet.' }).last(),
  ).toBeVisible();

  await startStudy(page, 'Next');
  const card = studyCardByTitle(page, CONCEPT_TITLE);
  await expect(card.getByRole('heading', { name: CONCEPT_TITLE, exact: true })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe(new URL(sessionUrl).pathname);
  await openSidebar(page);
  await expect(sessionRow(page, sessionId)).toContainText(CONCEPT_TITLE);

  await card.getByRole('button', { name: 'Begin', exact: true }).click();
  await chooseIntent(page, 'Answer');
  await answerField(page).fill(FIRST_ANSWER);

  const question = 'Graph concept ordinary model question';
  await chooseIntent(page, 'Ask');
  const messageBox = page.getByRole('textbox', { name: 'Message', exact: true });
  await messageBox.fill(question);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(transcriptMessage(page, 'Assistant', `Reply to: ${question}`)).toBeVisible();
  await chooseIntent(page, 'Answer');
  await expect(answerField(page)).toHaveValue(FIRST_ANSWER);

  await sendAnswerButton(page).click();
  await chooseAssessment(page, 'Correct');
  await confirmOutcomeButton(page).click();
  await expect(card.getByText('Correct', { exact: true }).first()).toBeVisible();
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);

  await page.reload();
  await reconnectChat(page, daemon);
  expect(new URL(page.url()).pathname).toBe(new URL(sessionUrl).pathname);
  const restoredCard = studyCardByTitle(page, CONCEPT_TITLE);
  await expect(restoredCard.getByText(FIRST_ANSWER, { exact: true })).toBeVisible();
  await expect(restoredCard.getByText('Correct', { exact: true }).first()).toBeVisible();
  await expect(transcriptMessage(page, 'You', question)).toBeVisible();
  await expect(transcriptMessage(page, 'Assistant', `Reply to: ${question}`)).toBeVisible();
  await expect(transcriptMessage(page, 'You', '/program')).toHaveCount(0);
  await expect(page.getByText('No program generations yet.', { exact: false })).toHaveCount(0);
  await openSidebar(page);
  await expect(sessionRow(page, sessionId)).toContainText(CONCEPT_TITLE);
  await expectNoExternalOrSecretLeaks(page, observation, daemon);
});

test('manual submission stays local while explicit feedback sends only the fixed response turn', async ({
  page,
  daemon,
  provider,
}) => {
  const observation = observeNetwork(page);
  provider.requiredAuthorization = `Bearer ${FAKE_PROVIDER_SECRET}`;
  await configureHttpProvider(daemon, {
    id: 'http-main',
    label: 'Fake Main',
    baseUrl: provider.baseUrl,
    model: 'alpha',
    apiKey: FAKE_PROVIDER_SECRET,
    timeoutMs: 15_000,
    toolsEnabled: true,
  });
  await grantLocalChat(daemon);
  await setTutorConsent(daemon, 'http-main/alpha', true);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: 'light' });
  await openModels(page);
  await connectLlm(page, daemon.endpoint, daemon.token);
  await openDestination(page, 'Session workspace');
  await expect(page.getByRole('button', { name: 'Model: Alpha Model', exact: true })).toBeVisible();

  await createFirstConcept(page, CONCEPT_TITLE, CONCEPT_REFERENCE);
  await expect(studyActionButton(page, 'Start')).toBeVisible();
  await startStudy(page, 'Start');
  const card = studyCardByTitle(page, CONCEPT_TITLE);
  await card.getByRole('button', { name: 'Begin', exact: true }).click();
  await answerField(page).fill(FIRST_ANSWER);

  // A side question keeps the answer draft private and is not sent as an answer or review.
  const sideQuestion = 'Clarify the denominator without grading my draft';
  await chooseIntent(page, 'Ask');
  const messageBox = page.getByRole('textbox', { name: 'Message', exact: true });
  await messageBox.fill(sideQuestion);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => provider.chatRequestsFor(sideQuestion).length).toBe(1);
  const sideRequest = provider.chatRequestsFor(sideQuestion)[0];
  expect(JSON.stringify(sideRequest?.messages ?? [])).not.toContain(FIRST_ANSWER);
  await expect(transcriptMessage(page, 'Assistant', `Reply to: ${sideQuestion}`)).toBeVisible();
  await chooseIntent(page, 'Answer');
  await expect(answerField(page)).toHaveValue(FIRST_ANSWER);
  await expect(page.getByText(/Shares your answer with .+\. Fees may apply\./)).toBeVisible();
  await expect(submitForFeedbackButton(page)).toBeVisible();

  // The manual alternative saves the answer locally and never contacts the provider.
  const requestsBeforeManual = provider.chatRequests.length;
  await sendAnswerButton(page).click();
  await expect(confirmOutcomeButton(page)).toBeVisible();
  expect(provider.chatRequests).toHaveLength(requestsBeforeManual);
  await expect(card.getByText(FIRST_ANSWER, { exact: true })).toBeVisible();

  // Only the explicit paid action dispatches the fixed response turn.
  const revisedInput = answerField(page);
  await revisedInput.fill(REVISED_ANSWER);
  await submitForFeedbackButton(page).click();
  await expect.poll(() => provider.chatRequests.length).toBe(requestsBeforeManual + 1);
  const feedbackRequest = provider.chatRequests.at(-1);
  expect(lastUserMessage(feedbackRequest?.messages ?? [])).toBe('Answer submitted for feedback.');
  expect(
    feedbackRequest?.messages.some(
      (message) => message.role === 'user' && message.content.includes(REVISED_ANSWER),
    ),
  ).toBe(false);
  await expect(
    transcriptMessage(page, 'Assistant', 'Reply to: Answer submitted for feedback.'),
  ).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
  await expectNoExternalOrSecretLeaks(page, observation, daemon);
});
