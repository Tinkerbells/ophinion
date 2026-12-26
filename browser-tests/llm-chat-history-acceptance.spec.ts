import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import {
  configureHttpProvider,
  connectLlm,
  daemonSettingsRequest,
  expect,
  expectNoExternalOrSecretLeaks,
  FAKE_PROVIDER_SECRET,
  grantLocalChat,
  openModels,
  test,
  type DaemonHandle,
  type FakeProviderServer,
} from './llm-fixtures';
import {
  chooseModel,
  chooseOption,
  newChatSession,
  openDestination,
  openSidebar,
  reconnectChat,
  sendMessage,
  sessionRow,
  transcriptMessage,
  waitForSessionRoute,
} from './llm-helpers';
import { observeNetwork } from './practice-fixtures';

const configId = 'http-main';
const modelId = `${configId}/alpha`;

async function configureChat(daemon: DaemonHandle, provider: FakeProviderServer) {
  provider.requiredAuthorization = `Bearer ${FAKE_PROVIDER_SECRET}`;
  await configureHttpProvider(daemon, {
    id: configId,
    label: 'Fake Main',
    baseUrl: provider.baseUrl,
    model: 'alpha',
    apiKey: FAKE_PROVIDER_SECRET,
    timeoutMs: 30_000,
  });
  await grantLocalChat(daemon);
}

async function openChat(page: Page, daemon: DaemonHandle) {
  await openModels(page);
  await connectLlm(page, daemon.endpoint, daemon.token);
  await openDestination(page, 'Session workspace');
  await expect(page.getByRole('button', { name: 'Model: Alpha Model', exact: true })).toBeVisible();
  await openSidebar(page);
}

async function deleteDialog(page: Page, id: string, title: string) {
  await sessionRow(page, id).hover();
  await page.getByRole('button', { name: `Delete ${title}`, exact: true }).click();
  return page.getByRole('dialog', { name: 'Delete session', exact: true });
}

