// Integrated chat streaming acceptance against an isolated local daemon and deterministic fake
// provider. No external model requests: the browser talks only to the exported app origin and the
// loopback daemon, while the daemon talks only to the loopback fake provider.

import type { Locator, Page } from '@playwright/test';

import {
  configureHttpProvider,
  connectLlm,
  expect,
  expectNoExternalOrSecretLeaks,
  FAKE_PROVIDER_SECRET,
  FakeProviderServer,
  grantLocalChat,
  lastUserMessage,
  openDaemonSettingsClient,
  test,
  type DaemonHandle,
} from './llm-fixtures';
import {
  openDestination,
  reconnectChat,
  sendMessage,
  sessionRow,
  transcriptMessage,
  waitForSessionRoute,
} from './llm-helpers';
import { RUNTIME_PROTOCOL_VERSION, observeNetwork, parseFrame } from './practice-fixtures';
const PROVIDER_REASON =
  'The provider could not complete the reply. Check it in Models and try again.';

function lastAnswer(page: Page): Locator {
  return page.locator('[data-testid^="message-answer-"]').last();
}

function reasoningBlocks(page: Page): Locator {
  return page.locator('[data-testid^="reasoning-"][data-testid$="-root"]');
}

async function setupChat(
  page: Page,
  daemon: DaemonHandle,
  provider: FakeProviderServer,
  options: { readonly reasoning?: boolean } = {},
): Promise<void> {
  provider.requiredAuthorization = `Bearer ${FAKE_PROVIDER_SECRET}`;
  await configureHttpProvider(daemon, {
    id: 'http-stream',
    label: 'Fake Stream',
    baseUrl: provider.baseUrl,
    model: 'alpha',
    apiKey: FAKE_PROVIDER_SECRET,
    timeoutMs: 15_000,
    ...(options.reasoning === true ? { settings: { supportsReasoningStream: true } } : {}),
  });
  await grantLocalChat(daemon);
  await page.goto('/settings/models');
  await expect(page.getByRole('heading', { name: 'Model configuration' })).toBeVisible();
  await connectLlm(page, daemon.endpoint, daemon.token);
  await openDestination(page, 'Session workspace');
  await expect(page.getByRole('button', { name: 'Model: Alpha Model', exact: true })).toBeVisible();
}

interface TaskContentWire {
  taskContentRequests: number;
  taskIds: string[];
  textUpdatesSeen: number;
  dropFirstTextUpdate: boolean;
  duplicateSecondTextUpdate: boolean;
}

/** Opens a separate daemon connection and reads the live snapshot, forcing one buffer flush. */
async function readTaskContentSnapshot(daemon: DaemonHandle, taskId: string): Promise<void> {
  const url = daemon.endpoint.endsWith('/') ? daemon.endpoint : `${daemon.endpoint}/`;
  const socket = new WebSocket(url);
  try {
    const opened = Promise.withResolvers<void>();
    socket.addEventListener('open', () => opened.resolve(), { once: true });
    socket.addEventListener(
      'error',
      () => opened.reject(new Error('daemon probe failed to open')),
      {
        once: true,
      },
    );
    await opened.promise;
    const welcome = Promise.withResolvers<void>();
    const response = Promise.withResolvers<void>();
    socket.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return;
      let frame: unknown;
      try {
        frame = JSON.parse(event.data);
      } catch {
        return;
      }
      if (typeof frame !== 'object' || frame === null || !('type' in frame)) return;
      if (frame.type === 'runtime.welcome') {
        welcome.resolve();
        return;
      }
      if (frame.type !== 'llm.taskContent.sync.response') return;
      const payload = 'payload' in frame ? frame.payload : null;
      if (
        typeof payload !== 'object' ||
        payload === null ||
        !('requestId' in payload) ||
        payload.requestId !== 'snapshot-read'
      ) {
        return;
      }
      if ('error' in payload && payload.error !== null && payload.error !== undefined) {
        response.reject(new Error('task content snapshot read was refused'));
        return;
      }
      response.resolve();
    });
    socket.send(
      JSON.stringify({
        type: 'runtime.hello',
        requestId: 'snapshot-hello',
        clientId: 'task-content-snapshot-reader',
        token: daemon.token,
        protocolVersion: RUNTIME_PROTOCOL_VERSION,
      }),
    );
    await welcome.promise;
    socket.send(
      JSON.stringify({
        type: 'llm.taskContent.sync.request',
        requestId: 'snapshot-read',
        args: { taskId },
      }),
    );
    await response.promise;
  } finally {
    socket.close();
  }
}

