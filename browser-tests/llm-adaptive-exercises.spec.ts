// Adaptive exercise delivery acceptance against a real loopback daemon and a deterministic fake
// provider. Covers composer delivery, inert code prediction, structured selection, guided fading,
// fixed-answer feedback, deferred mixed tests, reconnect/two-window continuity, test review and the
// Math Academy callback-order journey. No live inference and no code execution.
//
// Drafts and sessions are seeded through the real `exerciseAction` settings RPC; only delivery,
// answer submission and review interactions are driven through the browser.

import { setTimeout as delay } from 'node:timers/promises';
import type { Locator, Page } from '@playwright/test';
import {
  configureHttpProvider,
  connectLlm,
  createDaemonClock,
  daemonSettingsRequest,
  expect,
  expectNoExternalOrSecretLeaks,
  FAKE_PROVIDER_SECRET,
  grantLocalChat,
  openModels,
  setTutorConsent,
  startIsolatedDaemon,
  test as baseTest,
  type DaemonClock,
  type DaemonHandle,
  type FakeProviderServer,
} from './llm-fixtures';
import { openDestination, openSidebar, reconnectChat, sessionRow } from './llm-helpers';
import {
  answerField,
  controlHeight,
  expectNoHorizontalScroll,
  sendAnswerButton,
  tabTo,
} from './practice-helpers';
import {
  observeNetwork,
  readAttempts,
  RUNTIME_PROTOCOL_VERSION,
  type JournalAttempt,
} from './practice-fixtures';
import type {
  ExerciseAction,
  ExerciseDraft,
  ExerciseItem,
  ExercisePin,
  ExerciseResult,
  ExerciseSummary,
} from '../packages/protocol/src/llm/exercise';
import type { StudyStep } from '../packages/protocol/src/llm/descriptor';
import type { LearningBlock } from '../packages/protocol/src/llm/learning-document';

const test = baseTest.extend<{ clock: DaemonClock; daemon: DaemonHandle }>({
  // eslint-disable-next-line no-empty-pattern
  clock: async ({}, use) => {
    const clock = await createDaemonClock();
    try {
      await use(clock);
    } finally {
      await clock.dispose();
    }
  },
  daemon: async ({ clock }, use) => {
    const daemon = await startIsolatedDaemon({ env: clock.env });
    try {
      await use(daemon);
    } finally {
      await daemon.dispose();
    }
  },
});

const BANK_SESSION_ID = 'adaptive-bank-seed';
const MODEL_ROUTE = 'adaptive/alpha';
const PROVIDER_CONFIG_ID = 'adaptive';

const CONCEPT_ID = 'promise-callback-order';
const CONCEPT_TITLE = 'Promise callback order';
const CONCEPT_DESCRIPTION =
  'Synchronous statements finish on the call stack before promise microtasks and timer macrotasks.';
const CONCEPT_TOPIC = 'javascript';

const CLARIFICATION_TEST_CHOICE =
  'Single choice: select one option, then submit. Answers, hints and verdicts stay hidden until you submit the test.';
const CLARIFICATION_TEST_ANSWER =
  'Write your answer, then submit. Answers, hints and verdicts stay hidden until you submit the test.';
const CLARIFICATION_PRACTICE_CHOICE =
  'Single choice: select one option, then submit. Use the card actions for a hint or reveal.';
const NO_TRANSFER_NOTICE =
  'No distinct transfer question is available. Finish this exercise to use manual recall or request a new variant.';
const SCAFFOLD_SAVED_NOTICE =
  'Scaffold response saved. Revise it if needed, or continue independently.';

type ResponseBlock = Extract<LearningBlock, { kind: 'choice' | 'multiChoice' | 'ordering' }>;

interface ExerciseAttemptPayload extends JournalAttempt {
  readonly exercise?: {
    readonly questionId: string;
    readonly questionRevision: number;
    readonly format: string;
    readonly assistance: string;
  };
}

interface ConceptInput {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly topic?: string;
}

interface WireFrameLike {
  readonly type?: string;
  readonly payload?: Record<string, unknown>;
}

let operationCounter = 0;
let helperClientCounter = 0;

function nextOperationId(): string {
  operationCounter += 1;
  return `adaptive-op-${operationCounter}`;
}

function parseWireFrame(data: unknown): WireFrameLike | null {
  if (typeof data !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(data);
    if (typeof parsed === 'object' && parsed !== null) return parsed as WireFrameLike;
  } catch {
    // Malformed frames are ignored; the helper timeout reports failure.
  }
  return null;
}

async function seedConcept(daemon: DaemonHandle, concept: ConceptInput): Promise<void> {
  const url = daemon.endpoint.endsWith('/') ? daemon.endpoint : `${daemon.endpoint}/`;
  const socket = new globalThis.WebSocket(url);
  helperClientCounter += 1;
  const clientId = `adaptive-helper-${helperClientCounter}`;
  const requestId = `seed-concept-${helperClientCounter}`;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const finish = (error?: Error): void => {
    if (settled) return;
    settled = true;
    if (timer !== null) clearTimeout(timer);
    try {
      socket.close();
    } catch {
      // Socket already closing.
    }
    if (error) reject(error);
    else resolve();
  };
  timer = setTimeout(() => finish(new Error('concept seed timed out')), 10_000);
  socket.addEventListener('error', () => finish(new Error('concept seed websocket error')));
  socket.addEventListener('open', () => {
    socket.send(
      JSON.stringify({
        type: 'runtime.hello',
        requestId: `${requestId}-hello`,
        clientId,
        token: daemon.token,
        protocolVersion: RUNTIME_PROTOCOL_VERSION,
      }),
    );
  });
  socket.addEventListener('message', (event) => {
    const frame = parseWireFrame(event.data);
    if (frame === null) return;
    if (frame.type === 'runtime.error') {
      finish(new Error(`concept seed handshake refused: ${JSON.stringify(frame.payload)}`));
      return;
    }
    if (frame.type === 'runtime.welcome') {
      socket.send(
        JSON.stringify({
          type: 'learning.graph.transaction.request',
          requestId,
          clientId,
          transactionId: 1,
          args: {},
          intent: { kind: 'upsertConcept', concept },
        }),
      );
      return;
    }
    if (
      frame.type === 'learning.graph.transaction.response' &&
      frame.payload?.requestId === requestId
    ) {
      if (frame.payload.status === 'accepted') finish();
      else finish(new Error(`concept seed rejected: ${JSON.stringify(frame.payload)}`));
    }
  });
  await promise;
}

async function readGraphConcept(
  daemon: DaemonHandle,
  conceptId: string,
): Promise<Record<string, unknown>> {
  const url = daemon.endpoint.endsWith('/') ? daemon.endpoint : `${daemon.endpoint}/`;
  const socket = new globalThis.WebSocket(url);
  helperClientCounter += 1;
  const clientId = `adaptive-helper-${helperClientCounter}`;
  const requestId = `graph-read-${helperClientCounter}`;
  const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const finish = (error?: Error, value?: Record<string, unknown>): void => {
    if (settled) return;
    settled = true;
    if (timer !== null) clearTimeout(timer);
    try {
      socket.close();
    } catch {
      // Socket already closing.
    }
    if (error) reject(error);
    else if (value === undefined) reject(new Error('graph snapshot missing concept'));
    else resolve(value);
  };
  timer = setTimeout(() => finish(new Error('graph read timed out')), 10_000);
  socket.addEventListener('error', () => finish(new Error('graph read websocket error')));
  socket.addEventListener('open', () => {
    socket.send(
      JSON.stringify({
        type: 'runtime.hello',
        requestId: `${requestId}-hello`,
        clientId,
        token: daemon.token,
        protocolVersion: RUNTIME_PROTOCOL_VERSION,
      }),
    );
  });
  socket.addEventListener('message', (event) => {
    const frame = parseWireFrame(event.data);
    if (frame === null) return;
    if (frame.type === 'runtime.error') {
      finish(new Error(`graph read handshake refused: ${JSON.stringify(frame.payload)}`));
      return;
    }
    if (frame.type === 'runtime.welcome') {
      socket.send(
        JSON.stringify({
          type: 'learning.graph.sync.request',
          requestId,
          clientId,
          args: {},
        }),
      );
      return;
    }
    if (frame.type === 'learning.graph.sync.response' && frame.payload?.requestId === requestId) {
      const snapshot = frame.payload.snapshot as
        { readonly items?: readonly { readonly value?: Record<string, unknown> }[] } | undefined;
      const match = snapshot?.items?.find((item) => item.value?.id === conceptId)?.value;
      if (match === undefined) finish(new Error('graph snapshot missing concept'));
      else finish(undefined, match);
    }
  });
  return promise;
}

async function runExercise(daemon: DaemonHandle, action: ExerciseAction): Promise<ExerciseResult> {
  const response = await daemonSettingsRequest(daemon, 'exerciseAction', action);
  if (response.error !== undefined && response.error !== null) {
    throw new Error(`exerciseAction ${action.kind} failed: ${JSON.stringify(response.error)}`);
  }
  if (typeof response.result !== 'object' || response.result === null) {
    throw new Error(`exerciseAction ${action.kind} returned no result`);
  }
  return response.result as ExerciseResult;
}

async function expectExerciseError(
  daemon: DaemonHandle,
  action: ExerciseAction,
): Promise<Record<string, unknown>> {
  const response = await daemonSettingsRequest(daemon, 'exerciseAction', action);
  if (response.error === undefined || response.error === null) {
    throw new Error(`Expected exerciseAction ${action.kind} to fail`);
  }
  expect(response.result).toBeNull();
  return response.error as Record<string, unknown>;
}

async function maybeActiveStep(
  daemon: DaemonHandle,
  sessionId: string,
): Promise<StudyStep | undefined> {
  const response = await daemonSettingsRequest(daemon, 'getActiveStudyStep', { sessionId });
  if (response.error !== undefined && response.error !== null) {
    throw new Error(`getActiveStudyStep failed: ${JSON.stringify(response.error)}`);
  }
  if (typeof response.result !== 'object' || response.result === null) return undefined;
  const step = (response.result as { readonly step?: unknown }).step;
  return typeof step === 'object' && step !== null ? (step as StudyStep) : undefined;
}

async function activeStep(daemon: DaemonHandle, sessionId: string): Promise<StudyStep> {
  const step = await maybeActiveStep(daemon, sessionId);
  if (step === undefined) throw new Error(`No active step for session ${sessionId}`);
  return step;
}

async function exerciseAttempts(daemon: DaemonHandle): Promise<ExerciseAttemptPayload[]> {
  return (await readAttempts(daemon.dataDir)) as ExerciseAttemptPayload[];
}

async function pollAttemptCount(daemon: DaemonHandle, count: number): Promise<void> {
  await expect.poll(async () => (await exerciseAttempts(daemon)).length).toBe(count);
}

async function saveDraft(daemon: DaemonHandle, draft: ExerciseDraft): Promise<ExerciseSummary> {
  const saved = await runExercise(daemon, {
    sessionId: BANK_SESSION_ID,
    operationId: nextOperationId(),
    kind: 'save',
    draft,
  });
  let summary = saved.questions?.[0];
  if (summary === undefined) {
    const listed = await runExercise(daemon, {
      sessionId: BANK_SESSION_ID,
      operationId: nextOperationId(),
      kind: 'list',
      conceptId: draft.conceptId,
    });
    summary = (listed.questions ?? []).find((question) => question.prompt === draft.prompt);
  }
  if (summary === undefined) throw new Error(`Saved draft was not listed: ${draft.prompt}`);
  // Distinguish created_at ordering for deterministic bank selection across formats.
  await delay(5);
  return summary;
}

function pinOf(summary: ExerciseSummary): ExercisePin {
  return { questionId: summary.questionId, questionRevision: summary.questionRevision };
}

async function startPractice(
  daemon: DaemonHandle,
  sessionId: string,
  pin: ExercisePin,
  options: { readonly guided: boolean; readonly repeat?: boolean },
): Promise<ExerciseResult> {
  const result = await runExercise(daemon, {
    sessionId,
    operationId: nextOperationId(),
    kind: 'start',
    pin,
    guided: options.guided,
    ...(options.repeat === true ? { repeat: true } : {}),
  });
  if (result.step === undefined || result.session === undefined) {
    throw new Error(`Practice start returned no step: ${JSON.stringify(result)}`);
  }
  return result;
}

async function startTest(
  daemon: DaemonHandle,
  sessionId: string,
  count: number,
  conceptId?: string,
): Promise<ExerciseResult> {
  const result = await runExercise(daemon, {
    sessionId,
    operationId: nextOperationId(),
    kind: 'test',
    count,
    ...(conceptId === undefined ? {} : { conceptId }),
  });
  if (result.step === undefined || result.session === undefined) {
    throw new Error(`Test start returned no step: ${JSON.stringify(result)}`);
  }
  return result;
}

function requireExercise(step: StudyStep): NonNullable<StudyStep['exercise']> {
  if (step.exercise === undefined) throw new Error('Expected an exercise step');
  return step.exercise;
}

function requireItem(step: StudyStep): ExerciseItem {
  const activity = requireExercise(step);
  const item = activity.items[activity.index];
  if (item === undefined) throw new Error('Expected a current exercise item');
  return item;
}

function responseBlockOf(item: ExerciseItem): ResponseBlock {
  for (const block of item.document.blocks) {
    if (block.kind === 'choice' || block.kind === 'multiChoice' || block.kind === 'ordering') {
      return block;
    }
  }
  throw new Error(`Exercise item ${item.questionId} has no structured response block`);
}