test('restart restores selection, usage and history; a saved fork keeps only the chosen prefix', async ({
  page,
  daemon,
  provider,
}) => {
  const observation = observeNetwork(page);
  await configureChat(daemon, provider);
  const curated = await daemonSettingsRequest(daemon, 'setProviderModels', {
    configId,
    models: {
      manual: [
        { id: 'coach', label: 'Coach', contextWindow: 1200, thinkingOptions: ['low', 'high'] },
      ],
      hidden: [],
    },
  });
  expect(curated.error ?? null).toBeNull();
  await openChat(page, daemon);
  await chooseModel(page, 'Coach');
  await chooseOption(page, /^Reasoning: /, 'Reasoning level', 'High');
  const title = 'Explain symmetry';
  await sendMessage(page, title);
  const sourceId = await waitForSessionRoute(page);
  const sourceUrl = page.url();
  const answer = transcriptMessage(page, 'Assistant', `Reply to: ${title}`);
  await expect(answer).toBeVisible();
  await expect(sessionRow(page, sourceId)).toHaveText(title);

  // Neither the window nor the daemon can serve the next read from its in-memory state.
  await page.reload();
  await daemon.restart();
  await reconnectChat(page, daemon);
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await expect(answer).toHaveCount(1);
  // Restart leaves the catalog stale. Opening the picker refreshes it without reselecting a model.
  const model = page.getByRole('button', { name: /^Model: Coach(, unavailable)?$/ });
  await model.click();
  const picker = page.getByRole('listbox', { name: 'Model' });
  await expect(picker.getByRole('option', { name: /^Coach/ })).toBeEnabled();
  await expect(model).toHaveAccessibleName('Model: Coach');
  await model.click();
  await expect(picker).toBeHidden();
  await expect(page.getByRole('button', { name: 'Reasoning: High', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Context window 1% used' }).hover();
  await expect(page.getByRole('dialog', { name: 'Context window' })).toContainText(
    '12 / 1k tokens',
  );
  await page.keyboard.press('Escape');
  await sendMessage(page, 'Give an example');
  await expect(transcriptMessage(page, 'Assistant', 'Reply to: Give an example')).toBeVisible();
  expect(provider.chatRequests[1]).toMatchObject({
    model: 'coach',
    messages: [
      { role: 'user', content: title },
      { role: 'assistant', content: `Reply to: ${title}` },
      { role: 'user', content: 'Give an example' },
    ],
  });

  const draft = page.getByRole('textbox', { name: 'Message' });
  await draft.fill('Source only');
  await answer.getByRole('button', { name: 'Fork chat from here' }).click();
  const forkId = await waitForSessionRoute(page, sourceUrl);
  const forkUrl = page.url();
  const branchTitle = `Branch of ${title}`;
  await expect(page.getByRole('heading', { name: branchTitle, exact: true })).toBeVisible();
  await expect(draft).toHaveValue('');
  await sessionRow(page, sourceId).click();
  await expect(draft).toHaveValue('Source only');
  await expect(transcriptMessage(page, 'Assistant', 'Reply to: Give an example')).toBeVisible();
  await page.goto(forkUrl);
  await reconnectChat(page, daemon);
  await expect(answer).toBeVisible();
  await expect(page.getByRole('article')).toHaveCount(2);
  await expect(page.getByRole('button', { name: 'Reasoning: High', exact: true })).toBeVisible();
  await expect(sessionRow(page, forkId)).toHaveText(branchTitle);
  const dialog = await deleteDialog(page, forkId, branchTitle);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(forkUrl);
  await deleteDialog(page, forkId, branchTitle);
  await dialog.getByRole('button', { name: 'Delete session' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(sessionRow(page, forkId)).toHaveCount(0);
  await page.goto(forkUrl);
  await reconnectChat(page, daemon);
  await expect(page.getByRole('heading', { name: 'Session not found' })).toBeVisible();
  await expect(sessionRow(page, forkId)).toHaveCount(0);
  await sessionRow(page, sourceId).click();
  await expect(transcriptMessage(page, 'Assistant', 'Reply to: Give an example')).toBeVisible();
  await expectNoExternalOrSecretLeaks(page, observation, daemon);
});

test('another window observes busy, committed turns after disconnect, selection changes and deletion', async ({
  page,
  context,
  daemon,
  provider,
}) => {
  const observation = observeNetwork(page);
  await configureChat(daemon, provider);
  await openChat(page, daemon);
  const title = 'First conversation';
  await sendMessage(page, title);
  const id = await waitForSessionRoute(page);
  const row = sessionRow(page, id);
  await expect(row).toHaveText(title);
  const otherId = await newChatSession(page);
  await sendMessage(page, 'More recent');
  await expect(sessionRow(page, otherId)).toHaveText('More recent');
  const rows = page.locator('[data-testid^="session-row-"]');
  await expect(rows).toHaveText(['More recent', title]);
  await row.click();
  await expect(transcriptMessage(page, 'You', title)).toBeVisible();

  const sender = await context.newPage();
  const senderNetwork = observeNetwork(sender);
  const prompt = 'Hold: finish after disconnect';
  try {
    await openChat(sender, daemon);
    await sessionRow(sender, id).click();
    await expect(transcriptMessage(sender, 'You', title)).toBeVisible();
    await sendMessage(sender, prompt);
    await provider.waitForChatRequests(3);
    await expect(row).toContainText('Busy');
    await expectNoExternalOrSecretLeaks(sender, senderNetwork, daemon);
  } finally {
    await sender.close();
  }
  await expect(transcriptMessage(page, 'You', prompt)).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Message' }).fill('Do not overlap');
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
  const dialog = await deleteDialog(page, id, title);
  await expect(dialog.getByRole('alert')).toContainText('Wait for the current response');
  await expect(dialog.getByRole('button', { name: 'Delete session' })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  const rejected = await daemonSettingsRequest(daemon, 'submitTask', {
    purpose: 'chat',
    idempotencyKey: 'overlapping-turn',
    route: { configId, model: 'alpha' },
    messages: [{ role: 'user', content: 'Do not overlap' }],
    budget: { maxWallMs: 15_000 },
    deadlineAt: new Date(Date.now() + 15_000).toISOString(),
    chat: {
      sessionId: id,
      turnId: 'overlapping-turn',
      learnerMessageId: 'overlapping-learner',
      assistantMessageId: 'overlapping-assistant',
      modelId,
      create: false,
    },
  });
  expect(rejected.error).toMatchObject({ code: 'conflict' });
  const refused = await daemonSettingsRequest(daemon, 'deleteChatSession', { sessionId: id });
  expect(refused.error).toMatchObject({ code: 'conflict' });
  provider.releaseHeldChats();
  await expect(transcriptMessage(page, 'Assistant', `Reply to: ${prompt}`)).toHaveCount(1);
  await expect(transcriptMessage(page, 'You', prompt)).toHaveCount(1);
  await expect(rows).toHaveText([title, 'More recent']);
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  expect(provider.chatRequests).toHaveLength(3);
  expect(provider.abortedChatRequests).toHaveLength(0);

  const updated = await daemonSettingsRequest(daemon, 'updateChatSession', {
    sessionId: id,
    modelId: `${configId}/beta`,
  });
  expect(updated.error ?? null).toBeNull();
  await expect(page.getByRole('button', { name: 'Model: Beta Model', exact: true })).toBeVisible();
  const deleted = await daemonSettingsRequest(daemon, 'deleteChatSession', { sessionId: otherId });
  expect(deleted.error ?? null).toBeNull();
  await expect(rows).toHaveText([title]);
  await page.reload();
  await reconnectChat(page, daemon);
  await expect(page.getByRole('article')).toHaveCount(4);
  await expect(transcriptMessage(page, 'Assistant', `Reply to: ${prompt}`)).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Model: Beta Model', exact: true })).toBeVisible();
  await expectNoExternalOrSecretLeaks(page, observation, daemon);
});

test('older sessions and messages load in order without duplicates or losing the reading position', async ({
  page,
  daemon,
  provider,
}) => {
  const observation = observeNetwork(page);
  // Run the compiled ESM store outside Playwright's CommonJS loader while the daemon is stopped.
  await daemon.stop();
  execFileSync(process.execPath, [
    'browser-tests/llm-seed-history.mjs',
    join(daemon.dataDir, 'daemon.db'),
    modelId,
  ]);
  await daemon.restart();
  await configureChat(daemon, provider);
  await openChat(page, daemon);
  const rows = page.locator('[data-testid^="session-row-"]');
  const titles = Array.from({ length: 51 }, (_, index) => `Session ${51 - index} question 1`);
  await expect(rows).toHaveText(titles.slice(0, -1));
  const olderSessions = page.getByRole('button', { name: 'Load older sessions' });
  await olderSessions.click();
  await expect(rows).toHaveText(titles);
  await expect(olderSessions).toHaveCount(0);
  await sessionRow(page, 'history-1').click();
  expect(await waitForSessionRoute(page)).toBe('history-1');
  const articles = page.getByRole('article');
  await expect(articles).toHaveCount(100);
  await expect(articles.first()).toHaveAccessibleName('You: Session 1 question 2');
  await expect(articles.last()).toHaveAccessibleName('Assistant: Answer 51');

  // A fresh tail omits this old session. Its deep link still resolves through the transcript.
  await page.reload();
  await reconnectChat(page, daemon);
  await expect(articles.first()).toHaveAccessibleName('You: Session 1 question 2');
  await expect(articles).toHaveCount(100);

  // The daemon must include even the part of the transcript this window never fetched.
  await sendMessage(page, 'Use the full history');
  await expect(
    transcriptMessage(page, 'Assistant', 'Reply to: Use the full history'),
  ).toBeVisible();
  const prior = Array.from({ length: 51 }, (_, index) => [
    { role: 'user', content: `Session 1 question ${index + 1}` },
    { role: 'assistant', content: `Answer ${index + 1}` },
  ]).flat();
  expect(provider.chatRequests[0]?.messages).toEqual([
    ...prior,
    { role: 'user', content: 'Use the full history' },
  ]);
  await expect(rows.first()).toHaveText('Session 1 question 1');
  const olderMessages = page.getByRole('button', { name: 'Load older messages' });
  await olderMessages.scrollIntoViewIfNeeded();
  const anchor = page.getByRole('article', { name: 'You: Session 1 question 2', exact: true });
  await expect(anchor).toBeInViewport();
  const before = await anchor.evaluate((node) => node.getBoundingClientRect().top);
  await olderMessages.click();
  await expect(olderMessages).toHaveCount(0);
  await expect(articles).toHaveCount(104);
  await expect
    .poll(() =>
      anchor.evaluate((node, y) => Math.abs(node.getBoundingClientRect().top - y), before),
    )
    .toBeLessThan(3);
  const labels = await articles.evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute('aria-label')),
  );
  expect(labels).toEqual([
    ...prior.map(({ role, content }) => `${role === 'user' ? 'You' : 'Assistant'}: ${content}`),
    'You: Use the full history',
    'Assistant: Reply to: Use the full history',
  ]);
  await expectNoExternalOrSecretLeaks(page, observation, daemon);
});