/** Routes the daemon WebSocket so tests can drop/duplicate live task-content frames or observe ids. */
async function installTaskContentWire(page: Page): Promise<TaskContentWire> {
  const state: TaskContentWire = {
    taskContentRequests: 0,
    taskIds: [],
    textUpdatesSeen: 0,
    dropFirstTextUpdate: false,
    duplicateSecondTextUpdate: false,
  };
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:\d+\/?$/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const frame = parseFrame(message.toString());
      if (frame?.type === 'llm.taskContent.sync.request') {
        state.taskContentRequests += 1;
        const args = frame.args ?? frame.payload?.args;
        if (typeof args === 'object' && args !== null && 'taskId' in args) {
          const taskId = args.taskId;
          if (typeof taskId === 'string' && !state.taskIds.includes(taskId)) {
            state.taskIds.push(taskId);
          }
        }
      }
      server.send(message);
    });
    server.onMessage((message) => {
      const text = message.toString();
      const frame = parseFrame(text);
      if (frame?.type === 'llm.taskContent.update') {
        const event = frame.payload?.event;
        const kind =
          typeof event === 'object' && event !== null && 'kind' in event ? event.kind : undefined;
        if (kind === 'text') {
          state.textUpdatesSeen += 1;
          const seen = state.textUpdatesSeen;
          if (state.dropFirstTextUpdate && seen === 1) return;
          ws.send(text);
          if (state.duplicateSecondTextUpdate && seen === 2) ws.send(text);
          return;
        }
      }
      ws.send(text);
    });
  });
  return state;
}