function itemPrompt(item: ExerciseItem): string {
  for (const block of item.document.blocks) {
    if (block.kind === 'markdown' && block.text.trim().length > 0) return block.text;
  }
  throw new Error(`Exercise item ${item.questionId} has no prompt block`);
}

function optionOf(item: ExerciseItem, oneBased: number) {
  const block = responseBlockOf(item);
  const option = block.options[oneBased - 1];
  if (option === undefined) throw new Error(`Option ${oneBased} is missing`);
  return option;
}

function structuredOptionTestId(item: ExerciseItem, oneBased: number): string {
  const block = responseBlockOf(item);
  const option = optionOf(item, oneBased);
  if (item.format === 'choice') {
    return `learning-choice-${block.id}-option-${option.id}`;
  }
  if (item.format === 'multiChoice') {
    return `learning-multi-choice-${block.id}-option-${option.id}`;
  }
  throw new Error(`Item ${item.questionId} is not choice or multiChoice`);
}

function studyCard(page: Page): Locator {
  return page
    .getByRole('article')
    .filter({ has: page.getByTestId('exercise-activity') })
    .last();
}

async function waitForStage(card: Locator, stage: string): Promise<void> {
  await expect(card.getByTestId('exercise-stage')).toHaveText(stage, { timeout: 15_000 });
}

async function connectBrowser(page: Page, daemon: DaemonHandle): Promise<void> {
  await openModels(page);
  await connectLlm(page, daemon.endpoint, daemon.token);
  await openDestination(page, 'Session workspace');
  await expect(page.getByRole('heading', { name: 'Session workspace', exact: true })).toBeVisible();
}

async function selectSeededSession(
  page: Page,
  daemon: DaemonHandle,
  sessionId: string,
): Promise<Locator> {
  await openSidebar(page);
  const row = sessionRow(page, sessionId);
  await expect(row).toBeVisible();
  await row.click();
  await expect(page).toHaveURL(new RegExp(`/sessions/${sessionId}$`));
  const card = studyCard(page);
  await expect(card).toBeVisible();
  return card;
}

async function openSeededSession(
  page: Page,
  daemon: DaemonHandle,
  sessionId: string,
): Promise<Locator> {
  await connectBrowser(page, daemon);
  return selectSeededSession(page, daemon, sessionId);
}

async function reloadAndReconnect(
  page: Page,
  daemon: DaemonHandle,
  sessionId: string,
): Promise<Locator> {
  await page.reload();
  await reconnectChat(page, daemon);
  await expect(page).toHaveURL(new RegExp(`/sessions/${sessionId}$`));
  const card = studyCard(page);
  await expect(card).toBeVisible();
  return card;
}

async function prepareProvider(
  page: Page,
  daemon: DaemonHandle,
  provider: FakeProviderServer,
): Promise<void> {
  provider.requiredAuthorization = `Bearer ${FAKE_PROVIDER_SECRET}`;
  await configureHttpProvider(daemon, {
    id: PROVIDER_CONFIG_ID,
    label: 'Fake Adaptive',
    baseUrl: provider.baseUrl,
    model: 'alpha',
    apiKey: FAKE_PROVIDER_SECRET,
    timeoutMs: 10_000,
    toolsEnabled: true,
  });
  await grantLocalChat(daemon);
  await setTutorConsent(daemon, MODEL_ROUTE, true);
}

async function seedBaseConcept(daemon: DaemonHandle): Promise<void> {
  await seedConcept(daemon, {
    id: CONCEPT_ID,
    title: CONCEPT_TITLE,
    description: CONCEPT_DESCRIPTION,
    topic: CONCEPT_TOPIC,
  });
}

async function askForClarification(page: Page, question: string): Promise<Locator> {
  const toggle = page.getByTestId('study-question-toggle');
  await expect(toggle).toHaveText('Ask a question');
  await toggle.click();
  const message = page.getByRole('textbox', { name: 'Message', exact: true });
  await expect(message).toBeVisible();
  await message.fill(question);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const alert = studyCard(page).getByRole('alert').filter({ hasText: 'Clarification' });
  await expect(alert).toBeVisible();
  return alert;
}

async function returnToAnswer(page: Page): Promise<void> {
  const back = page.getByRole('button', { name: 'Back to answer', exact: true });
  if (await back.isVisible()) await back.click();
  await expect(page.getByTestId('study-question-toggle')).toHaveText('Ask a question');
}

async function submitText(page: Page, text: string): Promise<void> {
  await returnToAnswer(page);
  const field = answerField(page);
  await expect(field).toBeVisible();
  await field.fill(text);
  const submit = sendAnswerButton(page);
  await expect(submit).toBeEnabled();
  await submit.click();
}

async function submitStructured(page: Page): Promise<void> {
  await returnToAnswer(page);
  const submit = sendAnswerButton(page);
  await expect(submit).toBeVisible();
  await expect(submit).toBeEnabled();
  await submit.click();
}

async function chooseSingle(page: Page, item: ExerciseItem, oneBased: number): Promise<void> {
  const card = studyCard(page);
  const block = responseBlockOf(item);
  const option = optionOf(item, oneBased);
  await card.getByTestId(structuredOptionTestId(item, oneBased)).click();
  if (block.kind === 'choice') {
    await expect(card.getByRole('radio', { name: option.label, exact: true })).toHaveAttribute(
      'aria-checked',
      'true',
    );
  }
}

async function toggleMulti(page: Page, item: ExerciseItem, oneBased: number): Promise<void> {
  await studyCard(page).getByTestId(structuredOptionTestId(item, oneBased)).click();
}

async function arrangeOrdering(
  page: Page,
  item: ExerciseItem,
  key: readonly number[],
): Promise<void> {
  const card = studyCard(page);
  const block = responseBlockOf(item);
  if (block.kind !== 'ordering') throw new Error('Expected an ordering item');
  const desired = key.map((index) => {
    const option = block.options[index - 1];
    if (option === undefined) throw new Error(`Ordering key ${index} is missing`);
    return option.label;
  });
  const current = block.options.map((option) => option.label);
  const ids = new Map(block.options.map((option) => [option.label, option.id]));
  for (let target = 0; target < desired.length; target += 1) {
    const label = desired[target];
    if (label === undefined) throw new Error('Missing desired ordering label');
    let position = current.indexOf(label);
    if (position < 0) throw new Error(`Ordering label not found: ${label}`);
    const id = ids.get(label);
    if (id === undefined) throw new Error('Ordering id missing');
    const row = card.getByTestId(`learning-widget-${block.id}-order-${id}`);
    while (position > target) {
      await card.getByRole('button', { name: `Move ${label} up`, exact: true }).click();
      current.splice(position, 1);
      current.splice(position - 1, 0, label);
      position -= 1;
      await expect(row).toContainText(`${position + 1}.`);
    }
  }
}

async function expectTouchControl(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible();
  expect(await controlHeight(locator)).toBeGreaterThanOrEqual(44);
}

async function expectTouchInput(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible();
  expect(await controlHeight(locator)).toBeGreaterThanOrEqual(40);
}

test('recall, explanation and inert code prediction use the composer with reasoning', async ({
  page,
  daemon,
  provider,
}) => {
  const observation = observeNetwork(page);
  await prepareProvider(page, daemon, provider);
  await seedBaseConcept(daemon);

  const recallText =
    'A promise microtask is a queued promise reaction that runs after the current stack clears.';
  const recallReference =
    'A promise reaction queued to run after the current synchronous stack clears, before the next macrotask.';
  const recall = await saveDraft(daemon, {
    conceptId: CONCEPT_ID,
    mode: 'recall',
    format: 'answer',
    prompt: 'What is a promise microtask?',
    reference: recallReference,
  });
  const explainText =
    'Synchronous frames finish on the call stack before the microtask queue drains.';
  const explainReason = 'Promise reactions wait until the current call stack is empty.';
  const explain = await saveDraft(daemon, {
    conceptId: CONCEPT_ID,
    mode: 'explain',
    format: 'answer',
    prompt: 'Explain why synchronous code runs before promise callbacks.',
    reference:
      'The call stack runs to completion before queued microtasks, so promise reactions wait for synchronous code.',
    reasoning: ['Which queue runs first after the current stack empties?'],
  });
  const longLine = `console.log("start ${'x'.repeat(160)}");`;
  const codePrompt = [
    'Predict the logged callback order.',
    '',
    '```js',
    'globalThis.__ophinionExerciseExecuted = true;',
    'console.log("<img src=x onerror=alert(1)>");',
    'Promise.resolve().then(() => console.log("microtask"));',
    'setTimeout(() => console.log("timer"), 0);',
    longLine,
    '```',
  ].join('\n');
  const codeReference =
    'Order: start, microtask, timer. Synchronous code runs first, then queued promise microtasks, then timer macrotasks.';
  const code = await saveDraft(daemon, {
    conceptId: CONCEPT_ID,
    mode: 'code_reading',
    format: 'answer',
    prompt: codePrompt,
    reference: codeReference,
    reasoning: ['Which queue drains before timers?', 'Why does the timer callback run last?'],
    hint: 'Track which queue runs after the current stack clears.',
  });

  const recallSession = 's-recall-answer';
  const explainSession = 's-explain-answer';
  const codeSession = 's-code-answer';
  await startPractice(daemon, recallSession, pinOf(recall), { guided: false });
  await startPractice(daemon, explainSession, pinOf(explain), { guided: false });
  await startPractice(daemon, codeSession, pinOf(code), { guided: false });

  // Recall uses the single composer and waits for explicit confirmation.
  await page.setViewportSize({ width: 1280, height: 900 });
  let card = await openSeededSession(page, daemon, recallSession);
  const baseOrigin = new URL(page.url()).origin;
  await expect(card.getByTestId('exercise-item-mode')).toHaveText('Recall');
  await expect(card.getByTestId('exercise-item-format')).toHaveText('Free text');
  await waitForStage(card, 'Answer');
  await expect(card.getByTestId('exercise-feedback')).toHaveCount(0);
  await expect(card.getByText(recallReference, { exact: false })).toHaveCount(0);
  expect(await exerciseAttempts(daemon)).toEqual([]);
  await submitText(page, recallText);
  await waitForStage(card, 'Feedback');
  await expect(card.getByTestId('exercise-feedback-verdict')).toHaveText('Pending evaluation');
  await expect(card.getByTestId('exercise-feedback-reference')).toContainText('promise reaction');
  await expect(card.getByTestId('exercise-answer')).toContainText(recallText);
  await expect(page.getByRole('button', { name: 'Confirm correct', exact: true })).toBeVisible();
  expect(await exerciseAttempts(daemon)).toEqual([]);
  await card.getByTestId('exercise-rate-correct').click();
  await waitForStage(card, 'Finished');
  await pollAttemptCount(daemon, 1);
  expect((await exerciseAttempts(daemon))[0]).toMatchObject({
    mode: 'recall',
    outcome: 'correct',
    selfExplanation: recallText,
    exercise: { ...pinOf(recall), format: 'answer', assistance: 'none' },
  });

  // Explain collects reasoning through the same composer before showing feedback.
  card = await selectSeededSession(page, daemon, explainSession);
  await expect(card.getByTestId('exercise-item-mode')).toHaveText('Explain');
  await waitForStage(card, 'Answer');
  await submitText(page, explainText);
  await waitForStage(card, 'Reasoning');
  await expect(card.getByTestId('exercise-reasoning-progress')).toHaveText('Part 1 of 1');
  await expect(card.getByTestId('exercise-feedback')).toHaveCount(0);
  await submitText(page, explainReason);
  await waitForStage(card, 'Feedback');
  await expect(card.getByTestId('exercise-feedback-verdict')).toHaveText('Pending evaluation');
  await expect(card.getByTestId('exercise-feedback-reference')).toContainText('call stack');
  await expect(card.getByTestId('exercise-reasoning-1')).toContainText(explainReason);
  await card.getByTestId('exercise-rate-correct').click();
  await waitForStage(card, 'Finished');
  await pollAttemptCount(daemon, 2);
  expect((await exerciseAttempts(daemon))[1]).toMatchObject({
    mode: 'explain',
    outcome: 'correct',
    selfExplanation: explainReason,
    exercise: { ...pinOf(explain), format: 'answer', assistance: 'none' },
  });

  // Code reading renders fenced snippets as inert text and never runs them.
  card = await selectSeededSession(page, daemon, codeSession);
  await expect(card.getByTestId('exercise-item-mode')).toHaveText('Code reading');
  await waitForStage(card, 'Answer');
  await expect(
    card.getByText(/globalThis\.__ophinionExerciseExecuted = true;/).first(),
  ).toBeVisible();
  await expect(card.getByText(/<img src=x onerror=alert\(1\)>/).first()).toBeVisible();
  await expect(card.getByText(/console\.log\("start x{160}"\);/).first()).toBeVisible();
  await expect(card.locator('script, iframe, object, embed, img')).toHaveCount(0);
  expect(
    await page.evaluate(() => Reflect.get(globalThis, '__ophinionExerciseExecuted')),
  ).toBeUndefined();
  await expect(card.getByRole('button', { name: 'Copy code', exact: true })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await submitText(page, 'start, microtask, timer');
  await waitForStage(card, 'Reasoning');
  await expect(card.getByTestId('exercise-reasoning-progress')).toHaveText('Part 1 of 2');
  await submitText(page, 'Microtasks drain before timers after the stack clears.');
  await waitForStage(card, 'Reasoning');
  await expect(card.getByTestId('exercise-reasoning-progress')).toHaveText('Part 2 of 2');
  await submitText(page, 'The timer is a macrotask scheduled after microtasks finish.');
  await waitForStage(card, 'Feedback');
  await expect(card.getByTestId('exercise-feedback-verdict')).toHaveText('Pending evaluation');
  await expect(card.getByTestId('exercise-feedback-reference')).toContainText(
    'start, microtask, timer',
  );
  await expectNoHorizontalScroll(page);
  await card.getByTestId('exercise-rate-correct').click();
  await waitForStage(card, 'Finished');
  await pollAttemptCount(daemon, 3);
  expect((await exerciseAttempts(daemon))[2]).toMatchObject({
    mode: 'code_reading',
    outcome: 'correct',
    exercise: { ...pinOf(code), format: 'answer', assistance: 'none' },
  });

  expect(provider.chatRequests).toHaveLength(0);
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
  await expectNoExternalOrSecretLeaks(page, observation, daemon);
});

test('choice, multiple selection and ordering share stable option identities and explicit submission', async ({
  page,
  daemon,
  provider,
}) => {
  const observation = observeNetwork(page);
  await prepareProvider(page, daemon, provider);
  await seedBaseConcept(daemon);

  const singleReference = 'Promise callbacks run as microtasks before timers and rendering.';
  const single = await saveDraft(daemon, {
    conceptId: CONCEPT_ID,
    mode: 'recall',
    format: 'choice',
    prompt: 'Which callback runs before a timer macrotask?',
    options: ['Timer callback', 'Promise callback', 'Paint callback'],
    key: [2],
    reference: singleReference,
    reasoning: ['Why does the promise callback run first?'],
    hint: 'Queues drain after the current stack clears.',
  });
  const multi = await saveDraft(daemon, {
    conceptId: CONCEPT_ID,
    mode: 'explain',
    format: 'multiChoice',
    prompt: 'Select every promise reaction.',
    options: ['Promise.then handler', 'Timer callback', 'Microtask queue entry'],
    key: [1, 3],
    reference: 'Promise reactions and microtask queue entries run before timer macrotasks.',
  });
  const orderingReference =
    'start, end, microtask; synchronous statements finish before promise reactions.';
  const orderingKey = [1, 3, 2];
  const ordering = await saveDraft(daemon, {
    conceptId: CONCEPT_ID,
    mode: 'explain',
    format: 'ordering',
    prompt: 'Put the logging order in sequence.',
    options: ['Log start', 'Log microtask', 'Log end'],
    key: orderingKey,
    reference: orderingReference,
  });

  const choiceSession = 's-choice-identities';
  const multiSession = 's-multi-identities';
  const orderingSession = 's-ordering-identities';
  await startPractice(daemon, choiceSession, pinOf(single), { guided: false });
  await startPractice(daemon, multiSession, pinOf(multi), { guided: false });
  await startPractice(daemon, orderingSession, pinOf(ordering), { guided: false });

  await page.setViewportSize({ width: 1280, height: 900 });
  let card = await openSeededSession(page, daemon, choiceSession);
  await waitForStage(card, 'Answer');
  const choiceItem = requireItem(await activeStep(daemon, choiceSession));
  expect(choiceItem.reasoning).toEqual(['Why does the promise callback run first?']);

  // Selection changes never grade; clarification keeps the selected option and hides the key.
  await chooseSingle(page, choiceItem, 1);
  const selectedRadio = card.getByRole('radio', { name: 'Timer callback', exact: true });
  await expect(selectedRadio).toHaveAttribute('aria-checked', 'true');
  await expect(card.getByTestId('exercise-feedback')).toHaveCount(0);
  await expect(card.getByText(singleReference, { exact: false })).toHaveCount(0);
  await askForClarification(page, 'Does asking keep my selected option?');
  await expect(studyCard(page).getByRole('alert')).toContainText(CLARIFICATION_PRACTICE_CHOICE);
  await expect(selectedRadio).toHaveAttribute('aria-checked', 'true');
  expect(provider.chatRequests).toHaveLength(0);
  await returnToAnswer(page);
  await expect(answerField(page)).toHaveCount(0);
  await expect(sendAnswerButton(page)).toBeVisible();

  // Change selection, submit, and require the reasoning before showing feedback.
  await chooseSingle(page, choiceItem, 2);
  await expect(card.getByRole('radio', { name: 'Promise callback', exact: true })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await submitStructured(page);
  await waitForStage(card, 'Reasoning');
  await expect(card.getByTestId('exercise-reasoning-progress')).toHaveText('Part 1 of 1');
  await expect(card.getByTestId('exercise-feedback')).toHaveCount(0);
  await expect(card.getByText(singleReference, { exact: false })).toHaveCount(0);
  await submitText(page, 'Promise reactions are microtasks and drain before timers.');
  await waitForStage(card, 'Feedback');
  await expect(card.getByTestId('exercise-feedback-verdict')).toHaveText('Correct');
  await expect(card.getByTestId('exercise-feedback-reference')).toContainText('microtasks');
  await expect(card.getByTestId('exercise-answer')).toContainText('Promise callback');
  expect(await exerciseAttempts(daemon)).toEqual([]);

  // Reload keeps the pinned revision, chosen option and released feedback before confirmation.
  card = await reloadAndReconnect(page, daemon, choiceSession);
  await expect(card.getByTestId('exercise-stage')).toHaveText('Feedback');
  await expect(card.getByTestId('exercise-answer')).toContainText('Promise callback');
  await expect(card.locator('[aria-label="Promise callback, selected"]')).toBeVisible();
  await expect(card.locator('[aria-label="Timer callback, not selected"]')).toBeVisible();
  await expect(card.getByTestId('exercise-feedback-verdict')).toHaveText('Correct');
  expect(await exerciseAttempts(daemon)).toEqual([]);
  await card.getByTestId('exercise-rate-correct').click();
  await waitForStage(card, 'Finished');
  await pollAttemptCount(daemon, 1);
  expect((await exerciseAttempts(daemon))[0]).toMatchObject({
    mode: 'recall',
    outcome: 'correct',
    exercise: { ...pinOf(single), format: 'choice', assistance: 'none' },
  });

  // Multiple selection compares as a set, independent of click order.
  card = await selectSeededSession(page, daemon, multiSession);
  await waitForStage(card, 'Answer');
  const multiItem = requireItem(await activeStep(daemon, multiSession));
  await toggleMulti(page, multiItem, 3);
  await toggleMulti(page, multiItem, 1);
  await expect(
    card.getByRole('checkbox', { name: 'Microtask queue entry', exact: true }),
  ).toHaveAttribute('aria-checked', 'true');
  await expect(
    card.getByRole('checkbox', { name: 'Promise.then handler', exact: true }),
  ).toHaveAttribute('aria-checked', 'true');
  await expect(card.getByTestId('exercise-feedback')).toHaveCount(0);
  await submitStructured(page);
  await waitForStage(card, 'Feedback');
  await expect(card.getByTestId('exercise-feedback-verdict')).toHaveText('Correct');
  await expect(card.getByTestId('exercise-answer')).toContainText('Microtask queue entry');
  await card.getByTestId('exercise-rate-correct').click();
  await waitForStage(card, 'Finished');
  await pollAttemptCount(daemon, 2);
  expect((await exerciseAttempts(daemon))[1]).toMatchObject({
    mode: 'explain',
    outcome: 'correct',
    exercise: { ...pinOf(multi), format: 'multiChoice', assistance: 'none' },
  });

  // Ordering requires a complete permutation; invalid responses are refused without grading.
  card = await selectSeededSession(page, daemon, orderingSession);
  await waitForStage(card, 'Answer');
  const confirmed = await exerciseAttempts(daemon);
  const orderingStep = await activeStep(daemon, orderingSession);
  const orderingItem = requireItem(orderingStep);
  const orderingBlock = responseBlockOf(orderingItem);
  if (orderingBlock.kind !== 'ordering') throw new Error('Expected ordering block');
  await expect(sendAnswerButton(page)).toBeDisabled();
  await expect(card.getByTestId('exercise-feedback')).toHaveCount(0);
  const missingSelection = await expectExerciseError(daemon, {
    sessionId: orderingSession,
    operationId: nextOperationId(),
    kind: 'respond',
    stepId: orderingStep.id,
    revision: orderingStep.revision,
    answer: '',
    selection: [],
  });
  expect(missingSelection.code).toBe('invalid_request');
  const partialSelection = await expectExerciseError(daemon, {
    sessionId: orderingSession,
    operationId: nextOperationId(),
    kind: 'respond',
    stepId: orderingStep.id,
    revision: orderingStep.revision,
    answer: '',
    selection: [orderingBlock.options[0]!.id],
  });
  expect(partialSelection.code).toBe('invalid_request');
  expect(await exerciseAttempts(daemon)).toEqual(confirmed);
  await expect(card.getByTestId('exercise-feedback')).toHaveCount(0);
  expect(await controlHeight(card.getByTestId('exercise-reveal'))).toBeGreaterThanOrEqual(28);

  // Reveal marks the revision assisted; it never grades or records an attempt.
  await card.getByTestId('exercise-reveal').click();
  await expect(card.getByTestId('exercise-help')).toContainText(orderingReference);
  await expect(card.getByTestId('exercise-assistance')).toHaveText('Assistance: revealed');
  await expect(card.getByTestId('exercise-feedback')).toHaveCount(0);
  await expect(sendAnswerButton(page)).toBeDisabled();
  await arrangeOrdering(page, orderingItem, orderingKey);
  await expect(
    page.getByRole('button', { name: 'Move Log microtask up', exact: true }),
  ).toBeVisible();
  await expect(sendAnswerButton(page)).toBeEnabled();
  await expect(card.getByTestId('exercise-feedback')).toHaveCount(0);
  await submitStructured(page);
  await waitForStage(card, 'Feedback');
  await expect(card.getByTestId('exercise-feedback-verdict')).toHaveText('Correct');
  await expect(card.getByTestId('exercise-answer')).toContainText('Log start');
  expect(await exerciseAttempts(daemon)).toEqual(confirmed);
  await card.getByTestId('exercise-rate-correct').click();
  await waitForStage(card, 'Finished');
  await pollAttemptCount(daemon, 3);
  expect((await exerciseAttempts(daemon))[2]).toMatchObject({
    mode: 'explain',
    outcome: 'correct',
    exercise: { ...pinOf(ordering), format: 'ordering', assistance: 'revealed' },
  });

  expect(provider.chatRequests).toHaveLength(0);
  await expectNoExternalOrSecretLeaks(page, observation, daemon);
});

test('guided practice fades through worked, scaffold and reasoning with transfer limits', async ({
  page,
  daemon,
  provider,
}) => {
  const observation = observeNetwork(page);
  await prepareProvider(page, daemon, provider);
  await seedBaseConcept(daemon);

  const worked =
    'Trace: log start synchronously; then drain the promise microtask; then the timer.';
  const scaffold = 'Name the queue that runs right after the current call stack clears.';
  const hint = 'Microtasks run before timers, not in parallel.';
  const reference =
    'Promise reactions run as microtasks after the current stack clears and before timer macrotasks.';
  const explanation =
    'Synchronous code finishes before microtasks, and timers run after microtasks.';
  const reasonOne = 'The call stack runs to completion before queued reactions run.';
  const reasonOneRevised = 'The microtask queue drains only after the current stack is empty.';
  const reasonTwo = 'Timers are macrotasks queued behind microtasks.';
  const scaffoldText = 'Microtask queue';
  const main = await saveDraft(daemon, {
    conceptId: CONCEPT_ID,
    mode: 'explain',
    format: 'answer',
    prompt: 'Explain the promise callback order.',
    reference,
    reasoning: ['What runs before queued reactions?', 'Why do timers wait?'],
    hint,
    worked,
    scaffold,
  });
  const transfer = await saveDraft(daemon, {
    conceptId: CONCEPT_ID,
    mode: 'explain',
    format: 'answer',
    prompt: 'A timer is registered before a promise. Explain this changed order.',
    reference: 'Registration order does not move a timer above a microtask.',
  });
  const hintItem = await saveDraft(daemon, {
    conceptId: CONCEPT_ID,
    mode: 'diagnostic',
    format: 'choice',
    prompt: 'Which queue drains first after the stack?',
    options: ['Timer queue', 'Microtask queue', 'Paint queue'],
    key: [2],
    reference: 'The microtask queue drains before timers and paint.',
    hint: 'Promises use microtasks.',
    scaffold: 'Promises queue reactions on the microtask queue.',
  });

  const guidedSession = 's-guided-fade';
  const hintSession = 's-hint-escalation';
  await startPractice(daemon, guidedSession, pinOf(main), { guided: true });
  await startPractice(daemon, hintSession, pinOf(hintItem), { guided: false });

  await page.setViewportSize({ width: 1280, height: 900 });
  let card = await openSeededSession(page, daemon, guidedSession);
  await waitForStage(card, 'Worked example');
  await expect(card.getByTestId('exercise-help')).toContainText(worked);
  await expect(answerField(page)).toHaveCount(0);
  await expect(page.getByTestId('study-question-toggle')).toHaveCount(0);
  await expect(card.getByTestId('exercise-assistance')).toHaveText('Assistance: scaffold');

  await card.getByTestId('exercise-guide').click();
  await waitForStage(card, 'Scaffold');
  await expect(card.getByTestId('exercise-help')).toContainText(scaffold);
  await expect(card.getByTestId('exercise-scaffold-hint')).toHaveText(
    'Complete the missing step in the composer below.',
  );
  await submitText(page, scaffoldText);
  await expect(card.getByTestId('exercise-stage')).toHaveText('Scaffold');
  await expect(card.getByTestId('exercise-notice')).toContainText(SCAFFOLD_SAVED_NOTICE);
  await expect(card.getByTestId('exercise-scaffold-answer')).toContainText(scaffoldText);
  await expect(answerField(page)).toBeVisible();

  await card.getByTestId('exercise-independent').click();
  await waitForStage(card, 'Answer');
  await expect(card.getByTestId('exercise-scaffold-answer')).toContainText(scaffoldText);
  await submitText(page, explanation);
  await waitForStage(card, 'Reasoning');
  await expect(card.getByTestId('exercise-reasoning-progress')).toHaveText('Part 1 of 2');
  await submitText(page, reasonOne);
  await waitForStage(card, 'Reasoning');
  await expect(card.getByTestId('exercise-reasoning-progress')).toHaveText('Part 2 of 2');

  // Revising an earlier subanswer accepts alternate reasoning before the final part.
  await card.getByTestId('exercise-revise-0').click();
  await waitForStage(card, 'Reasoning');
  await expect(card.getByTestId('exercise-reasoning-progress')).toHaveText('Part 1 of 2');
  await expect(card.getByTestId('exercise-feedback')).toHaveCount(0);
  await expect(answerField(page)).toHaveValue(reasonOne);
  await submitText(page, reasonOneRevised);
  await waitForStage(card, 'Reasoning');
  await expect(card.getByTestId('exercise-reasoning-progress')).toHaveText('Part 2 of 2');
  await expect(card.getByTestId('exercise-reasoning-1')).toContainText(reasonOneRevised);
  await expect(card.getByTestId('exercise-reasoning-1')).not.toContainText(reasonOne);
  await expect(card.getByTestId('exercise-reasoning-2')).not.toContainText(reasonTwo);
  expect(await exerciseAttempts(daemon)).toEqual([]);
  await submitText(page, reasonTwo);
  await waitForStage(card, 'Feedback');
  await expect(card.getByTestId('exercise-reasoning-2')).toContainText(reasonTwo);
  await expect(card.getByTestId('exercise-feedback-verdict')).toHaveText('Pending evaluation');
  await expect(card.getByTestId('exercise-feedback-detail')).toContainText('reference rubric');
  await expect(card.getByTestId('exercise-feedback-reference')).toContainText('microtasks');

  // Transfer opens a distinct independent problem; previous work stays read-only.
  await card.getByTestId('exercise-transfer').click();
  await expect(card.getByText(transfer.prompt, { exact: false })).toBeVisible();
  await expect(card.getByTestId('exercise-stage')).toHaveText('Answer');
  await expect(card.getByTestId('exercise-previous-work')).toContainText('Previous work (1)');
  await expect(card.getByTestId('exercise-assistance')).toHaveText('Assistance: none');
  await expect(card.getByTestId('exercise-scaffold-answer')).toHaveCount(0);
  await submitText(
    page,
    'The timer registers first, then the promise reaction runs as a microtask.',
  );
  await waitForStage(card, 'Feedback');
  await expect(card.getByTestId('exercise-feedback-verdict')).toHaveText('Pending evaluation');
  await card.getByTestId('exercise-rate-correct').click();
  await waitForStage(card, 'Finished');
  await pollAttemptCount(daemon, 1);
  expect((await exerciseAttempts(daemon))[0]).toMatchObject({
    mode: 'explain',
    outcome: 'correct',
    exercise: { ...pinOf(transfer), format: 'answer', assistance: 'none' },
  });

  // Hint escalation reaches the scaffold, then offers no more hints.
  card = await selectSeededSession(page, daemon, hintSession);
  await waitForStage(card, 'Answer');
  await expect(card.getByTestId('exercise-assistance')).toHaveText('Assistance: none');
  await card.getByTestId('exercise-hint').click();
  await expect(card.getByTestId('exercise-help')).toContainText('Promises use microtasks.');
  await expect(card.getByTestId('exercise-assistance')).toHaveText('Assistance: hint');
  await card.getByTestId('exercise-hint').click();
  await expect(card.getByTestId('exercise-help')).toContainText(
    'Promises queue reactions on the microtask queue.',
  );
  await expect(card.getByTestId('exercise-assistance')).toHaveText('Assistance: scaffold');
  await expect(card.getByTestId('exercise-hint')).toHaveCount(0);
  const hintCurrent = requireItem(await activeStep(daemon, hintSession));
  await chooseSingle(page, hintCurrent, 2);
  await submitStructured(page);
  await waitForStage(card, 'Feedback');
  await expect(card.getByTestId('exercise-feedback-verdict')).toHaveText('Correct');
  await card.getByTestId('exercise-retry').click();
  await waitForStage(card, 'Answer');
  await expect(card.getByTestId('exercise-feedback')).toHaveCount(0);
  await expect(card.getByTestId('exercise-rating')).toHaveCount(0);
  await expect(card.getByTestId('exercise-hint')).toHaveCount(0);
  await card.getByTestId('exercise-cancel').click();
  await expect(page.getByRole('dialog', { name: 'Cancel practice?' })).toBeVisible();
  await page.getByTestId('exercise-cancel-confirm').click();
  await waitForStage(card, 'Cancelled');
  await expect(card.getByTestId('exercise-cancelled')).toHaveText('This practice was cancelled.');
  expect(await exerciseAttempts(daemon)).toHaveLength(1);

  // Without a distinct transfer item the learner sees the limitation and keeps their work.
  const singleConceptId = 'single-example-concept';
  await seedConcept(daemon, {
    id: singleConceptId,
    title: 'Single worked example',
    description: 'Only one question exists for this concept.',
    topic: 'javascript',
  });
  const only = await saveDraft(daemon, {
    conceptId: singleConceptId,
    mode: 'explain',
    format: 'answer',
    prompt: 'Only one example exists.',
    reference: 'Only one worked example is available.',
    worked: 'This example is fully worked.',
    scaffold: 'Fill in the missing step.',
  });
  const singleSession = 's-single-transfer';
  await startPractice(daemon, singleSession, pinOf(only), { guided: true });
  await page.goto(`/sessions/${singleSession}`);
  await reconnectChat(page, daemon);
  card = studyCard(page);
  await expect(card).toBeVisible();
  await waitForStage(card, 'Worked example');
  await card.getByTestId('exercise-guide').click();
  await waitForStage(card, 'Scaffold');
  await submitText(page, 'Missing step filled.');
  await expect(card.getByTestId('exercise-stage')).toHaveText('Scaffold');
  await card.getByTestId('exercise-transfer').click();
  await expect(card.getByTestId('exercise-notice')).toContainText(NO_TRANSFER_NOTICE);
  await expect(card.getByTestId('exercise-stage')).toHaveText('Scaffold');
  expect(await exerciseAttempts(daemon)).toHaveLength(1);

  expect(provider.chatRequests).toHaveLength(0);
  await expectNoExternalOrSecretLeaks(page, observation, daemon);
});

test('practice feedback never auto-records a lucky guess and survives disputed keys and lost consent', async ({
  page,
  daemon,
  provider,
  clock,
}) => {
  const observation = observeNetwork(page);
  await prepareProvider(page, daemon, provider);
  await seedBaseConcept(daemon);

  const luckyCriteria =
    'Promise callbacks run after the current stack clears because the event loop drains microtasks before macrotasks.';
  const luckyReference = `${luckyCriteria}\nMisconception: parallel | concurrently => Callbacks are queued sequentially, not run in parallel.`;
  const faultyReason =
    'The callbacks run in parallel threads, so the order depends on scheduling speed.';
  const lucky = await saveDraft(daemon, {
    conceptId: CONCEPT_ID,
    mode: 'recall',
    format: 'choice',
    prompt: 'Which callback runs first after the stack clears?',
    options: ['Timer callback', 'Promise callback', 'Paint callback'],
    key: [2],
    reference: luckyReference,
    reasoning: ['Explain why that callback runs first.'],
  });
  const multi = await saveDraft(daemon, {
    conceptId: CONCEPT_ID,
    mode: 'explain',
    format: 'multiChoice',
    prompt: 'Select all asynchronous continuations.',
    options: ['Promise.then callback', 'Synchronous statement', 'Timer callback'],
    key: [1, 3],
    reference: 'Promise reactions and timer callbacks are asynchronous continuations.',
  });
  const freeText = await saveDraft(daemon, {
    conceptId: CONCEPT_ID,
    mode: 'explain',
    format: 'answer',
    prompt: 'Explain why synchronous statements finish before callbacks.',
    reference: 'The call stack runs to completion before queued tasks and microtasks.',
  });
  const disputed = await saveDraft(daemon, {
    conceptId: CONCEPT_ID,
    mode: 'explain',
    format: 'choice',
    prompt: 'Which queue drains first?',
    options: ['Macrotask queue', 'Microtask queue', 'Render queue'],
    key: [2],
    reference: 'Microtasks drain before macrotasks.',
  });
  const unseenReplacement = await saveDraft(daemon, {
    conceptId: CONCEPT_ID,
    mode: 'explain',
    format: 'answer',
    prompt: 'What happens after the current stack clears?',
    reference: 'Queued microtasks drain before the next macrotask.',
  });

  const luckySession = 's-lucky-guess';
  const multiSession = 's-alternative-solution';
  const freeSession = 's-lost-consent';
  const disputedSession = 's-disputed-key';
  await startPractice(daemon, luckySession, pinOf(lucky), { guided: false });
  await startPractice(daemon, multiSession, pinOf(multi), { guided: false });
  await startPractice(daemon, freeSession, pinOf(freeText), { guided: false });
  await startPractice(daemon, disputedSession, pinOf(disputed), { guided: false });

  await page.setViewportSize({ width: 1280, height: 900 });
  let card = await openSeededSession(page, daemon, luckySession);
  await waitForStage(card, 'Answer');
  const luckyItem = requireItem(await activeStep(daemon, luckySession));
  await chooseSingle(page, luckyItem, 2);
  await submitStructured(page);
  await waitForStage(card, 'Reasoning');
  await expect(card.getByTestId('exercise-reasoning-progress')).toHaveText('Part 1 of 1');
  await expect(card.getByTestId('exercise-feedback')).toHaveCount(0);
  await expect(card.getByText(luckyCriteria, { exact: false })).toHaveCount(0);
  await submitText(page, faultyReason);
  await waitForStage(card, 'Feedback');
  await expect(card.getByTestId('exercise-feedback-verdict')).toHaveText('Correct');
  await expect(card.getByTestId('exercise-feedback-detail')).toContainText('misconception');
  await expect(card.getByTestId('exercise-feedback-detail')).toContainText(
    'Callbacks are queued sequentially, not run in parallel.',
  );
  await expect(card.getByTestId('exercise-feedback-reference')).toContainText('microtasks');
  await expect(card.getByTestId('exercise-feedback-reference')).not.toContainText('Misconception');
  await expect(card.getByTestId('exercise-answer')).toContainText('Promise callback');
  await expect(page.getByRole('button', { name: 'Confirm partial', exact: true })).toBeVisible();
  expect(await exerciseAttempts(daemon)).toEqual([]);
  await card.getByTestId('exercise-rate-partial').click();
  await waitForStage(card, 'Finished');
  await pollAttemptCount(daemon, 1);
  expect((await exerciseAttempts(daemon))[0]).toMatchObject({
    mode: 'recall',
    outcome: 'partial',
    selfExplanation: faultyReason,
    exercise: { ...pinOf(lucky), format: 'choice', assistance: 'none' },
  });

  // Set comparison accepts the same options in a different order.
  card = await selectSeededSession(page, daemon, multiSession);
  await waitForStage(card, 'Answer');
  const multiItem = requireItem(await activeStep(daemon, multiSession));
  await toggleMulti(page, multiItem, 3);
  await toggleMulti(page, multiItem, 1);
  await submitStructured(page);
  await waitForStage(card, 'Feedback');
  await expect(card.getByTestId('exercise-feedback-verdict')).toHaveText('Correct');
  await expect(card.getByTestId('exercise-feedback-reference')).toContainText('asynchronous');
  await expect(card.getByTestId('exercise-answer')).toContainText('Timer callback');
  await expect(card.getByTestId('exercise-answer')).toContainText('Promise.then callback');
  await card.getByTestId('exercise-rate-correct').click();
  await waitForStage(card, 'Finished');
  await pollAttemptCount(daemon, 2);
  expect((await exerciseAttempts(daemon))[1]).toMatchObject({
    mode: 'explain',
    outcome: 'correct',
    exercise: { ...pinOf(multi), format: 'multiChoice', assistance: 'none' },
  });

  // Free-text uses rubric criteria, not exact equality, and works after consent loss.
  card = await selectSeededSession(page, daemon, freeSession);
  await waitForStage(card, 'Answer');
  const revokeGrant = await daemonSettingsRequest(daemon, 'setGrant', {
    target: 'caller',
    callerId: 'local',
    grants: [],
  });
  expect(revokeGrant.error ?? null).toBeNull();
  await setTutorConsent(daemon, MODEL_ROUTE, false);
  const alternate = 'Synchronous frames exhaust the stack before any queued continuation runs.';
  await submitText(page, alternate);
  await waitForStage(card, 'Feedback');
  await expect(card.getByTestId('exercise-feedback-verdict')).toHaveText('Pending evaluation');
  await expect(card.getByTestId('exercise-feedback-reference')).toContainText('call stack');
  await expect(card.getByTestId('exercise-answer')).toContainText(alternate);
  await card.getByTestId('exercise-rate-correct').click();
  await waitForStage(card, 'Finished');
  await pollAttemptCount(daemon, 3);
  expect((await exerciseAttempts(daemon))[2]).toMatchObject({
    mode: 'explain',
    outcome: 'correct',
    selfExplanation: alternate,
    exercise: { ...pinOf(freeText), format: 'answer', assistance: 'none' },
  });

  // Disputing withholds the revision from reuse while the learner can still change the rating.
  await grantLocalChat(daemon);
  card = await selectSeededSession(page, daemon, disputedSession);
  await waitForStage(card, 'Answer');
  const disputedItem = requireItem(await activeStep(daemon, disputedSession));
  await chooseSingle(page, disputedItem, 2);
  await submitStructured(page);
  await waitForStage(card, 'Feedback');
  await expect(card.getByTestId('exercise-feedback-verdict')).toHaveText('Correct');
  await card.getByTestId('exercise-dispute').click();
  await expect(card.getByTestId('exercise-notice')).toContainText('withheld from reuse');
  const listed = await runExercise(daemon, {
    sessionId: BANK_SESSION_ID,
    operationId: nextOperationId(),
    kind: 'list',
    conceptId: CONCEPT_ID,
  });
  expect(
    (listed.questions ?? []).find((question) => question.questionId === disputed.questionId),
  ).toMatchObject({ status: 'disputed' });
  await expect(card.getByTestId('exercise-rate-incorrect')).toBeVisible();
  await card.getByTestId('exercise-rate-incorrect').click();
  await waitForStage(card, 'Finished');
  await pollAttemptCount(daemon, 4);
  expect((await exerciseAttempts(daemon))[3]).toMatchObject({
    mode: 'explain',
    outcome: 'incorrect',
    exercise: { ...pinOf(disputed), format: 'choice', assistance: 'none' },
  });

  const replacementSession = 's-dispute-selection';
  const disputeGraph = await readGraphConcept(daemon, CONCEPT_ID);
  const disputeDueAt = disputeGraph.dueAt;
  if (typeof disputeDueAt !== 'string') throw new Error('Expected a scheduled concept due date');
  const disputeDueAtMs = new Date(disputeDueAt).getTime();
  if (!Number.isFinite(disputeDueAtMs)) throw new Error('Concept due date was invalid');
  await clock.setOffset(disputeDueAtMs - Date.now() + 5_000);
  const replacement = await runExercise(daemon, {
    sessionId: replacementSession,
    operationId: nextOperationId(),
    kind: 'start',
    conceptId: CONCEPT_ID,
    mode: 'explain',
    guided: false,
  });
  expect(replacement.step).toBeDefined();
  expect(requireItem(replacement.step as StudyStep).questionId).toBe(unseenReplacement.questionId);
  expect(requireItem(replacement.step as StudyStep).questionId).not.toBe(disputed.questionId);

  expect(provider.chatRequests).toHaveLength(0);
  await expectNoExternalOrSecretLeaks(page, observation, daemon);
});

test('mixed tests navigate, withhold verdicts, persist restarts and warn about gaps', async ({
  page,
  daemon,
  provider,
}) => {
  const observation = observeNetwork(page);
  await prepareProvider(page, daemon, provider);
  await seedBaseConcept(daemon);

  const choiceReference = 'Promise callbacks are microtasks.';
  const choice = await saveDraft(daemon, {
    conceptId: CONCEPT_ID,
    mode: 'recall',
    format: 'choice',
    prompt: 'Which microtask runs before timers?',
    options: ['Timer callback', 'Promise callback', 'Paint callback'],
    key: [2],
    reference: choiceReference,
    reasoning: ['Why does the promise callback run first?'],
  });
  const answer = await saveDraft(daemon, {
    conceptId: CONCEPT_ID,
    mode: 'explain',
    format: 'answer',
    prompt: 'Explain why synchronous code finishes before callbacks.',
    reference: 'Synchronous frames finish before any queued callback.',
  });
  const skipped = await saveDraft(daemon, {
    conceptId: CONCEPT_ID,
    mode: 'explain',
    format: 'answer',
    prompt: 'Describe what happens after a timer is registered.',
    reference: 'The timer waits in the macrotask queue while microtasks drain.',
  });

  const cancelConceptId = 'cancel-test-concept';
  await seedConcept(daemon, {
    id: cancelConceptId,
    title: 'Cancelled test concept',
    description: 'Separate concept for the cancelled test.',
    topic: 'javascript',
  });
  await saveDraft(daemon, {
    conceptId: cancelConceptId,
    mode: 'explain',
    format: 'answer',
    prompt: 'Explain why a cancelled test grants nothing.',
    reference: 'Cancellation records no answers.',
  });

  const testSession = 's-mixed-test';
  const cancelSession = 's-cancelled-test';
  const started = await startTest(daemon, testSession, 3, CONCEPT_ID);
  await startTest(daemon, cancelSession, 1, cancelConceptId);
  const startActivity = requireExercise(started.step as StudyStep);
  expect(startActivity.items.map(itemPrompt)).toEqual([
    choice.prompt,
    answer.prompt,
    skipped.prompt,
  ]);
  const [choiceItem, answerItem, skippedItem] = startActivity.items;
  if (choiceItem === undefined || answerItem === undefined || skippedItem === undefined) {
    throw new Error('Expected three seeded test items');
  }

  await page.setViewportSize({ width: 1280, height: 900 });
  let card = await openSeededSession(page, daemon, testSession);
  await expect(card.getByTestId('exercise-kind')).toHaveText('Test');
  await waitForStage(card, 'Answer');
  await expect(card.getByTestId('exercise-position')).toHaveText('Question 1 of 3');
  await expect(card.getByTestId('exercise-answered-count')).toHaveText('Answered 0 of 3');
  await expect(card.getByTestId('exercise-test-withheld')).toHaveText(
    'Answers and verdicts are revealed after you submit the test.',
  );
  await expect(card.getByTestId('exercise-feedback')).toHaveCount(0);
  await expect(card.getByTestId('exercise-hint')).toHaveCount(0);
  await expect(card.getByTestId('exercise-reveal')).toHaveCount(0);
  await expect(card.getByText(choiceReference, { exact: false })).toHaveCount(0);

  // Side questions in a test stay local, procedural and selection-preserving.
  await chooseSingle(page, choiceItem, 1);
  await expect(card.getByRole('radio', { name: 'Timer callback', exact: true })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await askForClarification(page, 'Is a hint available in a test?');
  await expect(studyCard(page).getByRole('alert')).toContainText(CLARIFICATION_TEST_CHOICE);
  await expect(card.getByRole('radio', { name: 'Timer callback', exact: true })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expect(card.getByTestId('exercise-feedback')).toHaveCount(0);
  await expect(card.getByText(choiceReference, { exact: false })).toHaveCount(0);
  expect(provider.chatRequests).toHaveLength(0);
  await returnToAnswer(page);
  await chooseSingle(page, choiceItem, 2);
  await submitStructured(page);
  await waitForStage(card, 'Reasoning');
  await expect(card.getByTestId('exercise-answered-count')).toHaveText('Answered 0 of 3');
  await expect(card.getByTestId('exercise-feedback')).toHaveCount(0);
  await submitText(page, 'Promise reactions run as microtasks before timers.');
  await waitForStage(card, 'Answer');
  await expect(card.getByTestId('exercise-answered-count')).toHaveText('Answered 1 of 3');

  // Navigation separates position from answered count; drafting keeps the answer private.
  await card.getByTestId('exercise-next').click();
  await expect(card.getByTestId('exercise-position')).toHaveText('Question 2 of 3');
  await expect(card.getByTestId('exercise-answered-count')).toHaveText('Answered 1 of 3');
  await expect(card.getByText(answer.prompt, { exact: false })).toBeVisible();
  const answerDraft = 'Synchronous statements complete on the stack first.';
  await returnToAnswer(page);
  await answerField(page).fill(answerDraft);
  const clarification = await askForClarification(page, 'Will this draft be kept?');
  await expect(clarification).toContainText(CLARIFICATION_TEST_ANSWER);
  await expect(card.getByTestId('exercise-feedback')).toHaveCount(0);
  expect(provider.chatRequests).toHaveLength(0);
  await returnToAnswer(page);
  await expect(answerField(page)).toHaveValue(answerDraft);
  await sendAnswerButton(page).click();
  await waitForStage(card, 'Answer');
  await expect(card.getByTestId('exercise-answered-count')).toHaveText('Answered 2 of 3');

  // Revisions require fresh reasoning when a choice response changes.
  await card.getByTestId('exercise-previous').click();
  await expect(card.getByTestId('exercise-position')).toHaveText('Question 1 of 3');
  await expect(card.getByTestId('exercise-answered-count')).toHaveText('Answered 2 of 3');
  await chooseSingle(page, choiceItem, 1);
  await submitStructured(page);
  await waitForStage(card, 'Reasoning');
  await expect(card.getByTestId('exercise-answered-count')).toHaveText('Answered 1 of 3');
  await expect(card.getByTestId('exercise-feedback')).toHaveCount(0);
  await submitText(page, 'I changed my answer to the timer callback.');
  await waitForStage(card, 'Answer');
  await expect(card.getByTestId('exercise-answered-count')).toHaveText('Answered 2 of 3');

  // Restart and reload keep position, responses and withheld verdicts.
  await card.getByTestId('exercise-next').click();
  await expect(card.getByTestId('exercise-position')).toHaveText('Question 2 of 3');
  await daemon.restart();
  card = await reloadAndReconnect(page, daemon, testSession);
  await expect(card.getByTestId('exercise-position')).toHaveText('Question 2 of 3');
  await expect(card.getByTestId('exercise-answered-count')).toHaveText('Answered 2 of 3');
  await expect(answerField(page)).toHaveValue(answerDraft);
  await expect(card.getByTestId('exercise-feedback')).toHaveCount(0);
  await expect(card.getByTestId('exercise-hint')).toHaveCount(0);
  await expect(card.getByTestId('exercise-reveal')).toHaveCount(0);
  expect(await exerciseAttempts(daemon)).toEqual([]);

  // Leave the third question unanswered and accept the explicit gap warning.
  await card.getByTestId('exercise-next').click();
  await expect(card.getByTestId('exercise-position')).toHaveText('Question 3 of 3');
  await expect(card.getByTestId('exercise-answered-count')).toHaveText('Answered 2 of 3');
  await expect(card.getByText(skipped.prompt, { exact: false })).toBeVisible();
  await card.getByTestId('exercise-submit-test').click();
  const gapDialog = page.getByRole('dialog', { name: 'Submit test?' });
  await expect(gapDialog).toBeVisible();
  await expect(gapDialog).toContainText(
    'Unanswered: 1. Unanswered questions will be recorded as gaps and cannot be rated.',
  );
  await gapDialog.getByRole('button', { name: 'Keep working', exact: true }).click();
  await expect(gapDialog).toHaveCount(0);
  await expect(card.getByTestId('exercise-stage')).toHaveText('Answer');
  expect(await exerciseAttempts(daemon)).toEqual([]);
  await card.getByTestId('exercise-submit-test').click();
  const confirmDialog = page.getByRole('dialog', { name: 'Submit test?' });
  await confirmDialog.getByRole('button', { name: 'Keep working', exact: true }).click();
  await expect(confirmDialog).toHaveCount(0);
  await card.getByTestId('exercise-submit-test').click();
  const submitDialog = page.getByRole('dialog', { name: 'Submit test?' });
  await submitDialog.getByRole('button', { name: 'Submit anyway', exact: true }).click();
  await expect(submitDialog).toHaveCount(0);
  await waitForStage(card, 'Summary');
  await expect(card.getByTestId('exercise-summary-correct')).toHaveText('Correct: 0');
  await expect(card.getByTestId('exercise-summary-incorrect')).toHaveText('Incorrect: 1');
  await expect(card.getByTestId('exercise-summary-pending')).toHaveText('Pending evaluation: 1');
  await expect(card.getByTestId('exercise-summary-unavailable')).toHaveText(
    'Feedback unavailable: 0',
  );
  await expect(card.getByTestId('exercise-summary-unanswered')).toHaveText('Unanswered: 1');
  await expect(card.getByTestId('exercise-summary-item-0')).toContainText('Incorrect');
  await expect(card.getByTestId('exercise-summary-prompt-0')).toHaveText(choice.prompt);
  await expect(card.getByTestId('exercise-summary-prompt-1')).toHaveText(answer.prompt);
  await expect(card.getByTestId('exercise-summary-item-1')).toContainText('Pending evaluation');
  await expect(card.getByTestId('exercise-summary-item-2')).toContainText('Unanswered');
  await expect(card.getByTestId('exercise-review')).toBeVisible();
  expect(await exerciseAttempts(daemon)).toEqual([]);
  const summaryStep = await activeStep(daemon, testSession);
  expect(summaryStep).toMatchObject({ phase: 'awaiting_answer', exercise: { stage: 'summary' } });

  // Cancelling an active test records nothing and hides live controls.
  card = await selectSeededSession(page, daemon, cancelSession);
  await waitForStage(card, 'Answer');
  await submitText(page, 'This answer must never become evidence.');
  await expect(card.getByTestId('exercise-stage')).toHaveText('Answer');
  await card.getByTestId('exercise-cancel').click();
  const cancelDialog = page.getByRole('dialog', { name: 'Cancel test?' });
  await expect(cancelDialog).toBeVisible();
  await expect(cancelDialog).toContainText('No answers will be recorded.');
  await cancelDialog.getByRole('button', { name: 'Keep working', exact: true }).click();
  await expect(cancelDialog).toHaveCount(0);
  await expect(answerField(page)).toHaveValue('This answer must never become evidence.');
  await card.getByTestId('exercise-cancel').click();
  const confirmCancel = page.getByRole('dialog', { name: 'Cancel test?' });
  await expect(
    confirmCancel.getByRole('button', { name: 'Cancel test', exact: true }),
  ).toBeVisible();
  await confirmCancel.getByTestId('exercise-cancel-confirm').click();
  await expect(confirmCancel).toHaveCount(0);
  await waitForStage(card, 'Cancelled');
  await expect(card.getByTestId('exercise-cancelled')).toHaveText(
    'This test was cancelled. No answers were recorded.',
  );
  await expect(card.getByTestId('exercise-submit-test')).toHaveCount(0);
  await expect(card.getByTestId('exercise-cancel')).toHaveCount(0);
  await expect(answerField(page)).toHaveCount(0);
  expect(await exerciseAttempts(daemon)).toEqual([]);
  expect(await maybeActiveStep(daemon, cancelSession)).toBeUndefined();

  expect(provider.chatRequests).toHaveLength(0);
  await expectNoExternalOrSecretLeaks(page, observation, daemon);
});

test('multi-part practice resumes across two windows and one confirmed rating', async ({
  page,
  context,
  daemon,
  provider,
}) => {
  const observation = observeNetwork(page);
  await prepareProvider(page, daemon, provider);
  await seedBaseConcept(daemon);

  const answerText = 'Microtasks run before timers after the synchronous stack clears.';
  const reasonOne = 'The call stack must empty before queued reactions can run.';
  const reasonTwo = 'Promise reactions are queued on the microtask queue.';
  const reasonThree = 'Timers are macrotasks and wait for a later turn.';
  const item = await saveDraft(daemon, {
    conceptId: CONCEPT_ID,
    mode: 'explain',
    format: 'answer',
    prompt: 'Explain why the callback runs last.',
    reference: 'Promise callbacks run after synchronous code and before timers.',
    reasoning: [
      'What must empty first?',
      'Which queue holds promise reactions?',
      'Why do timers wait?',
    ],
  });

  const sessionId = 's-multipart-two-windows';
  await startPractice(daemon, sessionId, pinOf(item), { guided: false });

  await page.setViewportSize({ width: 1280, height: 900 });
  let first = await openSeededSession(page, daemon, sessionId);
  await waitForStage(first, 'Answer');
  await submitText(page, answerText);
  await waitForStage(first, 'Reasoning');
  await submitText(page, reasonOne);
  await waitForStage(first, 'Reasoning');
  await expect(first.getByTestId('exercise-reasoning-progress')).toHaveText('Part 2 of 3');
  await submitText(page, reasonTwo);
  await waitForStage(first, 'Reasoning');
  await expect(first.getByTestId('exercise-reasoning-progress')).toHaveText('Part 3 of 3');
  await expect(first.getByTestId('exercise-reasoning-1')).toContainText(reasonOne);
  await expect(first.getByTestId('exercise-reasoning-2')).toContainText(reasonTwo);
  expect(await exerciseAttempts(daemon)).toEqual([]);
  const mid = await activeStep(daemon, sessionId);
  expect(mid).toMatchObject({
    phase: 'awaiting_answer',
    exercise: { part: 2, stage: 'reasoning' },
  });

  // The second window sees the same half-finished item and no intermediate credit.
  const second = await context.newPage();
  const secondObservation = observeNetwork(second);
  let secondCard = await openSeededSession(second, daemon, sessionId);
  await expect(secondCard.getByTestId('exercise-stage')).toHaveText('Reasoning');
  await expect(secondCard.getByTestId('exercise-reasoning-progress')).toHaveText('Part 3 of 3');
  await expect(secondCard.getByTestId('exercise-reasoning-1')).toContainText(reasonOne);
  await expect(secondCard.getByTestId('exercise-reasoning-2')).toContainText(reasonTwo);
  expect(await exerciseAttempts(daemon)).toEqual([]);

  // A real daemon restart and reconnect preserve the same third prompt on both windows.
  await daemon.restart();
  first = await reloadAndReconnect(page, daemon, sessionId);
  await expect(first.getByTestId('exercise-stage')).toHaveText('Reasoning');
  await expect(first.getByTestId('exercise-reasoning-progress')).toHaveText('Part 3 of 3');
  await expect(first.getByTestId('exercise-reasoning-1')).toContainText(reasonOne);
  await expect(first.getByTestId('exercise-reasoning-2')).toContainText(reasonTwo);
  secondCard = await reloadAndReconnect(second, daemon, sessionId);
  await expect(secondCard.getByTestId('exercise-stage')).toHaveText('Reasoning');
  await expect(secondCard.getByTestId('exercise-reasoning-progress')).toHaveText('Part 3 of 3');
  expect(await exerciseAttempts(daemon)).toEqual([]);

  // Window two completes reasoning; window one receives the released feedback without credit.
  await second.getByTestId('study-question-toggle').waitFor();
  await submitText(second, reasonThree);
  await waitForStage(secondCard, 'Feedback');
  await expect(first.getByTestId('exercise-stage')).toHaveText('Feedback');
  await expect(first.getByTestId('exercise-reasoning-3')).toContainText(reasonThree);
  await expect(first.getByTestId('exercise-feedback-verdict')).toHaveText('Pending evaluation');
  expect(await exerciseAttempts(daemon)).toEqual([]);

  // Window one confirms one rating; repeated or conflicting confirmation cannot add credit.
  const beforeRating = await activeStep(daemon, sessionId);
  await first.getByTestId('exercise-rate-correct').click();
  await waitForStage(first, 'Finished');
  await pollAttemptCount(daemon, 1);
  const attempts = await exerciseAttempts(daemon);
  expect(attempts).toHaveLength(1);
  expect(attempts[0]).toMatchObject({
    mode: 'explain',
    outcome: 'correct',
    selfExplanation: [reasonOne, reasonTwo, reasonThree].join('\n'),
    sessionId,
    stepId: `${beforeRating.id}:0`,
    exercise: { ...pinOf(item), format: 'answer', assistance: 'none' },
  });

  // Idempotent replay of the same rating returns the completed step; a conflicting stale rating fails.
  const replay = await runExercise(daemon, {
    sessionId,
    operationId: nextOperationId(),
    kind: 'rate',
    stepId: beforeRating.id,
    revision: beforeRating.revision,
    outcome: 'correct',
  });
  expect(replay.step?.exercise?.stage).toBe('finished');
  await expectExerciseError(daemon, {
    sessionId,
    operationId: nextOperationId(),
    kind: 'rate',
    stepId: beforeRating.id,
    revision: beforeRating.revision,
    outcome: 'incorrect',
  });
  expect(await exerciseAttempts(daemon)).toHaveLength(1);

  await expect(secondCard.getByTestId('exercise-stage')).toHaveText('Finished');
  await expect(secondCard).not.toHaveText('Confirm correct');
  await expect(secondCard.getByTestId('exercise-rating')).toHaveText('Rated: correct');

  // The learning graph and plan inputs reflect the single confirmed attempt.
  const concept = await readGraphConcept(daemon, CONCEPT_ID);
  expect(concept).toMatchObject({
    attemptCount: 1,
    lastOutcome: 'correct',
    mastery: expect.not.stringMatching(/^unseen$/),
  });
  expect(concept.dueAt).toEqual(expect.any(String));

  expect(provider.chatRequests).toHaveLength(0);
  await observation.expectNoExternal(['http://localhost:4189'], daemon.endpoint);
  await expectNoExternalOrSecretLeaks(page, observation, daemon);
  await expectNoExternalOrSecretLeaks(second, secondObservation, daemon);
  await second.close();
});

test('submitted test review opens one answered item at a time and recovers between ratings', async ({
  page,
  daemon,
  provider,
}) => {
  const observation = observeNetwork(page);
  await prepareProvider(page, daemon, provider);
  await seedBaseConcept(daemon);

  // Four deterministic items: correct, pending evaluation, incorrect and an invalidated item.
  const first = await saveDraft(daemon, {
    conceptId: CONCEPT_ID,
    mode: 'explain',
    format: 'choice',
    prompt: 'First review item: which queue runs first?',
    options: ['Macrotask queue', 'Microtask queue'],
    key: [2],
    reference: 'Microtasks drain before macrotasks.',
  });
  const pending = await saveDraft(daemon, {
    conceptId: CONCEPT_ID,
    mode: 'explain',
    format: 'answer',
    prompt: 'Second review item: explain microtask precedence.',
    reference: 'Promise reactions run as microtasks before timer macrotasks.',
  });
  const third = await saveDraft(daemon, {
    conceptId: CONCEPT_ID,
    mode: 'explain',
    format: 'choice',
    prompt: 'Third review item: which callback waits longer?',
    options: ['Timer callback', 'Promise callback'],
    key: [1],
    reference: 'Timers wait for macrotask turns.',
  });
  const invalidatedConceptId = 'invalidated-review-concept';
  await seedConcept(daemon, {
    id: invalidatedConceptId,
    title: 'Invalidated review concept',
    description: 'Concept edited after answering.',
    topic: 'javascript',
  });
  const invalidated = await saveDraft(daemon, {
    conceptId: invalidatedConceptId,
    mode: 'explain',
    format: 'choice',
    prompt: 'Fourth review item: invalidated by a concept change.',
    options: ['Same stack', 'Queued reaction'],
    key: [2],
    reference: 'Queued reactions run after the stack clears.',
  });

  const sessionId = 's-test-review-recovery';
  const started = await startTest(daemon, sessionId, 4);
  const startActivity = requireExercise(started.step as StudyStep);
  expect(startActivity.items.map(itemPrompt)).toEqual([
    first.prompt,
    pending.prompt,
    third.prompt,
    invalidated.prompt,
  ]);
  const [firstItem, pendingItem, thirdItem, invalidatedItem] = startActivity.items;
  if (
    firstItem === undefined ||
    pendingItem === undefined ||
    thirdItem === undefined ||
    invalidatedItem === undefined
  ) {
    throw new Error('Expected four review items');
  }

  await page.setViewportSize({ width: 1280, height: 900 });
  let card = await openSeededSession(page, daemon, sessionId);
  await waitForStage(card, 'Answer');

  // Answer all four: correct, free text, incorrect and invalidated.
  await chooseSingle(page, firstItem, 2);
  await submitStructured(page);
  await waitForStage(card, 'Answer');
  await card.getByTestId('exercise-next').click();
  await expect(card.getByTestId('exercise-position')).toHaveText('Question 2 of 4');
  await submitText(page, 'Microtasks drain after the current stack clears.');
  await waitForStage(card, 'Answer');
  await card.getByTestId('exercise-next').click();
  await expect(card.getByTestId('exercise-position')).toHaveText('Question 3 of 4');
  await chooseSingle(page, thirdItem, 2);
  await submitStructured(page);
  await waitForStage(card, 'Answer');
  await card.getByTestId('exercise-next').click();
  await expect(card.getByTestId('exercise-position')).toHaveText('Question 4 of 4');
  await chooseSingle(page, invalidatedItem, 2);
  await submitStructured(page);
  await waitForStage(card, 'Answer');
  await expect(card.getByTestId('exercise-answered-count')).toHaveText('Answered 4 of 4');

  // Materially change the linked concept before submission: that item becomes stale/unavailable.
  await seedConcept(daemon, {
    id: invalidatedConceptId,
    title: 'Invalidated review concept',
    description: 'Concept edited after answering, changing its version.',
    topic: 'javascript',
  });
  expect(await exerciseAttempts(daemon)).toEqual([]);

  await card.getByTestId('exercise-submit-test').click();
  const submitDialog = page.getByRole('dialog', { name: 'Submit test?' });
  await expect(submitDialog).toContainText(
    'All 4 answers are submitted. You can review each answer before confirming a rating.',
  );
  await submitDialog.getByTestId('exercise-submit-confirm').click();
  await expect(submitDialog).toHaveCount(0);
  await waitForStage(card, 'Summary');
  await expect(card.getByTestId('exercise-summary-correct')).toHaveText('Correct: 1');
  await expect(card.getByTestId('exercise-summary-incorrect')).toHaveText('Incorrect: 1');
  await expect(card.getByTestId('exercise-summary-pending')).toHaveText('Pending evaluation: 1');
  await expect(card.getByTestId('exercise-summary-unavailable')).toHaveText(
    'Feedback unavailable: 1',
  );
  await expect(card.getByTestId('exercise-summary-unanswered')).toHaveText('Unanswered: 0');
  expect(await exerciseAttempts(daemon)).toEqual([]);

  await card.getByTestId('exercise-review').click();
  await waitForStage(card, 'Review');
  await expect(card.getByTestId('exercise-review-progress')).toHaveText('Review 1 of 4');

  // First item: rate correct, then verify idempotent replay and conflicting stale confirmation.
  const beforeFirstRating = await activeStep(daemon, sessionId);
  await expect(card.getByTestId('exercise-feedback-verdict')).toHaveText('Correct');
  await expect(card.getByTestId('exercise-feedback-reference')).toContainText('Microtasks');
  await expect(card.getByTestId('exercise-rate-correct')).toBeVisible();
  await card.getByTestId('exercise-rate-correct').click();
  await pollAttemptCount(daemon, 1);
  await expect(card.getByTestId('exercise-review-progress')).toHaveText('Review 2 of 4');
  const replayOk = await runExercise(daemon, {
    sessionId,
    operationId: nextOperationId(),
    kind: 'rate',
    stepId: beforeFirstRating.id,
    revision: beforeFirstRating.revision,
    outcome: 'correct',
  });
  expect(replayOk.step).toBeDefined();
  const staleConflict = await expectExerciseError(daemon, {
    sessionId,
    operationId: nextOperationId(),
    kind: 'rate',
    stepId: beforeFirstRating.id,
    revision: beforeFirstRating.revision,
    outcome: 'incorrect',
  });
  expect(staleConflict.code).toBe('conflict');
  expect(await exerciseAttempts(daemon)).toHaveLength(1);

  // Recover between the first and second rating: restart, reload and resume at item two.
  await daemon.restart();
  card = await reloadAndReconnect(page, daemon, sessionId);
  await waitForStage(card, 'Review');
  await expect(card.getByTestId('exercise-review-progress')).toHaveText('Review 2 of 4');
  await expect(card.getByTestId('exercise-feedback-verdict')).toHaveText('Pending evaluation');
  await expect(card.getByTestId('exercise-feedback-reference')).toContainText('microtasks');
  expect(await exerciseAttempts(daemon)).toHaveLength(1);
  await card.getByTestId('exercise-rate-partial').click();
  await pollAttemptCount(daemon, 2);
  await expect(card.getByTestId('exercise-review-progress')).toHaveText('Review 3 of 4');

  // Third item is answered incorrectly; dismissing grants nothing and advances.
  await expect(card.getByTestId('exercise-feedback-verdict')).toHaveText('Incorrect');
  await card.getByTestId('exercise-dismiss').click();
  await expect(card.getByTestId('exercise-review-progress')).toHaveText('Review 4 of 4');
  expect(await exerciseAttempts(daemon)).toHaveLength(2);

  // Fourth item is invalidated: visible as unavailable, confirmation refused, dismissal advances.
  await expect(card.getByTestId('exercise-feedback-verdict')).toHaveText('Feedback unavailable');
  await expect(card.getByTestId('exercise-feedback-reference')).toHaveCount(0);
  await card.getByTestId('exercise-rate-correct').click();
  await expect(
    studyCard(page).getByRole('alert').filter({ hasText: 'Exercise action failed' }),
  ).toBeVisible();
  expect(await exerciseAttempts(daemon)).toHaveLength(2);
  await card.getByTestId('exercise-dismiss').click();
  await waitForStage(card, 'Finished');
  expect(await exerciseAttempts(daemon)).toHaveLength(2);
  await expect(card.getByTestId('exercise-summary')).toBeVisible();
  await expect(card.getByTestId('exercise-summary-item-0')).toContainText('Rated: correct');
  await expect(card.getByTestId('exercise-summary-item-1')).toContainText('Rated: partial');
  await expect(card.getByTestId('exercise-summary-item-2')).toContainText('Dismissed');
  await expect(card.getByTestId('exercise-summary-item-3')).toContainText('Dismissed');
  await expect(card.getByTestId('exercise-rate-correct')).toHaveCount(0);
  await expect(card.getByTestId('exercise-review')).toHaveCount(0);
  expect(await maybeActiveStep(daemon, sessionId)).toBeUndefined();

  const attempts = await exerciseAttempts(daemon);
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).toMatchObject({
    mode: 'explain',
    outcome: 'correct',
    exercise: { ...pinOf(first), format: 'choice', assistance: 'none' },
  });
  expect(attempts[1]).toMatchObject({
    mode: 'explain',
    outcome: 'partial',
    exercise: { ...pinOf(pending), format: 'answer', assistance: 'none' },
  });

  expect(provider.chatRequests).toHaveLength(0);
  await expectNoExternalOrSecretLeaks(page, observation, daemon);
});

test('callback-order journey fades from scaffold through faulty reasoning to confirmed transfer and blind recall', async ({
  page,
  daemon,
  provider,
  clock,
}) => {
  const observation = observeNetwork(page);
  await prepareProvider(page, daemon, provider);
  await seedBaseConcept(daemon);

  const snippet = [
    'Predict the callback order.',
    '',
    '```js',
    'globalThis.__callbackOrderExecuted = true;',
    'console.log("start");',
    'Promise.resolve().then(() => console.log("microtask"));',
    'setTimeout(() => console.log("timer"), 0);',
    'console.log("end");',
    '```',
  ].join('\n');
  const worked =
    'Trace: synchronous logs run first, then the resolved promise reaction drains from the microtask queue, then the timer macrotask.';
  const scaffold = 'Name the queue that drains right after the current call stack clears.';
  const criteria =
    'Order: start, end, microtask, timer. Synchronous statements run before queued microtasks, which drain before macrotasks.';
  const reference = `${criteria}\nMisconception: parallel => The queues are sequential, not parallel threads.`;
  const faultyReason =
    'The callbacks run in parallel threads, so the order depends on scheduler timing.';
  const guided = await saveDraft(daemon, {
    conceptId: CONCEPT_ID,
    mode: 'code_reading',
    format: 'choice',
    prompt: snippet,
    options: [
      'start, end, microtask, timer',
      'start, end, timer, microtask',
      'start, microtask, end, timer',
    ],
    key: [1],
    reference,
    reasoning: ['Why does the microtask run before the timer?'],
    hint: 'Track the call stack before any queued callback.',
    worked,
    scaffold,
  });
  const changedConditions = await saveDraft(daemon, {
    conceptId: CONCEPT_ID,
    mode: 'code_reading',
    format: 'choice',
    prompt: 'A timer is registered first, then two promise reactions. What is the logged order?',
    options: [
      'timer, first microtask, second microtask',
      'first microtask, second microtask, timer',
      'first microtask, timer, second microtask',
    ],
    key: [2],
    reference:
      'The synchronous registration finishes first; queued microtasks run in registration order before the timer macrotask.',
    reasoning: ['Why does registration order not lift the timer above microtasks?'],
  });
  const blindRecall = await saveDraft(daemon, {
    conceptId: CONCEPT_ID,
    mode: 'recall',
    format: 'choice',
    prompt: 'Without notes: which runs immediately after the synchronous stack clears?',
    options: ['Timer macrotask', 'Promise microtask', 'Render callback'],
    key: [2],
    reference: 'Microtasks drain immediately after the synchronous stack clears.',
  });

  const sessionId = 's-callback-order-journey';
  await startPractice(daemon, sessionId, pinOf(guided), { guided: true });

  await page.setViewportSize({ width: 1280, height: 900 });
  let card = await openSeededSession(page, daemon, sessionId);
  await waitForStage(card, 'Worked example');
  await expect(card.getByTestId('exercise-kind')).toHaveText('Practice');
  await expect(card.getByTestId('exercise-help')).toContainText(worked);
  await expect(card.locator('script, iframe, object, embed')).toHaveCount(0);
  await expect(card.getByText(/globalThis\.__callbackOrderExecuted = true;/).first()).toBeVisible();
  expect(
    await page.evaluate(() => Reflect.get(globalThis, '__callbackOrderExecuted')),
  ).toBeUndefined();
  await expect(page.getByTestId('study-question-toggle')).toHaveCount(0);

  await card.getByTestId('exercise-guide').click();
  await waitForStage(card, 'Scaffold');
  await expect(card.getByTestId('exercise-help')).toContainText(scaffold);
  await submitText(page, 'Microtask queue');
  await expect(card.getByTestId('exercise-notice')).toContainText(SCAFFOLD_SAVED_NOTICE);
  await card.getByTestId('exercise-independent').click();
  await waitForStage(card, 'Answer');

  const guidedItem = requireItem(await activeStep(daemon, sessionId));
  await chooseSingle(page, guidedItem, 1);
  await expect(
    card.getByRole('radio', { name: 'start, end, microtask, timer', exact: true }),
  ).toHaveAttribute('aria-checked', 'true');
  await expect(card.getByTestId('exercise-feedback')).toHaveCount(0);
  await expect(card.getByText(criteria, { exact: false })).toHaveCount(0);
  await submitStructured(page);
  await waitForStage(card, 'Reasoning');
  await expect(card.getByTestId('exercise-reasoning-progress')).toHaveText('Part 1 of 1');
  await expect(card.getByTestId('exercise-feedback')).toHaveCount(0);
  await submitText(page, faultyReason);
  await waitForStage(card, 'Feedback');

  // Correct prediction with faulty reasoning: show the difference and never auto-award mastery.
  await expect(card.getByTestId('exercise-feedback-verdict')).toHaveText('Correct');
  await expect(card.getByTestId('exercise-feedback-detail')).toContainText('misconception');
  await expect(card.getByTestId('exercise-feedback-detail')).toContainText(
    'The queues are sequential, not parallel threads.',
  );
  await expect(card.getByTestId('exercise-feedback-reference')).toContainText(
    'start, end, microtask, timer',
  );
  await expect(card.getByTestId('exercise-feedback-reference')).not.toContainText('Misconception');
  await expect(card.getByTestId('exercise-answer')).toContainText('start, end, microtask, timer');
  await expect(card.getByTestId('exercise-reasoning-1')).toContainText(faultyReason);
  await expect(page.getByRole('button', { name: 'Confirm partial', exact: true })).toBeVisible();
  expect(await exerciseAttempts(daemon)).toEqual([]);

  // Targeted feedback is followed by a changed-condition transfer problem without executing code.
  await card.getByTestId('exercise-transfer').click();
  await expect(card.getByText(changedConditions.prompt, { exact: false })).toBeVisible();
  await expect(card.getByTestId('exercise-stage')).toHaveText('Answer');
  await expect(card.getByTestId('exercise-previous-work')).toContainText('Previous work (1)');
  await expect(card.getByTestId('exercise-assistance')).toHaveText('Assistance: none');
  await expect(card.getByTestId('exercise-scaffold-answer')).toHaveCount(0);
  const transferItem = requireItem(await activeStep(daemon, sessionId));
  expect(transferItem.questionId).toBe(changedConditions.questionId);
  await expect(card.getByTestId('exercise-reasoning-progress')).toHaveCount(0);
  await chooseSingle(page, transferItem, 2);
  await submitStructured(page);
  await waitForStage(card, 'Reasoning');
  await submitText(
    page,
    'The stack finishes first; queued microtasks drain in order before the timer macrotask.',
  );
  await waitForStage(card, 'Feedback');
  await expect(card.getByTestId('exercise-feedback-verdict')).toHaveText('Correct');
  await expect(card.getByTestId('exercise-feedback-reference')).toContainText('before the timer');
  expect(await exerciseAttempts(daemon)).toEqual([]);
  await card.getByTestId('exercise-rate-correct').click();
  await waitForStage(card, 'Finished');
  await pollAttemptCount(daemon, 1);
  expect((await exerciseAttempts(daemon))[0]).toMatchObject({
    mode: 'code_reading',
    outcome: 'correct',
    exercise: { ...pinOf(changedConditions), format: 'choice', assistance: 'none' },
  });
  expect(
    await page.evaluate(() => Reflect.get(globalThis, '__callbackOrderExecuted')),
  ).toBeUndefined();

  // Later blind recall in the same conversation is unaided, still inert and records one attempt.
  const graph = await readGraphConcept(daemon, CONCEPT_ID);
  const dueAt = graph.dueAt;
  if (typeof dueAt !== 'string') throw new Error('Expected a scheduled concept due date');
  const dueAtMs = new Date(dueAt).getTime();
  if (!Number.isFinite(dueAtMs)) throw new Error('Concept due date was invalid');
  await clock.setOffset(dueAtMs - Date.now() + 5_000);
  await runExercise(daemon, {
    sessionId,
    operationId: nextOperationId(),
    kind: 'start',
    conceptId: CONCEPT_ID,
    mode: 'recall',
    guided: false,
  });
  card = await reloadAndReconnect(page, daemon, sessionId);
  await expect(card).toBeVisible();
  await expect(card.getByTestId('exercise-item-mode')).toHaveText('Recall');
  await waitForStage(card, 'Answer');
  await expect(card.getByTestId('exercise-help')).toHaveCount(0);
  await expect(card.getByTestId('exercise-independent')).toHaveCount(0);
  await expect(card.getByTestId('exercise-scaffold-hint')).toHaveCount(0);
  await expect(card.getByText(blindRecall.prompt, { exact: false })).toBeVisible();
  const recallItem = requireItem(await activeStep(daemon, sessionId));
  expect(recallItem.questionId).toBe(blindRecall.questionId);
  await chooseSingle(page, recallItem, 2);
  await submitStructured(page);
  await waitForStage(card, 'Reasoning');
  await expect(card.getByTestId('exercise-reasoning-progress')).toHaveText('Part 1 of 1');
  await submitText(page, 'The microtask queue drains before the timer macrotask.');
  await waitForStage(card, 'Feedback');
  await expect(card.getByTestId('exercise-feedback-verdict')).toHaveText('Correct');
  await expect(card.getByTestId('exercise-answer')).toContainText('Promise microtask');
  await card.getByTestId('exercise-rate-correct').click();
  await waitForStage(card, 'Finished');
  await pollAttemptCount(daemon, 2);
  expect((await exerciseAttempts(daemon))[1]).toMatchObject({
    mode: 'recall',
    outcome: 'correct',
    exercise: { ...pinOf(blindRecall), format: 'choice', assistance: 'none' },
  });

  expect(provider.chatRequests).toHaveLength(0);
  await expectNoExternalOrSecretLeaks(page, observation, daemon);
});

test.describe('compact touch adaptive exercises', () => {
  test.use({ viewport: { width: 420, height: 760 }, hasTouch: true });

  test('mixed compact test keeps touch targets, keyboard selection, inert code and review controls', async ({
    page,
    daemon,
    provider,
  }) => {
    const observation = observeNetwork(page);
    await prepareProvider(page, daemon, provider);
    await seedBaseConcept(daemon);

    const choice = await saveDraft(daemon, {
      conceptId: CONCEPT_ID,
      mode: 'explain',
      format: 'choice',
      prompt: 'Compact choice: which callback runs before a timer?',
      options: ['Timer callback', 'Promise callback', 'Paint callback'],
      key: [2],
      reference: 'Promise callbacks run as microtasks before timers.',
    });
    const multi = await saveDraft(daemon, {
      conceptId: CONCEPT_ID,
      mode: 'explain',
      format: 'multiChoice',
      prompt: 'Compact multiple selection: choose promise continuations.',
      options: ['Promise.then handler', 'Synchronous log', 'Microtask queue entry'],
      key: [1, 3],
      reference: 'Promise reactions and microtask queue entries are asynchronous continuations.',
    });
    const orderingKey = [1, 3, 2];
    const ordering = await saveDraft(daemon, {
      conceptId: CONCEPT_ID,
      mode: 'explain',
      format: 'ordering',
      prompt: 'Compact ordering: arrange the logged sequence.',
      options: ['Log start', 'Log microtask', 'Log end'],
      key: orderingKey,
      reference: 'start, end, microtask.',
    });
    const longLine = `console.log("compact ${'y'.repeat(180)}");`;
    const codePrompt = [
      'Compact code prediction.',
      '',
      '```js',
      'globalThis.__compactExerciseExecuted = true;',
      'console.log("<img src=x onerror=alert(1)>");',
      longLine,
      '```',
    ].join('\n');
    const code = await saveDraft(daemon, {
      conceptId: CONCEPT_ID,
      mode: 'code_reading',
      format: 'answer',
      prompt: codePrompt,
      reference: 'Inert snippets stay text and never execute.',
      reasoning: ['What does a fenced snippet remain?'],
    });

    const sessionId = 's-compact-mixed-test';
    const started = await startTest(daemon, sessionId, 4, CONCEPT_ID);
    const startActivity = requireExercise(started.step as StudyStep);
    expect(startActivity.items.map(itemPrompt)).toEqual([
      choice.prompt,
      multi.prompt,
      ordering.prompt,
      code.prompt,
    ]);
    const orderingItem = startActivity.items[2];
    if (orderingItem === undefined) throw new Error('Expected a compact ordering item');

    await page.emulateMedia({ colorScheme: 'light' });
    const card = await openSeededSession(page, daemon, sessionId);
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    await waitForStage(card, 'Answer');
    await expectNoHorizontalScroll(page);
    await expect(card.getByTestId('exercise-position')).toHaveText('Question 1 of 4');
    await expect(card.getByTestId('exercise-answered-count')).toHaveText('Answered 0 of 4');

    // Choice: touch sizing, roving keyboard selection and local clarification.
    const radios = card.getByRole('radio');
    expect(await radios.count()).toBe(3);
    await expectTouchControl(radios.first());
    await tabTo(page, radios.first(), 160);
    await page.keyboard.press('ArrowDown');
    const promiseRadio = card.getByRole('radio', { name: 'Promise callback', exact: true });
    await expect(promiseRadio).toBeFocused();
    await expect(promiseRadio).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Home');
    await expect(card.getByRole('radio', { name: 'Timer callback', exact: true })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await promiseRadio.click();
    await expect(promiseRadio).toHaveAttribute('aria-checked', 'true');
    await expectTouchControl(page.getByTestId('study-question-toggle'));
    await expectTouchControl(sendAnswerButton(page));
    await submitStructured(page);
    await waitForStage(card, 'Answer');

    // Multiple selection: checkbox sizing, Space toggles and accessible names.
    await card.getByTestId('exercise-next').click();
    await expect(card.getByTestId('exercise-position')).toHaveText('Question 2 of 4');
    const checkboxes = card.getByRole('checkbox');
    expect(await checkboxes.count()).toBe(3);
    await expectTouchControl(checkboxes.first());
    const firstCheckbox = card.getByRole('checkbox', { name: 'Promise.then handler', exact: true });
    await tabTo(page, firstCheckbox, 160);
    await page.keyboard.press('Space');
    await expect(firstCheckbox).toHaveAttribute('aria-checked', 'true');
    const thirdCheckbox = card.getByRole('checkbox', {
      name: 'Microtask queue entry',
      exact: true,
    });
    await thirdCheckbox.click();
    await expect(thirdCheckbox).toHaveAttribute('aria-checked', 'true');
    await expectNoHorizontalScroll(page);
    await submitStructured(page);
    await waitForStage(card, 'Answer');

    // Ordering: labeled move buttons, touch sizing and accessible widget name.
    await card.getByTestId('exercise-next').click();
    await expect(card.getByTestId('exercise-position')).toHaveText('Question 3 of 4');
    const orderingBlock = responseBlockOf(orderingItem);
    if (orderingBlock.kind !== 'ordering') throw new Error('Expected ordering block');
    const widget = card.getByTestId(`learning-widget-${orderingBlock.id}`);
    await expect(widget).toHaveAccessibleName('Order the items');
    await expectTouchControl(
      widget.getByRole('button', { name: 'Move Log start up', exact: true }),
    );
    await expectTouchControl(
      widget.getByRole('button', { name: 'Move Log end down', exact: true }),
    );
    await arrangeOrdering(page, orderingItem, orderingKey);
    await expect(sendAnswerButton(page)).toBeEnabled();
    await expectNoHorizontalScroll(page);
    await submitStructured(page);
    await waitForStage(card, 'Answer');

    // Inert code prediction stays inside a scrollable code block with no page overflow.
    await card.getByTestId('exercise-next').click();
    await expect(card.getByTestId('exercise-position')).toHaveText('Question 4 of 4');
    await expect(
      card.getByText(/globalThis\.__compactExerciseExecuted = true;/).first(),
    ).toBeVisible();
    await expect(card.getByText(/compact y{30}/).first()).toBeVisible();
    await expect(card.getByText(/<img src=x onerror=alert\(1\)>/).first()).toBeVisible();
    await expect(card.locator('script, iframe, object, embed, img')).toHaveCount(0);
    await expectNoHorizontalScroll(page);
    await expectTouchInput(answerField(page));
    await expectTouchControl(sendAnswerButton(page));
    await submitText(page, 'The snippet is displayed as inert text and never runs.');
    await waitForStage(card, 'Reasoning');
    await submitText(page, 'It remains text inside a fenced code block.');
    await waitForStage(card, 'Answer');
    await expect(card.getByTestId('exercise-answered-count')).toHaveText('Answered 4 of 4');

    // Submit and review in compact touch: buttons stay reachable and keyboard confirmation works.
    await expectTouchControl(card.getByTestId('exercise-submit-test'));
    await card.getByTestId('exercise-submit-test').click();
    const submitDialog = page.getByRole('dialog', { name: 'Submit test?' });
    await expect(submitDialog).toContainText(
      'All 4 answers are submitted. You can review each answer before confirming a rating.',
    );
    await expectTouchControl(submitDialog.getByTestId('exercise-submit-confirm'));
    await submitDialog.getByTestId('exercise-submit-confirm').click();
    await expect(submitDialog).toHaveCount(0);
    await waitForStage(card, 'Summary');
    await expect(card.getByTestId('exercise-summary-correct')).toHaveText('Correct: 3');
    await expect(card.getByTestId('exercise-summary-pending')).toHaveText('Pending evaluation: 1');
    await expectTouchControl(card.getByTestId('exercise-review'));
    await card.getByTestId('exercise-review').click();
    await waitForStage(card, 'Review');

    const reviewProgress = card.getByTestId('exercise-review-progress');
    await expect(reviewProgress).toHaveText('Review 1 of 4');
    await expectTouchControl(card.getByTestId('exercise-rate-correct'));
    await expectTouchControl(card.getByTestId('exercise-dismiss'));
    // Keyboard confirmation on the first item.
    const firstConfirm = card.getByTestId('exercise-rate-correct');
    await tabTo(page, firstConfirm, 200);
    await page.keyboard.press('Enter');
    await expect(reviewProgress).toHaveText('Review 2 of 4');
    await card.getByTestId('exercise-rate-correct').click();
    await expect(reviewProgress).toHaveText('Review 3 of 4');
    await card.getByTestId('exercise-rate-correct').click();
    await expect(reviewProgress).toHaveText('Review 4 of 4');
    await expect(card.getByTestId('exercise-feedback-verdict')).toHaveText('Pending evaluation');
    await card.getByTestId('exercise-rate-partial').click();
    await waitForStage(card, 'Finished');
    await expect(card.getByTestId('exercise-summary')).toBeVisible();
    await expect(card.getByTestId('exercise-summary-item-3')).toContainText('Rated: partial');
    await expect(card.getByTestId('exercise-rate-correct')).toHaveCount(0);
    await expectNoHorizontalScroll(page);
    await expect.poll(async () => (await exerciseAttempts(daemon)).length).toBe(4);
    const attempts = await exerciseAttempts(daemon);
    expect(attempts[3]).toMatchObject({
      mode: 'code_reading',
      outcome: 'partial',
      exercise: { ...pinOf(code), format: 'answer', assistance: 'none' },
    });
    expect(provider.chatRequests).toHaveLength(0);
    await expectNoExternalOrSecretLeaks(page, observation, daemon);
  });

  test('compact guided practice fades through scaffold and reveal with touch composer controls', async ({
    page,
    daemon,
    provider,
  }) => {
    const observation = observeNetwork(page);
    await prepareProvider(page, daemon, provider);
    await seedBaseConcept(daemon);

    const worked = 'Worked trace: synchronous logs finish before queued microtasks.';
    const scaffold = 'Fill in which queue drains after the stack.';
    const reference = 'Microtasks drain after the synchronous stack clears and before timers.';
    const item = await saveDraft(daemon, {
      conceptId: CONCEPT_ID,
      mode: 'explain',
      format: 'answer',
      prompt: 'Compact guided: explain the callback order.',
      reference,
      worked,
      scaffold,
    });
    const sessionId = 's-compact-guided';
    await startPractice(daemon, sessionId, pinOf(item), { guided: true });
    await page.emulateMedia({ colorScheme: 'light' });
    const card = await openSeededSession(page, daemon, sessionId);
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    await waitForStage(card, 'Worked example');
    await expectNoHorizontalScroll(page);
    await expect(card.getByTestId('exercise-help')).toContainText(worked);
    await expectTouchControl(card.getByTestId('exercise-guide'));
    await expectTouchControl(card.getByTestId('exercise-independent'));
    await tabTo(page, card.getByTestId('exercise-guide'), 160);
    await page.keyboard.press('Enter');
    await waitForStage(card, 'Scaffold');
    await expect(card.getByTestId('exercise-help')).toContainText(scaffold);
    await expectNoHorizontalScroll(page);
    await expectTouchInput(answerField(page));
    await expectTouchControl(sendAnswerButton(page));
    await submitText(page, 'Microtask queue');
    await expect(card.getByTestId('exercise-stage')).toHaveText('Scaffold');
    await expect(card.getByTestId('exercise-notice')).toContainText(SCAFFOLD_SAVED_NOTICE);
    await expect(card.getByTestId('exercise-scaffold-answer')).toContainText('Microtask queue');
    await expectTouchControl(card.getByTestId('exercise-independent'));
    await card.getByTestId('exercise-independent').click();
    await waitForStage(card, 'Answer');
    await expectTouchControl(card.getByTestId('exercise-reveal'));
    await card.getByTestId('exercise-reveal').click();
    await expect(card.getByTestId('exercise-help')).toContainText(reference);
    await expect(card.getByTestId('exercise-assistance')).toHaveText('Assistance: revealed');
    await expectNoHorizontalScroll(page);
    await expectTouchInput(answerField(page));
    await submitText(page, 'Synchronous code finishes before microtasks, then timers run.');
    await waitForStage(card, 'Feedback');
    await expectNoHorizontalScroll(page);
    await expect(card.getByTestId('exercise-feedback-verdict')).toHaveText('Pending evaluation');
    await expect(card.getByTestId('exercise-feedback-reference')).toContainText('Microtasks');
    await expectTouchControl(card.getByTestId('exercise-rate-partial'));
    await card.getByTestId('exercise-rate-partial').click();
    await waitForStage(card, 'Finished');
    await expect.poll(async () => (await exerciseAttempts(daemon)).length).toBe(1);
    expect((await exerciseAttempts(daemon))[0]).toMatchObject({
      mode: 'explain',
      outcome: 'partial',
      exercise: { ...pinOf(item), format: 'answer', assistance: 'revealed' },
    });
    expect(provider.chatRequests).toHaveLength(0);
    await expectNoExternalOrSecretLeaks(page, observation, daemon);
  });
});