test('streams incremental text and collapsible reasoning excluded from copy and later history', async ({
  page,
  context,
  daemon,
  provider,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: 'light' });
  const observation = observeNetwork(page);

  const reasoningOne = 'Compare the question with the material first.';
  const reasoningTwo = ' State the key condition before answering.';
  const answerOne = 'The condition holds ';
  const answerTwo = 'for every case.';
  const finalAnswer = answerOne + answerTwo;
  const firstPrompt = 'Stream incremental reply';

  provider.streamPlan = (request) => {
    if (lastUserMessage(request.messages) !== firstPrompt) return null;
    return {
      hold: true,
      ending: 'done',
      chunks: [
        { reasoning_content: reasoningOne },
        { reasoning_content: reasoningTwo },
        { content: answerOne },
        { content: answerTwo },
      ],
    };
  };

  await setupChat(page, daemon, provider, { reasoning: true });
  await sendMessage(page, firstPrompt);
  const sessionId = await waitForSessionRoute(page);
  await provider.waitForChatRequests(1);
  const requestIndex = provider.chatRequests[0]?.index ?? 0;
  expect(requestIndex).toBe(1);
  expect(provider.chatRequests[0]?.stream).toBe(true);

  await expect(page.getByRole('status', { name: 'Assistant is replying' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
  await expect(lastAnswer(page)).toHaveCount(0);

  // Reasoning streams first and is labeled Thinking while active.
  provider.releaseStreamStep(requestIndex, 0);
  const thinking = page.getByRole('button', { name: 'Thinking', exact: true });
  await expect(thinking).toBeVisible();
  await expect(thinking).toHaveAttribute('aria-expanded', 'true');
  await expect(thinking).toHaveAttribute('aria-busy', 'true');
  await expect(page.getByRole('status', { name: 'Reasoning in progress' })).toBeAttached();
  await expect(reasoningBlocks(page)).toContainText(reasoningOne);
  await expect(lastAnswer(page)).toHaveCount(0);

  // Pointer collapse and keyboard expand.
  await thinking.click();
  await expect(thinking).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByText(reasoningOne, { exact: false })).toHaveCount(0);
  await thinking.focus();
  await page.keyboard.press('Space');
  await expect(thinking).toHaveAttribute('aria-expanded', 'true');
  await expect(reasoningBlocks(page)).toContainText(reasoningOne);

  provider.releaseStreamStep(requestIndex, 1);
  await expect(reasoningBlocks(page)).toContainText(reasoningTwo);
  await expect(thinking).toBeVisible();

  // First answer text arrives while the task is still running; reasoning relabels to Reasoning.
  provider.releaseStreamStep(requestIndex, 2);
  await expect(lastAnswer(page)).toHaveText(answerOne);
  const reasoning = page.getByRole('button', { name: 'Reasoning', exact: true });
  await expect(reasoning).toBeVisible();
  await expect(reasoning).not.toHaveAttribute('aria-busy', 'true');
  await expect(page.getByRole('status', { name: 'Reasoning complete' })).toBeAttached();
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();

  provider.releaseStreamStep(requestIndex, 3);
  await expect(lastAnswer(page)).toHaveText(finalAnswer);
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy turn', exact: true })).toHaveCount(0);

  // Terminal completion reconciles the turn to the authoritative reply exactly once.
  provider.releaseStreamStep(requestIndex, 4);
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible();
  await expect(transcriptMessage(page, 'Assistant', finalAnswer)).toHaveCount(1);
  await expect(lastAnswer(page)).toHaveText(finalAnswer);
  await expect(page.locator('[data-testid^="message-answer-"]')).toHaveCount(1);

  // Copy contains only the answer, never the reasoning text.
  await page.getByRole('button', { name: 'Copy turn', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toBe(finalAnswer);
  expect(copied).not.toContain(reasoningOne);
  expect(copied).not.toContain(reasoningTwo);

  // Collapse after completion, re-expand it, and confirm reasoning stays excluded from later history.
  await reasoning.click();
  await expect(reasoning).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByText(reasoningOne, { exact: false })).toHaveCount(0);
  await reasoning.click();
  await expect(reasoning).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByText(reasoningOne, { exact: false })).toBeVisible();
  await reasoning.click();
  await expect(reasoning).toHaveAttribute('aria-expanded', 'false');

  await page.reload();
  await reconnectChat(page, daemon);
  await expect(sessionRow(page, sessionId)).toContainText(firstPrompt);
  await expect(transcriptMessage(page, 'Assistant', finalAnswer)).toHaveCount(1);
  await expect(reasoningBlocks(page)).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText(reasoningOne);
  await expect(page.locator('body')).not.toContainText(reasoningTwo);
  await sendMessage(page, 'Follow-up after reasoning');
  await expect(
    transcriptMessage(page, 'Assistant', 'Reply to: Follow-up after reasoning'),
  ).toBeVisible();
  await provider.waitForChatRequests(2);
  const followUp = provider.chatRequests[1];
  expect(followUp?.messages).toEqual([
    { role: 'user', content: firstPrompt },
    { role: 'assistant', content: finalAnswer },
    { role: 'user', content: 'Follow-up after reasoning' },
  ]);
  const followUpText = JSON.stringify(followUp?.messages);
  expect(followUpText).not.toContain(reasoningOne);
  expect(followUpText).not.toContain(reasoningTwo);

  await expectNoExternalOrSecretLeaks(page, observation, daemon);
});

test('falls back to final-only replies and recovers dropped or duplicated live frames', async ({
  page,
  daemon,
  provider,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: 'light' });
  const observation = observeNetwork(page);
  const wire = await installTaskContentWire(page);

  const finalOnlyPrompt = 'Hold: final-only reply';
  const gapPrompt = 'Gap: reconcile dropped updates';
  const segments = ['STREAM-ALPHA ', 'STREAM-BETA ', 'STREAM-GAMMA'];
  provider.streamPlan = (request) => {
    if (lastUserMessage(request.messages) !== gapPrompt) return null;
    return {
      hold: true,
      ending: 'done',
      chunks: segments.map((content) => ({ content })),
    };
  };

  await setupChat(page, daemon, provider);

  // JSON/non-stream response: no assistant partial while running, complete reply at finish.
  await sendMessage(page, finalOnlyPrompt);
  await provider.waitForChatRequests(1);
  expect(provider.chatRequests[0]?.stream).toBe(true);
  await expect(page.getByRole('status', { name: 'Assistant is replying' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
  await expect(lastAnswer(page)).toHaveCount(0);
  await expect(transcriptMessage(page, 'Assistant', 'Reply to:')).toHaveCount(0);
  provider.releaseHeldChats();
  await expect(
    transcriptMessage(page, 'Assistant', 'Reply to: Hold: final-only reply'),
  ).toBeVisible();
  await expect(lastAnswer(page)).toHaveText('Reply to: Hold: final-only reply');
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Copy turn', exact: true })).toBeVisible();

  // Live frame drop plus a duplicated next frame converge through catch-up without gaps or repeats.
  wire.dropFirstTextUpdate = true;
  wire.duplicateSecondTextUpdate = true;
  await sendMessage(page, gapPrompt);
  await provider.waitForChatRequests(2);
  const requestIndex = provider.chatRequests[1]?.index ?? 0;
  expect(requestIndex).toBe(2);

  provider.releaseStreamStep(requestIndex, 0);
  await expect.poll(() => wire.textUpdatesSeen).toBe(1);
  provider.releaseStreamStep(requestIndex, 1);
  await expect.poll(() => wire.textUpdatesSeen).toBe(2);
  await expect.poll(() => wire.taskContentRequests).toBeGreaterThanOrEqual(2);
  await expect(lastAnswer(page)).toHaveText(segments[0] + segments[1]);

  provider.releaseStreamStep(requestIndex, 2);
  await expect(lastAnswer(page)).toHaveText(segments.join(''));
  provider.releaseStreamStep(requestIndex, 3);
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
  await expect(lastAnswer(page)).toHaveText('STREAM-ALPHA STREAM-BETA STREAM-GAMMA');
  const bodyText = await page.locator('body').innerText();
  for (const segment of segments) {
    expect(bodyText.split(segment).length - 1).toBe(1);
  }
  await expect(page.locator('[data-testid^="message-answer-"]')).toHaveCount(2);

  await expectNoExternalOrSecretLeaks(page, observation, daemon);
});

test('keeps stopped partials out of later history and clears unconfirmed partials on failure', async ({
  page,
  daemon,
  provider,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: 'light' });
  const observation = observeNetwork(page);

  const stopPrompt = 'Stop: partial answer';
  const failurePrompt = 'Fail: partial failure';
  provider.streamPlan = (request) => {
    const prompt = lastUserMessage(request.messages);
    if (prompt === stopPrompt) {
      return {
        hold: true,
        ending: 'hold',
        chunks: [{ content: 'Stopped partial ' }, { content: 'unused tail' }],
      };
    }
    if (prompt === failurePrompt) {
      return {
        hold: true,
        ending: 'fail',
        chunks: [{ content: 'Failure partial ' }, { content: 'never confirmed' }],
      };
    }
    return null;
  };

  await setupChat(page, daemon, provider);

  await sendMessage(page, stopPrompt);
  await provider.waitForChatRequests(1);
  const stopRequestIndex = provider.chatRequests[0]?.index ?? 0;
  provider.releaseStreamStep(stopRequestIndex, 0);
  await expect(lastAnswer(page)).toHaveText('Stopped partial ');
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible();
  await expect(page.getByText('Stopped', { exact: true })).toBeVisible();
  await expect(lastAnswer(page)).toHaveText('Stopped partial ');
  await expect(page.locator('body')).not.toContainText('unused tail');
  await expect(transcriptMessage(page, 'You', stopPrompt)).toHaveCount(1);
  await provider.waitForAbortedChat(1);

  await page.reload();
  await reconnectChat(page, daemon);
  await expect(transcriptMessage(page, 'You', stopPrompt)).toHaveCount(1);
  await expect(
    transcriptMessage(page, 'Assistant', 'Stopped partial').getByText('Stopped', { exact: true }),
  ).toBeVisible();
  await expect(lastAnswer(page)).toHaveText('Stopped partial ');

  // Next turn keeps the learner message once and excludes the stopped assistant partial.
  await sendMessage(page, 'After stop');
  await expect(transcriptMessage(page, 'Assistant', 'Reply to: After stop')).toBeVisible();
  await provider.waitForChatRequests(2);
  expect(provider.chatRequests[1]?.messages).toEqual([
    { role: 'user', content: stopPrompt },
    { role: 'user', content: 'After stop' },
  ]);

  // Streamed partial followed by a provider failure is removed, the draft is restored.
  const answersBeforeFailure = await page.locator('[data-testid^="message-answer-"]').count();
  await sendMessage(page, failurePrompt);
  await provider.waitForChatRequests(3);
  const failureRequestIndex = provider.chatRequests[2]?.index ?? 0;
  provider.releaseStreamStep(failureRequestIndex, 0);
  await expect(lastAnswer(page)).toHaveText('Failure partial ');
  provider.releaseStreamStep(failureRequestIndex, 1);
  await expect(lastAnswer(page)).toHaveText('Failure partial never confirmed');
  provider.releaseStreamStep(failureRequestIndex, 2);

  const failureAlert = page.getByRole('alert').filter({ hasText: 'Message not sent' });
  await expect(failureAlert).toContainText(PROVIDER_REASON);
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue(failurePrompt);
  await expect(page.locator('body')).not.toContainText('Failure partial');
  await expect(page.locator('body')).not.toContainText('never confirmed');
  await expect(transcriptMessage(page, 'You', failurePrompt)).toHaveCount(0);
  await expect(page.locator('[data-testid^="message-answer-"]')).toHaveCount(answersBeforeFailure);
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send edited draft', exact: true })).toBeVisible();

  await page.reload();
  await reconnectChat(page, daemon);
  await expect(transcriptMessage(page, 'Assistant', 'Reply to: After stop')).toBeVisible();
  await expect(page.getByRole('article')).toHaveCount(4);
  await expect(transcriptMessage(page, 'You', failurePrompt)).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('Failure partial');
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue('');
  await expectNoExternalOrSecretLeaks(page, observation, daemon);
});

test('redacts a configured secret split across live chunks everywhere', async ({
  page,
  context,
  daemon,
  provider,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: 'light' });
  const observation = observeNetwork(page);
  const wire = await installTaskContentWire(page);

  const prompt = 'Secret: streamed token';
  const splitAt = Math.floor(FAKE_PROVIDER_SECRET.length / 2);
  const firstHalf = FAKE_PROVIDER_SECRET.slice(0, splitAt);
  const secondHalf = FAKE_PROVIDER_SECRET.slice(splitAt);
  const redactedReply = 'Token: [redacted] end';
  provider.streamPlan = (request) => {
    if (lastUserMessage(request.messages) !== prompt) return null;
    return {
      hold: true,
      ending: 'done',
      chunks: [
        { content: 'Token: ' },
        { content: firstHalf },
        { content: secondHalf },
        { content: ' end' },
      ],
    };
  };

  await setupChat(page, daemon, provider);
  await sendMessage(page, prompt);
  await provider.waitForChatRequests(1);
  const requestIndex = provider.chatRequests[0]?.index ?? 0;

  provider.releaseStreamStep(requestIndex, 0);
  await expect(lastAnswer(page)).toHaveText('Token: ');
  await expect.poll(() => wire.taskIds.length).toBeGreaterThanOrEqual(1);
  const taskId = wire.taskIds[0];
  if (taskId === undefined) throw new Error('task content task id was not observed');
  provider.releaseStreamStep(requestIndex, 1);
  await readTaskContentSnapshot(daemon, taskId);
  await expect(lastAnswer(page)).toHaveText('Token: ');
  await expect(page.locator('body')).not.toContainText(FAKE_PROVIDER_SECRET);
  await expect(page.locator('body')).not.toContainText(firstHalf);

  provider.releaseStreamStep(requestIndex, 2);
  await expect(lastAnswer(page)).toHaveText('Token: [redacted]');
  provider.releaseStreamStep(requestIndex, 3);
  await expect(lastAnswer(page)).toHaveText(redactedReply);
  provider.releaseStreamStep(requestIndex, 4);

  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
  await expect(lastAnswer(page)).toHaveText(redactedReply);

  await page.getByRole('button', { name: 'Copy turn', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toBe(redactedReply);
  expect(copied).not.toContain(FAKE_PROVIDER_SECRET);
  expect(copied).not.toContain(firstHalf);
  expect(copied).not.toContain(secondHalf);

  const daemonClient = await openDaemonSettingsClient(daemon);
  try {
    const queried = await daemonClient.request('getTask', { taskId });
    expect(queried.result).toMatchObject({
      task: { status: 'succeeded', result: { text: redactedReply } },
    });
  } finally {
    daemonClient.close();
  }

  await sendMessage(page, 'History after secret');
  await expect(
    transcriptMessage(page, 'Assistant', 'Reply to: History after secret'),
  ).toBeVisible();
  await provider.waitForChatRequests(2);
  const followUp = provider.chatRequests[1];
  expect(followUp?.messages).toEqual([
    { role: 'user', content: prompt },
    { role: 'assistant', content: redactedReply },
    { role: 'user', content: 'History after secret' },
  ]);
  const historyText = JSON.stringify(followUp?.messages);
  expect(historyText).not.toContain(FAKE_PROVIDER_SECRET);
  expect(historyText).not.toContain(firstHalf);
  expect(historyText).not.toContain(secondHalf);

  await expect(page.locator('body')).not.toContainText(FAKE_PROVIDER_SECRET);
  await expectNoExternalOrSecretLeaks(page, observation, daemon, [
    FAKE_PROVIDER_SECRET,
    firstHalf,
    secondHalf,
  ]);
});

test('streams stable Markdown formatting with source copy and history parity', async ({
  page,
  context,
  daemon,
  provider,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: 'light' });
  const observation = observeNetwork(page);

  const prompt = 'Markdown: stream formatted reply';
  const chunks = [
    '# Quadratic forms\n\n',
    'Use **completing the square** and `vertex`:\n\n',
    '1. Rewrite\n   - Group terms\n\n',
    '```ts\nconst vertex = -b / (2 * a);\n',
    '```\n\n',
    'See [docs](https://exa',
    'mple.com/vertex).',
  ];
  const markdown = chunks.join('');
  const code = 'const vertex = -b / (2 * a);';
  provider.streamPlan = (request) => {
    if (lastUserMessage(request.messages) !== prompt) return null;
    return { hold: true, ending: 'done', chunks: chunks.map((content) => ({ content })) };
  };

  await setupChat(page, daemon, provider);
  await sendMessage(page, prompt);
  const sessionId = await waitForSessionRoute(page);
  await provider.waitForChatRequests(1);
  const requestIndex = provider.chatRequests[0]?.index ?? 0;
  expect(requestIndex).toBe(1);

  provider.releaseStreamStep(requestIndex, 0);
  await expect(
    lastAnswer(page).getByRole('heading', { level: 1, name: 'Quadratic forms' }),
  ).toBeVisible();

  provider.releaseStreamStep(requestIndex, 1);
  await expect(lastAnswer(page).locator('strong')).toHaveText('completing the square');
  await expect(
    lastAnswer(page).locator('code').filter({ hasText: 'vertex' }).first(),
  ).toBeVisible();
  expect(await lastAnswer(page).innerText()).not.toContain('**');

  provider.releaseStreamStep(requestIndex, 2);
  await expect(lastAnswer(page).locator('ol > li').first()).toContainText('Rewrite');
  await expect(lastAnswer(page).locator('ol li ul li').first()).toContainText('Group terms');

  provider.releaseStreamStep(requestIndex, 3);
  await expect(lastAnswer(page).getByRole('button', { name: 'Copy code' })).toBeVisible();
  await expect(lastAnswer(page)).toContainText(code);
  expect(await lastAnswer(page).innerText()).not.toContain('```');

  provider.releaseStreamStep(requestIndex, 4);
  await lastAnswer(page).getByRole('button', { name: 'Copy code' }).click();
  await expect(page.getByRole('button', { name: 'Copied' }).first()).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(code);

  provider.releaseStreamStep(requestIndex, 5);
  await expect(lastAnswer(page).locator('a[href^="https://example.com"]')).toHaveCount(0);
  await expect(lastAnswer(page)).toContainText('docs');

  provider.releaseStreamStep(requestIndex, 6);
  const link = lastAnswer(page).getByRole('link', { name: 'docs', exact: true });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute('href', 'https://example.com/vertex');

  provider.releaseStreamStep(requestIndex, 7);
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
  await expect(
    lastAnswer(page).getByRole('heading', { level: 1, name: 'Quadratic forms' }),
  ).toBeVisible();
  await expect(lastAnswer(page).locator('strong')).toHaveText('completing the square');
  await expect(lastAnswer(page).locator('ol > li').first()).toContainText('Rewrite');
  await expect(lastAnswer(page).locator('a[href="https://example.com/vertex"]')).toBeVisible();

  await page.getByRole('button', { name: 'Copy turn', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(markdown);

  await sendMessage(page, 'Follow-up after Markdown');
  await expect(
    transcriptMessage(page, 'Assistant', 'Reply to: Follow-up after Markdown'),
  ).toBeVisible();
  await provider.waitForChatRequests(2);
  expect(provider.chatRequests[1]?.messages).toEqual([
    { role: 'user', content: prompt },
    { role: 'assistant', content: markdown },
    { role: 'user', content: 'Follow-up after Markdown' },
  ]);

  await page.reload();
  await reconnectChat(page, daemon);
  await expect(sessionRow(page, sessionId)).toContainText(prompt);
  const historyAnswer = page
    .locator('[data-testid^="message-answer-"]')
    .filter({ has: page.getByRole('heading', { level: 1, name: 'Quadratic forms' }) });
  await expect(
    historyAnswer.getByRole('heading', { level: 1, name: 'Quadratic forms' }),
  ).toBeVisible();
  await expect(historyAnswer.locator('strong')).toHaveText('completing the square');
  await expect(historyAnswer.locator('ol li ul li').first()).toContainText('Group terms');
  await expect(historyAnswer.locator('a[href="https://example.com/vertex"]')).toBeVisible();
  await expect(historyAnswer.getByRole('button', { name: 'Copy code' })).toBeVisible();

  await expectNoExternalOrSecretLeaks(page, observation, daemon);
});

test('keeps a stopped Markdown partial formatted and copyable as source', async ({
  page,
  context,
  daemon,
  provider,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: 'light' });
  const observation = observeNetwork(page);

  const prompt = 'Markdown: stop partial';
  const chunks = ['# Partial heading\n\n', 'Keep **formatted** ', 'tail'];
  provider.streamPlan = (request) => {
    if (lastUserMessage(request.messages) !== prompt) return null;
    return { hold: true, ending: 'hold', chunks: chunks.map((content) => ({ content })) };
  };

  await setupChat(page, daemon, provider);
  await sendMessage(page, prompt);
  await provider.waitForChatRequests(1);
  const requestIndex = provider.chatRequests[0]?.index ?? 0;

  provider.releaseStreamStep(requestIndex, 0);
  await expect(
    lastAnswer(page).getByRole('heading', { level: 1, name: 'Partial heading' }),
  ).toBeVisible();
  provider.releaseStreamStep(requestIndex, 1);
  await expect(lastAnswer(page).locator('strong')).toHaveText('formatted');

  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
  await expect(page.getByText('Stopped', { exact: true })).toBeVisible();
  await expect(
    lastAnswer(page).getByRole('heading', { level: 1, name: 'Partial heading' }),
  ).toBeVisible();
  await expect(lastAnswer(page).locator('strong')).toHaveText('formatted');
  await expect(page.locator('body')).not.toContainText('tail');
  await provider.waitForAbortedChat(1);

  await page.getByRole('button', { name: 'Copy turn', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toContain('# Partial heading');
  expect(copied).toContain('**formatted**');
  expect(copied).not.toContain('tail');

  await page.reload();
  await reconnectChat(page, daemon);
  await expect(
    lastAnswer(page).getByRole('heading', { level: 1, name: 'Partial heading' }),
  ).toBeVisible();
  await expect(lastAnswer(page).locator('strong')).toHaveText('formatted');
  await expect(page.getByText('Stopped', { exact: true })).toBeVisible();

  await expectNoExternalOrSecretLeaks(page, observation, daemon);
});
