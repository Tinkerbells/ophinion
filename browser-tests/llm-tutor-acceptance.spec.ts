// Agent-led tutor acceptance against a real local daemon and deterministic loopback provider.
// Covers goal-to-program review, tutor diagnosis, help, paid answer feedback, correction,
// restart, due review, compact/short layouts and provider-free fallbacks. No external calls.

import { expect, test as base, type Locator, type Page } from '@playwright/test';
import { TUTOR_RESPONSE_TEXT } from '../packages/protocol/src/llm/descriptor';
import {
  configureHttpProvider,
  connectLlm,
  createDaemonClock,
  daemonSettingsRequest,
  expectNoLeaks,
  expectNoLeaksInDaemonLog,
  FAKE_PROVIDER_SECRET,
  FakeProviderServer,
  grantLocalChat,
  openModels,
  routeLlmWire,
  startIsolatedDaemon,
  startPluginFreeDaemon,
  type DaemonClock,
  type DaemonHandle,
  type FakeProviderChatRequest,
  type FakeProviderResponse,
  type FakeProviderToolCall,
} from './llm-fixtures';
import {
  openDestination,
  reconnectChat,
  sendMessage,
  transcriptMessage,
  waitForSessionRoute,
} from './llm-helpers';
import {
  answerField,
  chooseAssessment,
  chooseIntent,
  confirmOutcomeButton,
  controlHeight,
  controlWidth,
  createFirstConcept,
  expectNoHorizontalScroll,
  sendAnswerButton,
  startStudy,
  studyActionButton,
  submitForFeedbackButton,
  tabTo,
} from './practice-helpers';
import { observeNetwork, readAttempts, readDaemonLog, readJournal } from './practice-fixtures';
import {
  LEARNING_DAY_MS,
  LEARNING_INTERVAL_DAYS,
  LEARNING_MASTERED_STAGE,
} from '../packages/protocol/src/learning/descriptor';

const GOAL = 'Prepare for a JavaScript interview in two weeks; asynchronous code is my weak spot.';
const SYNC_TITLE = 'Synchronous JavaScript execution';
const SYNC_REFERENCE =
  'Each JavaScript agent has one call stack; synchronous frames run to completion before any queued task starts.';
const ASYNC_TITLE = 'Promise microtask scheduling';
const ASYNC_REFERENCE =
  'Promise reactions run as microtasks after the current stack clears and before the next macrotask.';
const TUTOR_MODEL_ID = 'http-tutor/alpha';
const BASELINE_TWO_TURN_REQUESTS = 4;
const DIAGNOSTIC_REQUEST = 'Ask me one diagnostic question about Synchronous JavaScript execution.';
const DIAG_QUESTION =
  'In what order do a promise reaction and a following timer run after the stack clears?';
const DIAG_DRAFT = 'A draft answer that must stay private while I ask for help.';
const DIAG_ANSWER =
  'Promise reactions drain as microtasks before the next timer macrotask after the synchronous stack clears.';
const SYNC_ANSWER =
  'Synchronous frames run to completion on one call stack before the event loop runs the next task.';
const HINT_REQUEST = 'Give me a hint without submitting my draft.';
const HINT_TEXT = 'Track which queue runs after the current stack clears and before timers.';
const ASSESSMENT_RATIONALE =
  'The answer correctly places promise reactions before the next timer macrotask.';
const REVISION_DRAFT = 'Keep this revised answer draft when the tutor fails.';
const MANUAL_ANSWER =
  'Synchronous frames run to completion on one call stack before the event loop runs the next task.';
const REVIEW_ANSWER =
  'Synchronous functions finish on the call stack before the event loop can run the next timer.';
const SHORT_ANSWER = 'Promise reactions run before the next timer after the stack clears.';
const PLUGIN_FREE_TITLE = 'Explain conditional probability with two events';
const PLUGIN_FREE_REFERENCE = 'P(A|B) = P(A and B) / P(B) when P(B) > 0.';
const PLUGIN_FREE_ANSWER =
  'Conditioning restricts the sample space to B and rescales probabilities.';
const CONTEXT_MARKER = 'Phase-safe tutoring context (JSON):';
const PROGRAM_DOCUMENT = {
  schemaVersion: 1,
  program: 'javascript-interview',
  concepts: [
    {
      id: 'sync-execution',
      title: SYNC_TITLE,
      description: SYNC_REFERENCE,
      topic: 'javascript',
      prerequisites: [],
    },
    {
      id: 'promise-microtasks',
      title: ASYNC_TITLE,
      description: ASYNC_REFERENCE,
      topic: 'javascript',
      prerequisites: ['sync-execution'],
    },
  ],
};

const test = base.extend<{
  clock: DaemonClock;
  daemon: DaemonHandle;
  provider: FakeProviderServer;
}>({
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
  // eslint-disable-next-line no-empty-pattern
  provider: async ({}, use) => {
    const provider = await new FakeProviderServer().start();
    try {
      await use(provider);
    } finally {
      await provider.close();
    }
  },
});

interface PendingToolCall {
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

interface RecordedToolCall extends PendingToolCall {
  readonly requestIndex: number;
}

interface AssessmentPlan {
  readonly outcome: 'correct' | 'partial' | 'incorrect';
  readonly rationale: string;
  readonly misconception?: string;
}

interface TutorProviderController {
  arm(call: PendingToolCall): void;
  respondWithAssessment(plan: AssessmentPlan): void;
  failNext(status?: number): void;
  readonly calls: readonly RecordedToolCall[];
}

interface StepSummary {
  readonly id: string;
  readonly revision: number;
  readonly phase?: string;
  readonly mode?: string;
  readonly reason?: string;
  readonly prompt?: string;
  readonly conceptId?: string;
  readonly answer?: string;
  readonly outcome?: string;
  readonly tutorRequest?: {
    readonly messageId: string;
    readonly callId: string;
    readonly modelId: string;
  };
}

interface PreparedTutorContext {
  readonly intent?: unknown;
  readonly activeStep?: {
    readonly id?: unknown;
    readonly revision?: unknown;
    readonly answer?: unknown;
    readonly phase?: unknown;
    readonly mode?: unknown;
    readonly prompt?: unknown;
    readonly tutorRequest?: unknown;
  } | null;
}

function isProgramGenerationPrompt(request: FakeProviderChatRequest): boolean {
  return request.messages.some(
    (message) =>
      message.role === 'system' &&
      message.content.includes('You author Ophinion learning program documents'),
  );
}

function preparedTutorContext(request: FakeProviderChatRequest): PreparedTutorContext | null {
  for (const message of request.messages) {
    if (message.role !== 'system' || !message.content.includes(CONTEXT_MARKER)) continue;
    const raw = message.content.slice(
      message.content.indexOf(CONTEXT_MARKER) + CONTEXT_MARKER.length,
    );
    try {
      return JSON.parse(raw.trim()) as PreparedTutorContext;
    } catch {
      return null;
    }
  }
  return null;
}

function wireToolName(request: FakeProviderChatRequest, sourceName: string): string | null {
  const alias = `core_${sourceName.replace(/[^A-Za-z0-9_-]/g, '_')}`;
  const exact = request.tools.find((tool) => tool.name === alias);
  if (exact !== undefined) return exact.name;
  const suffix = alias.replace(/^core_/, '');
  const fallback = request.tools.find((tool) => tool.name.endsWith(suffix));
  return fallback?.name ?? null;
}

function wireToolCall(
  request: FakeProviderChatRequest,
  call: PendingToolCall,
): FakeProviderToolCall | null {
  const wire = wireToolName(request, call.name);
  if (wire === null) return null;
  return {
    id: `call_${request.index}_0`,
    name: wire,
    arguments: call.arguments,
  };
}

function assessmentToolCall(
  context: PreparedTutorContext,
  plan: AssessmentPlan,
): PendingToolCall | null {
  const active = context.activeStep;
  const stepId = typeof active?.id === 'string' ? active.id : null;
  const revision = typeof active?.revision === 'number' ? active.revision : null;
  if (stepId === null || revision === null) return null;
  return {
    name: 'learning.propose_assessment',
    arguments: {
      stepId,
      revision,
      outcome: plan.outcome,
      rationale: plan.rationale,
      ...(plan.misconception === undefined ? {} : { misconception: plan.misconception }),
    },
  };
}

function plannedToolResponse(
  request: FakeProviderChatRequest,
  call: PendingToolCall,
  calls: RecordedToolCall[],
  missing: string,
): FakeProviderResponse {
  const wire = wireToolCall(request, call);
  if (wire === null) return { text: missing };
  calls.push({ requestIndex: request.index, ...call });
  return { toolCalls: [wire] };
}

function createTutorProviderController(provider: FakeProviderServer): TutorProviderController {
  const queued: PendingToolCall[] = [];
  const calls: RecordedToolCall[] = [];
  let assessment: AssessmentPlan | null = null;
  let nextFailure: number | null = null;

  provider.responsePlan = (request) => {
    if (isProgramGenerationPrompt(request)) {
      return { text: JSON.stringify(PROGRAM_DOCUMENT) };
    }
    if (nextFailure !== null) {
      const status = nextFailure;
      nextFailure = null;
      return { status };
    }
    const context = preparedTutorContext(request);
    if (context?.intent === 'response') {
      const call = assessment === null ? null : assessmentToolCall(context, assessment);
      if (call === null) return { text: 'Tutor feedback.' };
      return plannedToolResponse(request, call, calls, 'Tutor assessment tool is unavailable.');
    }
    const next = queued.shift();
    if (next === undefined) return { text: 'Tutor reply.' };
    return plannedToolResponse(request, next, calls, `Tutor tool ${next.name} is unavailable.`);
  };

  return {
    arm(call) {
      queued.push(call);
    },
    respondWithAssessment(plan) {
      assessment = plan;
    },
    failNext(status = 500) {
      nextFailure = status;
    },
    calls,
  };
}

function studyCardByTitle(page: Page, title: string): Locator {
  return page
    .getByRole('article')
    .filter({ has: page.getByRole('heading', { name: title, exact: true }) })
    .last();
}

async function activeStep(daemon: DaemonHandle, sessionId: string): Promise<StepSummary> {
  const response = await daemonSettingsRequest(daemon, 'getActiveStudyStep', { sessionId });
  if (response.error !== undefined && response.error !== null) {
    throw new Error(`getActiveStudyStep failed: ${JSON.stringify(response.error)}`);
  }
  const result = response.result as { step?: StepSummary } | undefined;
  if (result?.step === undefined) throw new Error('No active study step');
  return result.step;
}

async function setTutorConsentInModels(page: Page, enabled: boolean): Promise<void> {
  if (!new URL(page.url()).pathname.endsWith('/settings/models')) {
    await openDestination(page, 'Models');
  }
  await expect(page.getByRole('heading', { name: 'AI tutor', exact: true }).first()).toBeVisible();
  const toggle = page.getByRole('switch', {
    name: 'Allow tutor tools for Alpha Model',
    exact: true,
  });
  await expect(toggle).toBeVisible();
  const checked = (await toggle.getAttribute('aria-checked')) === 'true';
  if (checked !== enabled) await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', String(enabled));
}

async function setupTutorWorkspace(
  page: Page,
  daemon: DaemonHandle,
  provider: FakeProviderServer,
  options: {
    readonly tutorEnabled?: boolean;
    readonly viewport?: { readonly width: number; readonly height: number };
  } = {},
): Promise<void> {
  provider.requiredAuthorization = `Bearer ${FAKE_PROVIDER_SECRET}`;
  await configureHttpProvider(daemon, {
    id: 'http-tutor',
    label: 'Fake Tutor',
    baseUrl: provider.baseUrl,
    model: 'alpha',
    apiKey: FAKE_PROVIDER_SECRET,
    timeoutMs: 15_000,
    toolsEnabled: true,
  });
  await grantLocalChat(daemon);
  await page.setViewportSize(options.viewport ?? { width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: 'light' });
  await openModels(page);
  await connectLlm(page, daemon.endpoint, daemon.token);
  await expect(page.getByRole('heading', { name: 'AI tutor', exact: true }).first()).toBeVisible();
  await setTutorConsentInModels(page, options.tutorEnabled ?? true);
  await openDestination(page, 'Session workspace');
  await expect(page.getByRole('heading', { name: 'Session workspace', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Model: Alpha Model', exact: true })).toBeVisible();
}

async function proposeProgramOffer(
  page: Page,
  script: TutorProviderController,
): Promise<{ sessionId: string; sessionUrl: string }> {
  const homeUrl = page.url();
  script.arm({
    name: 'learning.present',
    arguments: { mode: 'program', goal: GOAL },
  });
  await sendMessage(page, GOAL);
  const sessionId = await waitForSessionRoute(page, homeUrl);
  const sessionUrl = page.url();
  const offer = page.getByRole('article', { name: 'Program offer', exact: true }).last();
  await expect(offer).toBeVisible();
  await expect(
    offer.getByRole('heading', { name: 'Draft a learning program', exact: true }),
  ).toBeVisible();
  await expect(offer.getByText('Program offer', { exact: true })).toBeVisible();
  await expect(offer.getByText(GOAL, { exact: false })).toBeVisible();
  await expect(
    offer.getByText('Generating a program changes nothing until you apply the reviewed result.', {
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.getByText('Tutor on', { exact: true })).toHaveCount(0);
  return { sessionId, sessionUrl };
}

async function generateAndApplyProgram(
  page: Page,
  options: { readonly viaKeyboard?: boolean } = {},
): Promise<void> {
  const offer = page.getByRole('article', { name: 'Program offer', exact: true }).last();
  const generate = offer.getByRole('button', { name: 'Generate program', exact: true });
  await expect(generate).toBeVisible();
  if (options.viaKeyboard === true) {
    await tabTo(page, generate, 120);
    await page.keyboard.press('Enter');
  } else {
    await generate.click();
  }
  await expect(
    page.getByRole('article', { name: /^Program (generation|review|applied)$/ }).last(),
  ).toBeVisible();
  const review = page.getByRole('article', { name: 'Program review' }).last();
  await expect(review).toBeVisible({ timeout: 30_000 });
  await expect(review.getByRole('heading', { name: 'Review program', exact: true })).toBeVisible();
  await expect(review.getByText('Ready for review', { exact: true })).toBeVisible();
  await expect(review.getByText('Program summary', { exact: true })).toBeVisible();
  await expect(review.getByText('Topics and prerequisites', { exact: true })).toBeVisible();
  await expect(review.getByText('Changes to apply', { exact: true })).toBeVisible();
  await expect(review.getByText(SYNC_TITLE, { exact: true })).toBeVisible();
  await expect(review.getByText(ASYNC_TITLE, { exact: true })).toBeVisible();
  const apply = review.getByRole('button', { name: 'Apply program', exact: true });
  await expect(apply).toBeEnabled();
  if (options.viaKeyboard === true) {
    await tabTo(page, apply, 120);
    await page.keyboard.press('Enter');
  } else {
    await apply.click();
  }
  const applied = page.getByRole('article', { name: 'Program applied' }).last();
  await expect(applied).toBeVisible({ timeout: 20_000 });
  await expect(
    applied.getByRole('heading', { name: 'Program applied', exact: true }),
  ).toBeVisible();
  await expect(applied.getByText('Applied', { exact: true })).toBeVisible();
  await expect(applied.getByRole('button', { name: 'Start learning', exact: true })).toBeVisible();
  await expect(applied.getByRole('button', { name: 'Check my level', exact: true })).toBeVisible();
}

function logEntries(log: string): Record<string, unknown>[] {
  return log
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function attemptRecordedAt(dataDir: string, conceptId: string): Promise<number> {
  let latest: number | null = null;
  for (const record of await readJournal(dataDir)) {
    if (record.outcome !== 'accepted' || !Array.isArray(record.events)) continue;
    for (const event of record.events) {
      if (event.type !== 'attempt.recorded' || typeof event.payload !== 'object') continue;
      const payload = event.payload as { conceptId?: unknown } | null;
      if (payload?.conceptId !== conceptId) continue;
      const recordedAt = (record as { recordedAt?: unknown }).recordedAt;
      if (typeof recordedAt === 'string') latest = Date.parse(recordedAt);
    }
  }
  if (latest === null) throw new Error(`No recorded attempt for ${conceptId}`);
  return latest;
}

async function programAppliedCount(dataDir: string): Promise<number> {
  let count = 0;
  for (const record of await readJournal(dataDir)) {
    if (record.outcome !== 'accepted' || !Array.isArray(record.events)) continue;
    for (const event of record.events) {
      if (event.type === 'program.applied') count += 1;
    }
  }
  return count;
}

async function expectTranscriptArea(page: Page): Promise<void> {
  const scroller = page.getByTestId('transcript-scroller');
  await expect(scroller).toBeVisible();
  const box = await scroller.boundingBox();
  expect(box).not.toBeNull();
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(120);
  await test.info().attach('transcript-height', {
    body: JSON.stringify({ viewport: page.viewportSize(), height: box?.height }),
    contentType: 'application/json',
  });
}

async function expectTouchControl(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible();
  expect(await controlHeight(locator)).toBeGreaterThanOrEqual(44);
}

async function openDiagnosticQuestion(
  page: Page,
  daemon: DaemonHandle,
  provider: FakeProviderServer,
  script: TutorProviderController,
  sessionId: string,
): Promise<StepSummary> {
  const expectedRequestIndex = provider.chatRequests.length + 1;
  script.arm({
    name: 'learning.present',
    arguments: {
      mode: 'question',
      diagnostic: true,
      conceptId: 'sync-execution',
      text: DIAG_QUESTION,
    },
  });
  await sendMessage(page, DIAGNOSTIC_REQUEST);
  await expect(
    page.getByRole('article', { name: 'Tutor question', exact: true }).last(),
  ).toBeVisible({ timeout: 15_000 });
  await expect
    .poll(() => provider.chatRequests.length, { timeout: 15_000 })
    .toBe(expectedRequestIndex);
  const question = await activeStep(daemon, sessionId);
  expect(question).toMatchObject({
    conceptId: 'sync-execution',
    mode: 'diagnostic',
    reason: 'diagnostic',
    phase: 'awaiting_answer',
    prompt: DIAG_QUESTION,
    tutorRequest: {
      messageId: expect.any(String),
      callId: `call_${expectedRequestIndex}_0`,
      modelId: TUTOR_MODEL_ID,
    },
  });
  return question;
}

test('agent-led tutor journey covers goal, graph review, diagnosis, help, feedback, correction, restart and due review', async ({
  page,
  daemon,
  provider,
  clock,
}) => {
  const observation = observeNetwork(page);
  const wire = await routeLlmWire(page);
  const script = createTutorProviderController(provider);
  const navigated: string[] = [];
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) navigated.push(new URL(frame.url()).pathname);
  });
  await setupTutorWorkspace(page, daemon, provider, { tutorEnabled: true });
  const baseOrigin = new URL(page.url()).origin;

  // Goal -> program offer -> separate generation and reviewed apply.
  const { sessionId, sessionUrl } = await proposeProgramOffer(page, script);
  expect(provider.chatRequests).toHaveLength(1);
  expect(provider.chatRequests.filter(isProgramGenerationPrompt)).toHaveLength(0);
  expect(await programAppliedCount(daemon.dataDir)).toBe(0);
  await generateAndApplyProgram(page, { viaKeyboard: true });
  expect(provider.chatRequests).toHaveLength(2);
  expect(provider.chatRequests.filter(isProgramGenerationPrompt)).toHaveLength(1);
  expect(await programAppliedCount(daemon.dataDir)).toBe(1);

  // Conversation starts a tutor-owned diagnostic question; no mode selector or command is used.
  await expect(page.getByRole('radiogroup', { name: 'Send as', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^(Teach|Assess|Accept)$/ })).toHaveCount(0);
  const diagnosis = await openDiagnosticQuestion(page, daemon, provider, script, sessionId);
  const questionArticle = page.getByRole('article', { name: 'Tutor question', exact: true }).last();
  await expect(questionArticle.getByText(DIAG_QUESTION, { exact: true })).toBeVisible();
  const questionStudyCard = page
    .getByRole('article', { name: `Study: ${SYNC_TITLE}`, exact: true })
    .last();
  await expect(
    questionStudyCard.getByRole('heading', { name: SYNC_TITLE, exact: true }),
  ).toBeVisible();
  await expect(questionStudyCard.getByText(DIAG_QUESTION, { exact: true })).toHaveCount(0);
  await expect(questionStudyCard).not.toContainText('optional');
  await expect(submitForFeedbackButton(page)).toBeDisabled();
  await expect(questionStudyCard.getByText(SYNC_REFERENCE, { exact: true })).toHaveCount(0);
  await expect(provider.chatRequests).toHaveLength(3);

  // Draft stays local when a side question asks for help; actual assistance is marked.
  await chooseIntent(page, 'Answer');
  const answerInput = answerField(page);
  await expect(answerInput).toBeVisible();
  await expect(
    page.getByText(`Shares your answer with ${TUTOR_MODEL_ID}. Fees may apply.`, { exact: true }),
  ).toBeVisible();
  const feedbackButton = submitForFeedbackButton(page);
  await expect(feedbackButton).toBeVisible();
  expect(await controlHeight(feedbackButton)).toBeGreaterThanOrEqual(28);
  await answerInput.fill(DIAG_DRAFT);

  await chooseIntent(page, 'Ask');
  script.arm({
    name: 'learning.present',
    arguments: {
      mode: 'hint',
      stepId: diagnosis.id,
      revision: diagnosis.revision,
      text: HINT_TEXT,
    },
  });
  await sendMessage(page, HINT_REQUEST);
  const hintArticle = page.getByRole('article', { name: 'Hint', exact: true }).last();
  await expect(hintArticle).toBeVisible({ timeout: 15_000 });
  await expect(hintArticle.getByText(HINT_TEXT, { exact: true })).toBeVisible();
  await expect(hintArticle.getByText('With assistance', { exact: true })).toBeVisible();
  await expect(provider.chatRequests).toHaveLength(4);
  expect(provider.chatRequests[3]?.messages.at(-1)?.content).toBe(HINT_REQUEST);
  expect(JSON.stringify(provider.chatRequests[3]?.messages)).not.toContain(DIAG_DRAFT);
  expect(JSON.stringify(provider.chatRequests[3]?.messages)).not.toContain(SYNC_REFERENCE);
  expect(preparedTutorContext(provider.chatRequests[3]!)?.activeStep).toMatchObject({
    id: diagnosis.id,
    revision: diagnosis.revision,
  });
  const diagnosisAfterHelp = await activeStep(daemon, sessionId);
  expect(diagnosisAfterHelp).toMatchObject({
    id: diagnosis.id,
    revision: diagnosis.revision,
    phase: 'awaiting_answer',
    prompt: DIAG_QUESTION,
    tutorRequest: diagnosis.tutorRequest,
  });
  await chooseIntent(page, 'Answer');
  await expect(answerField(page)).toHaveValue(DIAG_DRAFT);

  // Submit the saved answer for explicit paid feedback.
  script.respondWithAssessment({ outcome: 'partial', rationale: ASSESSMENT_RATIONALE });
  await answerField(page).fill(DIAG_ANSWER);
  await submitForFeedbackButton(page).click();
  const suggestion = page
    .getByRole('article', { name: 'Tutor assessment suggestion', exact: true })
    .last();
  await expect(suggestion).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => provider.chatRequests.length, { timeout: 15_000 }).toBe(5);
  await expect.poll(() => provider.chatRequests.some((request) => request.index > 5)).toBe(false);
  const answeredStep = await activeStep(daemon, sessionId);
  expect(answeredStep).toMatchObject({
    id: diagnosis.id,
    phase: 'awaiting_assessment',
    answer: DIAG_ANSWER,
    tutorRequest: diagnosis.tutorRequest,
  });
  const responseRequest = provider.chatRequests[4]!;
  expect(responseRequest.model).toBe('alpha');
  expect(responseRequest.messages.at(-1)?.content).toBe(TUTOR_RESPONSE_TEXT);
  expect(responseRequest.messages.some((message) => message.role === 'tool')).toBe(false);
  expect(JSON.stringify(responseRequest.messages)).not.toContain(SYNC_REFERENCE);
  expect(JSON.stringify(responseRequest.messages)).not.toContain(ASYNC_REFERENCE);
  expect(preparedTutorContext(responseRequest)).toMatchObject({
    intent: 'response',
    activeStep: {
      id: diagnosis.id,
      revision: answeredStep.revision,
      answer: DIAG_ANSWER,
    },
  });
  expect(script.calls.at(-1)).toMatchObject({
    requestIndex: 5,
    name: 'learning.propose_assessment',
    arguments: {
      stepId: diagnosis.id,
      revision: answeredStep.revision,
      outcome: 'partial',
    },
  });
  await expect(transcriptMessage(page, 'You', TUTOR_RESPONSE_TEXT)).toHaveCount(1);
  await expect(suggestion.getByText('Suggested outcome: Partial', { exact: true })).toBeVisible();
  await expect(submitForFeedbackButton(page)).toBeDisabled();
  await expect(sendAnswerButton(page)).toBeDisabled();
  await expect(suggestion.getByText(ASSESSMENT_RATIONALE, { exact: true })).toBeVisible();
  await expect(
    suggestion.getByRole('button', { name: 'Confirm partial', exact: true }),
  ).toBeVisible();
  await expect(suggestion.getByRole('button', { name: 'Change', exact: true })).toBeVisible();
  await expect(suggestion.getByRole('button', { name: 'Dismiss', exact: true })).toBeVisible();
  await expect(page.getByRole('radiogroup', { name: 'Self-assessment', exact: true })).toHaveCount(
    0,
  );
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
  expect(provider.chatRequests).toHaveLength(5);

  // Correct the suggested rating, then confirm only the named rating without another model call.
  await suggestion.getByRole('button', { name: 'Change', exact: true }).click();
  const outcomeGroup = page.getByRole('radiogroup', { name: 'Choose outcome', exact: true });
  await expect(outcomeGroup).toBeVisible();
  await outcomeGroup.getByRole('radio', { name: 'Correct', exact: true }).click();
  const confirmCorrect = page.getByRole('button', { name: 'Confirm correct', exact: true });
  await expect(confirmCorrect).toBeVisible();
  await expect(page.getByRole('button', { name: 'Confirm partial', exact: true })).toHaveCount(0);
  await confirmCorrect.click();
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);
  const diagnosticAttempt = (await readAttempts(daemon.dataDir))[0];
  expect(diagnosticAttempt).toMatchObject({
    conceptId: 'sync-execution',
    mode: 'diagnostic',
    outcome: 'correct',
    selfExplanation: DIAG_ANSWER,
    sessionId,
    stepId: diagnosis.id,
    conceptVersion: expect.any(String),
  });
  await expect(
    page.getByRole('button', { name: /^Confirm (correct|partial|incorrect)$/ }),
  ).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Change', exact: true })).toHaveCount(0);
  expect(provider.chatRequests).toHaveLength(5);
  const counts = {
    programSetup: provider.chatRequests.filter(
      (request) => request.index === 1 || isProgramGenerationPrompt(request),
    ).length,
    guidedTeachingAndAssessment: provider.chatRequests.filter(
      (request) => request.index === 3 || request.index === 5,
    ).length,
    helpRequests: provider.chatRequests.filter((request) => request.index === 4).length,
  };
  expect(counts).toEqual({
    programSetup: 2,
    guidedTeachingAndAssessment: 2,
    helpRequests: 1,
  });
  expect(counts.guidedTeachingAndAssessment).toBeLessThan(BASELINE_TWO_TURN_REQUESTS);

  // Restart the real daemon and reload the client: history and saved work survive without calls.
  await daemon.restart();
  await wire.waitForWelcome(2);
  await expect(
    page.getByRole('article', { name: 'Tutor question', exact: true }).last(),
  ).toBeVisible();
  await expect(page.getByRole('article', { name: 'Hint', exact: true }).last()).toBeVisible();
  await expect(
    studyCardByTitle(page, SYNC_TITLE).getByText('Correct', { exact: true }).first(),
  ).toBeVisible();
  expect(provider.chatRequests).toHaveLength(5);
  await page.reload();
  await reconnectChat(page, daemon);
  expect(new URL(page.url()).pathname).toBe(new URL(sessionUrl).pathname);
  await expect(transcriptMessage(page, 'You', GOAL)).toBeVisible();
  await expect(transcriptMessage(page, 'You', TUTOR_RESPONSE_TEXT)).toBeVisible();
  await expect(
    page.getByRole('article', { name: 'Tutor question', exact: true }).last(),
  ).toBeVisible();
  await expect(page.getByRole('article', { name: 'Hint', exact: true }).last()).toBeVisible();
  await expect(questionStudyCard.getByText(DIAG_ANSWER, { exact: true })).toBeVisible();
  await expect(
    page.getByRole('article', { name: 'Tutor assessment suggestion', exact: true }).last(),
  ).toBeVisible();
  await expect(
    studyCardByTitle(page, SYNC_TITLE).getByText('Correct', { exact: true }).first(),
  ).toBeVisible();
  expect(provider.chatRequests).toHaveLength(5);
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);

  // Advance exactly to the due boundary; direct due review stays provider-free.
  const recordedAt = await attemptRecordedAt(daemon.dataDir, 'sync-execution');
  const dueAtMs = recordedAt + LEARNING_INTERVAL_DAYS[LEARNING_MASTERED_STAGE]! * LEARNING_DAY_MS;
  await clock.setOffset(dueAtMs - Date.now());
  await page.reload();
  await reconnectChat(page, daemon);
  await openDestination(page, 'Session workspace');
  await expect(page).toHaveURL((url) => url.pathname === '/');
  await expect(page.getByText(SYNC_TITLE, { exact: true }).first()).toBeVisible();
  const continueButton = studyActionButton(page, 'Continue');
  await expect(continueButton).toBeEnabled();
  const beforeReviewUrl = page.url();
  await continueButton.click();
  const reviewSessionId = await waitForSessionRoute(page, beforeReviewUrl);
  const reviewCard = studyCardByTitle(page, SYNC_TITLE);
  await expect(reviewCard).toBeVisible();
  await expect(reviewCard.getByText('Review', { exact: true }).first()).toBeVisible();
  await expect(reviewCard.getByText(SYNC_REFERENCE, { exact: true })).toHaveCount(0);
  await reviewCard.getByRole('button', { name: 'Begin', exact: true }).click();
  await chooseIntent(page, 'Answer');
  await answerField(page).fill(REVIEW_ANSWER);
  await sendAnswerButton(page).click();
  await expect(reviewCard.getByText(REVIEW_ANSWER, { exact: true })).toBeVisible();
  expect(provider.chatRequests).toHaveLength(5);
  await chooseAssessment(page, 'Correct');
  await confirmOutcomeButton(page).click();
  await expect(reviewCard.getByText('Correct', { exact: true }).first()).toBeVisible();
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(2);
  const reviewAttempt = (await readAttempts(daemon.dataDir))[1];
  expect(reviewAttempt).toMatchObject({
    conceptId: 'sync-execution',
    outcome: 'correct',
    sessionId: reviewSessionId,
  });
  expect(provider.chatRequests).toHaveLength(5);
  expect(await programAppliedCount(daemon.dataDir)).toBe(1);

  expect(navigated.some((path) => /^\/(graph|practice|placement)/.test(path))).toBe(false);
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
  await observation.expectNoCredentialLeak(daemon.token);
  await expectNoLeaks(page, observation, [FAKE_PROVIDER_SECRET]);
  await expectNoLeaksInDaemonLog(daemon.dataDir, [
    daemon.token,
    FAKE_PROVIDER_SECRET,
    GOAL,
    DIAG_ANSWER,
    ASSESSMENT_RATIONALE,
  ]);
});

test.describe('compact touch tutor controls', () => {
  test.use({ viewport: { width: 420, height: 760 }, hasTouch: true });

  test('tutor question, help and keyboard rating correction fit compact touch controls', async ({
    page,
    daemon,
    provider,
  }) => {
    const observation = observeNetwork(page);
    const script = createTutorProviderController(provider);
    await setupTutorWorkspace(page, daemon, provider, {
      tutorEnabled: true,
      viewport: { width: 420, height: 760 },
    });
    const baseOrigin = new URL(page.url()).origin;
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    await expectNoHorizontalScroll(page);

    const { sessionId } = await proposeProgramOffer(page, script);
    const offer = page.getByRole('article', { name: 'Program offer', exact: true }).last();
    await expectTouchControl(offer.getByRole('button', { name: 'Generate program', exact: true }));
    await expectTouchControl(offer.getByRole('button', { name: 'Dismiss', exact: true }));
    await expectNoHorizontalScroll(page);

    await generateAndApplyProgram(page, { viaKeyboard: false });
    const applied = page.getByRole('article', { name: 'Program applied' }).last();
    await expectTouchControl(applied.getByRole('button', { name: 'Start learning', exact: true }));
    await expectTouchControl(applied.getByRole('button', { name: 'Check my level', exact: true }));
    await expectNoHorizontalScroll(page);

    const diagnosis = await openDiagnosticQuestion(page, daemon, provider, script, sessionId);
    const questionArticle = page
      .getByRole('article', { name: 'Tutor question', exact: true })
      .last();
    await expect(questionArticle.getByText(DIAG_QUESTION, { exact: true })).toBeVisible();
    const questionStudyCard = page
      .getByRole('article', { name: `Study: ${SYNC_TITLE}`, exact: true })
      .last();
    await expect(
      questionStudyCard.getByRole('heading', { name: SYNC_TITLE, exact: true }),
    ).toBeVisible();
    const studyActions = questionStudyCard.getByRole('button', {
      name: 'Study actions',
      exact: true,
    });
    await expectTouchControl(studyActions);
    await studyActions.click();
    const actionsDialog = page.getByRole('dialog', { name: 'Study actions', exact: true });
    await expect(actionsDialog).toBeVisible();
    await expectTouchControl(
      actionsDialog.getByRole('button', { name: 'Reveal reference', exact: true }),
    );
    await expectTouchControl(actionsDialog.getByRole('button', { name: 'Skip', exact: true }));
    await actionsDialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(actionsDialog).toHaveCount(0);
    await expectNoHorizontalScroll(page);

    await chooseIntent(page, 'Answer');
    const input = answerField(page);
    expect(await controlHeight(input)).toBeGreaterThanOrEqual(40);
    await input.fill(SYNC_ANSWER);
    const ask = page.getByRole('button', { name: 'Ask a question', exact: true });
    await expectTouchControl(ask);
    await chooseIntent(page, 'Ask');
    const back = page.getByRole('button', { name: 'Back to answer', exact: true });
    await expectTouchControl(back);
    script.arm({
      name: 'learning.present',
      arguments: {
        mode: 'hint',
        stepId: diagnosis.id,
        revision: diagnosis.revision,
        text: HINT_TEXT,
      },
    });
    await sendMessage(page, HINT_REQUEST);
    const hint = page.getByRole('article', { name: 'Hint', exact: true }).last();
    await expect(hint).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('button', { name: 'Back to answer', exact: true })).toBeVisible();
    await chooseIntent(page, 'Answer');
    await expect(answerField(page)).toHaveValue(SYNC_ANSWER);

    script.respondWithAssessment({ outcome: 'partial', rationale: ASSESSMENT_RATIONALE });
    const feedback = submitForFeedbackButton(page);
    await expectTouchControl(feedback);
    await expectTouchControl(sendAnswerButton(page));
    await feedback.click();
    const suggestion = page
      .getByRole('article', { name: 'Tutor assessment suggestion', exact: true })
      .last();
    await expect(suggestion).toBeVisible({ timeout: 15_000 });
    for (const label of ['Confirm partial', 'Change', 'Dismiss']) {
      await expectTouchControl(suggestion.getByRole('button', { name: label, exact: true }));
    }
    const callsBeforeCorrection = provider.chatRequests.length;
    const change = suggestion.getByRole('button', { name: 'Change', exact: true });
    await tabTo(page, change, 120);
    await page.keyboard.press('Enter');
    const outcomeGroup = page.getByRole('radiogroup', { name: 'Choose outcome', exact: true });
    await expect(outcomeGroup).toBeVisible();
    const partial = outcomeGroup.getByRole('radio', { name: 'Partial', exact: true });
    await expect(partial).toBeFocused();
    await expect(partial).toBeInViewport();
    await expect(partial).toHaveAttribute('aria-checked', 'true');
    expect(await controlWidth(partial)).toBeGreaterThanOrEqual(44);
    await page.keyboard.press('ArrowLeft');
    const correct = outcomeGroup.getByRole('radio', { name: 'Correct', exact: true });
    await expect(correct).toBeFocused();
    await expect(correct).toBeInViewport();
    await expect(correct).toHaveAttribute('aria-checked', 'true');
    const cancel = page.getByRole('button', { name: 'Cancel', exact: true });
    await tabTo(page, cancel, 12);
    await page.keyboard.press('Enter');
    await expect(outcomeGroup).toHaveCount(0);
    await expect(change).toBeFocused();
    await expect(
      suggestion.getByRole('button', { name: 'Confirm partial', exact: true }),
    ).toBeVisible();
    expect(await readAttempts(daemon.dataDir)).toEqual([]);
    expect(provider.chatRequests).toHaveLength(callsBeforeCorrection);

    await page.keyboard.press('Enter');
    await expect(outcomeGroup).toBeVisible();
    await expect(outcomeGroup.getByRole('radio', { name: 'Partial', exact: true })).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    const confirm = page.getByRole('button', { name: 'Confirm correct', exact: true });
    await tabTo(page, confirm, 12);
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);
    expect((await readAttempts(daemon.dataDir))[0]).toMatchObject({
      conceptId: 'sync-execution',
      mode: 'diagnostic',
      outcome: 'correct',
      selfExplanation: SYNC_ANSWER,
      sessionId,
      stepId: diagnosis.id,
    });
    expect(provider.chatRequests).toHaveLength(callsBeforeCorrection);
    await expect(
      page.getByRole('button', { name: /^Confirm (correct|partial|incorrect)$/ }),
    ).toHaveCount(0);
    await expect(
      studyCardByTitle(page, SYNC_TITLE).getByText('Correct', { exact: true }).first(),
    ).toBeVisible();
    await expectNoHorizontalScroll(page);
    await observation.expectNoExternal([baseOrigin], daemon.endpoint);
    await observation.expectNoCredentialLeak(daemon.token);
    await expectNoLeaks(page, observation, [FAKE_PROVIDER_SECRET]);
  });
});

test('short viewports keep at least 120px of transcript and reachable correction controls', async ({
  page,
  daemon,
  provider,
}) => {
  const script = createTutorProviderController(provider);
  await setupTutorWorkspace(page, daemon, provider, { tutorEnabled: true });
  await createFirstConcept(page, SYNC_TITLE, SYNC_REFERENCE);
  await expect(studyActionButton(page, 'Start')).toBeVisible();
  const beforeStart = page.url();
  await startStudy(page, 'Start');
  const sessionId = await waitForSessionRoute(page, beforeStart);
  const { conceptId } = await activeStep(daemon, sessionId);
  const card = studyCardByTitle(page, SYNC_TITLE);
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: 'Begin', exact: true }).click();
  await chooseIntent(page, 'Answer');
  const longDraft = 'A long explanation line that wraps across a narrow composer.\n'.repeat(24);
  await answerField(page).fill(longDraft);

  await page.setViewportSize({ width: 320, height: 450 });
  await expectTranscriptArea(page);
  await expectNoHorizontalScroll(page);
  await page.setViewportSize({ width: 420, height: 430 });
  await expectTranscriptArea(page);
  await expectNoHorizontalScroll(page);

  await answerField(page).fill(SHORT_ANSWER);
  script.respondWithAssessment({ outcome: 'partial', rationale: ASSESSMENT_RATIONALE });
  await submitForFeedbackButton(page).click();
  const suggestion = page
    .getByRole('article', { name: 'Tutor assessment suggestion', exact: true })
    .last();
  await expect(suggestion).toBeVisible({ timeout: 15_000 });
  await expect(card.getByRole('radiogroup', { name: 'Self-assessment' })).toHaveCount(0);
  await expect(confirmOutcomeButton(page)).toHaveCount(0);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
  const calls = provider.chatRequests.length;

  for (const viewport of [
    { width: 320, height: 450 },
    { width: 420, height: 430 },
  ]) {
    await page.setViewportSize(viewport);
    await expectTranscriptArea(page);
    await expectNoHorizontalScroll(page);
    await expect(suggestion).toBeVisible();
    const change = suggestion.getByRole('button', { name: 'Change', exact: true });
    const outcomeGroup = page.getByRole('radiogroup', { name: 'Choose outcome', exact: true });
    if ((await outcomeGroup.count()) === 0) {
      await change.click();
      await expect(outcomeGroup).toBeVisible();
    }
    const partial = outcomeGroup.getByRole('radio', { name: 'Partial', exact: true });
    await expect(partial).toBeFocused();
    await expect(partial).toBeInViewport();
    await expectTranscriptArea(page);
    const confirm = page.getByRole('button', { name: 'Confirm partial', exact: true });
    await expect(confirm).toBeVisible();
    if (viewport.width === 320) {
      await page.keyboard.press('ArrowLeft');
      const correct = outcomeGroup.getByRole('radio', { name: 'Correct', exact: true });
      await expect(correct).toBeFocused();
      await expect(correct).toBeInViewport();
      const cancel = page.getByRole('button', { name: 'Cancel', exact: true });
      await tabTo(page, cancel, 12);
      await page.keyboard.press('Enter');
      await expect(outcomeGroup).toHaveCount(0);
      await expect(change).toBeFocused();
      expect(await readAttempts(daemon.dataDir)).toEqual([]);
    } else {
      await page.keyboard.press('ArrowRight');
      const incorrect = outcomeGroup.getByRole('radio', { name: 'Incorrect', exact: true });
      await expect(incorrect).toBeFocused();
      await expect(incorrect).toBeInViewport();
      await page.keyboard.press('ArrowLeft');
      await expect(partial).toBeFocused();
      await expect(partial).toBeInViewport();
      await tabTo(page, confirm, 12);
      await expect(confirm).toBeFocused();
      await expect(confirm).toBeInViewport();
      await page.keyboard.press('Enter');
      await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);
      expect((await readAttempts(daemon.dataDir))[0]).toMatchObject({
        conceptId,
        outcome: 'partial',
        selfExplanation: SHORT_ANSWER,
        sessionId,
      });
      expect(provider.chatRequests).toHaveLength(calls);
      await expect(
        page.getByRole('button', { name: /^Confirm (correct|partial|incorrect)$/ }),
      ).toHaveCount(0);
      await expectNoHorizontalScroll(page);
      await expectTranscriptArea(page);
    }
  }
});

test('dismissing feedback restores manual rating without new evidence or inference', async ({
  page,
  daemon,
  provider,
}) => {
  const script = createTutorProviderController(provider);
  await setupTutorWorkspace(page, daemon, provider, { tutorEnabled: true });
  await createFirstConcept(page, SYNC_TITLE, SYNC_REFERENCE);
  await startStudy(page, 'Start');
  const card = studyCardByTitle(page, SYNC_TITLE);
  await card.getByRole('button', { name: 'Begin', exact: true }).click();
  await answerField(page).fill(SHORT_ANSWER);
  script.respondWithAssessment({ outcome: 'partial', rationale: ASSESSMENT_RATIONALE });
  await submitForFeedbackButton(page).click();
  const suggestion = page.getByRole('article', {
    name: 'Tutor assessment suggestion',
    exact: true,
  });
  await expect(suggestion).toBeVisible();
  await expect(confirmOutcomeButton(page)).toHaveCount(0);
  await suggestion.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(suggestion).toHaveCount(0);
  await chooseAssessment(page, 'Incorrect');
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
  await confirmOutcomeButton(page).click();
  await expect.poll(() => readAttempts(daemon.dataDir)).toMatchObject([{ outcome: 'incorrect' }]);
  expect(provider.chatRequests).toHaveLength(1);
});

test('manual learning survives provider failure and tutor revocation without extra calls', async ({
  page,
  daemon,
  provider,
}) => {
  const observation = observeNetwork(page);
  const script = createTutorProviderController(provider);
  await setupTutorWorkspace(page, daemon, provider, { tutorEnabled: true });
  const baseOrigin = new URL(page.url()).origin;
  const { sessionId } = await proposeProgramOffer(page, script);
  await generateAndApplyProgram(page, { viaKeyboard: false });
  const applied = page.getByRole('article', { name: 'Program applied' }).last();
  await applied.getByRole('button', { name: 'Start learning', exact: true }).click();
  const card = studyCardByTitle(page, SYNC_TITLE);
  await expect(card).toBeVisible();
  const manualStep = await activeStep(daemon, sessionId);
  expect(manualStep.tutorRequest).toBeUndefined();
  await card.getByRole('button', { name: 'Begin', exact: true }).click();
  await chooseIntent(page, 'Answer');
  await answerField(page).fill(MANUAL_ANSWER);
  expect(provider.chatRequests).toHaveLength(2);

  // A provider failure is a safe chat error; the saved answer and manual path remain.
  script.failNext(401);
  await submitForFeedbackButton(page).click();
  await expect.poll(() => provider.chatRequests.length, { timeout: 15_000 }).toBe(3);
  const failure = page.getByRole('alert').filter({ hasText: 'Message not sent' }).last();
  await expect(failure).toBeVisible();
  await expect(failure).toContainText(
    'The provider could not complete the reply. Check it in Models and try again.',
  );
  await expect(card.getByText(MANUAL_ANSWER, { exact: true })).toBeVisible();
  await expect(card.getByText(MANUAL_ANSWER, { exact: true })).toHaveCount(1);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
  const failedStep = await activeStep(daemon, sessionId);
  expect(failedStep).toMatchObject({ phase: 'discussing', answer: MANUAL_ANSWER });
  await chooseIntent(page, 'Answer');
  await answerField(page).fill(REVISION_DRAFT);

  // Revoke tutor consent in Models; the draft survives and no provider call is made.
  await setTutorConsentInModels(page, false);
  await openDestination(page, 'Session workspace');
  await expect(answerField(page)).toHaveValue(REVISION_DRAFT);
  await expect(page.getByText('Tutor off', { exact: true })).toBeVisible();
  await expect(
    page.getByText('You can study manually or turn on tutoring in Models settings.', {
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Submit for feedback', exact: true })).toHaveCount(
    0,
  );
  await expect(page.getByRole('button', { name: 'Submit manually', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^(Teach|Assess|Accept)$/ })).toHaveCount(0);
  expect(provider.chatRequests).toHaveLength(3);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);

  // A stale rating cannot confirm before the revised answer is submitted.
  await chooseAssessment(page, 'Correct');
  await confirmOutcomeButton(page).click();
  await expect(
    page.getByText('Submit your revised answer before confirming.', { exact: true }),
  ).toBeVisible();
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
  await sendAnswerButton(page).click();
  await expect(card.getByText(REVISION_DRAFT, { exact: true })).toBeVisible();
  expect(provider.chatRequests).toHaveLength(3);
  await chooseAssessment(page, 'Correct');
  await confirmOutcomeButton(page).click();
  await expect(confirmOutcomeButton(page)).toHaveCount(0);
  await expect(card.getByText('Correct', { exact: true }).first()).toBeVisible();
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);
  expect(provider.chatRequests).toHaveLength(3);
  expect((await readAttempts(daemon.dataDir))[0]).toMatchObject({
    conceptId: 'sync-execution',
    mode: 'recall',
    outcome: 'correct',
    selfExplanation: REVISION_DRAFT,
    sessionId,
  });
  expect(
    provider.chatRequests.some(({ messages }) =>
      messages.some(({ content }) => content.includes(REVISION_DRAFT)),
    ),
  ).toBe(false);

  // Reload and reconnect: confirmed progress survives without another paid call.
  await page.reload();
  await reconnectChat(page, daemon);
  await expect(card.getByText(REVISION_DRAFT, { exact: true })).toBeVisible();
  await expect(card.getByText('Correct', { exact: true }).first()).toBeVisible();
  expect(provider.chatRequests).toHaveLength(3);
  expect(await readAttempts(daemon.dataDir)).toHaveLength(1);

  // Audit metadata records tool actions and task outcomes without learner text or secrets.
  const entries = logEntries(await readDaemonLog(daemon.dataDir));
  const toolEvents = entries.filter((entry) => entry.event === 'llm.tool.call');
  expect(
    toolEvents.some((entry) => {
      const fields = entry.fields as Record<string, unknown> | undefined;
      return fields?.name === 'core_learning_present' && fields?.status === 'succeeded';
    }),
  ).toBe(true);
  const failures = entries.filter((entry) => {
    if (entry.event !== 'llm.task.finished') return false;
    const fields = entry.fields as Record<string, unknown> | undefined;
    return fields?.status === 'failed';
  });
  expect(failures.length).toBeGreaterThanOrEqual(1);
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
  await observation.expectNoCredentialLeak(daemon.token);
  await expectNoLeaks(page, observation, [FAKE_PROVIDER_SECRET]);
  await expectNoLeaksInDaemonLog(daemon.dataDir, [
    daemon.token,
    FAKE_PROVIDER_SECRET,
    GOAL,
    MANUAL_ANSWER,
    REVISION_DRAFT,
  ]);
});

test('disabled tutor route keeps manual study provider-free', async ({
  page,
  daemon,
  provider,
}) => {
  provider.requiredAuthorization = `Bearer ${FAKE_PROVIDER_SECRET}`;
  await configureHttpProvider(daemon, {
    id: 'http-tutor',
    label: 'Fake Tutor',
    baseUrl: provider.baseUrl,
    model: 'alpha',
    apiKey: FAKE_PROVIDER_SECRET,
    timeoutMs: 15_000,
    toolsEnabled: true,
  });
  await grantLocalChat(daemon);
  const denied = await daemonSettingsRequest(daemon, 'setGrant', {
    target: 'route',
    routeKey: 'default',
    grants: { coreTools: [] },
  });
  expect(denied.error).toBeNull();
  const access = await daemonSettingsRequest(daemon, 'getTutorAccess', {
    modelId: TUTOR_MODEL_ID,
  });
  expect(access.result).toMatchObject({
    available: false,
    enabled: false,
    reason: expect.stringContaining('disabled'),
  });

  await page.setViewportSize({ width: 1280, height: 900 });
  await openModels(page);
  await connectLlm(page, daemon.endpoint, daemon.token);
  await openDestination(page, 'Session workspace');
  await expect(page.getByTestId('tutor-access-notice')).toContainText('Tutor unavailable');
  await createFirstConcept(page, SYNC_TITLE, SYNC_REFERENCE);
  const beforeStart = page.url();
  await startStudy(page, 'Start');
  const sessionId = await waitForSessionRoute(page, beforeStart);
  const { conceptId } = await activeStep(daemon, sessionId);
  const card = studyCardByTitle(page, SYNC_TITLE);
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: 'Begin', exact: true }).click();
  await chooseIntent(page, 'Answer');
  await answerField(page).fill(MANUAL_ANSWER);
  await expect(page.getByRole('button', { name: 'Submit for feedback', exact: true })).toHaveCount(
    0,
  );
  await expect(page.getByRole('button', { name: 'Submit manually', exact: true })).toBeVisible();
  await sendAnswerButton(page).click();
  await expect(card.getByText(MANUAL_ANSWER, { exact: true })).toBeVisible();
  await chooseAssessment(page, 'Correct');
  await confirmOutcomeButton(page).click();
  await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);
  expect((await readAttempts(daemon.dataDir))[0]).toMatchObject({
    conceptId,
    outcome: 'correct',
    selfExplanation: MANUAL_ANSWER,
    sessionId,
  });
  expect(provider.chatRequests).toHaveLength(0);
});

test('plugin-free daemon completes manual study, restart and due review without provider calls', async ({
  page,
}) => {
  const clock = await createDaemonClock();
  const daemon = await startPluginFreeDaemon({ env: clock.env });
  try {
    const access = await daemonSettingsRequest(daemon, 'getTutorAccess', {
      modelId: TUTOR_MODEL_ID,
    });
    expect(access.result).toMatchObject({
      available: false,
      enabled: false,
      reason: 'The tutor plugin is disabled.',
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await openModels(page);
    await connectLlm(page, daemon.endpoint, daemon.token);
    await openDestination(page, 'Session workspace');
    await expect(
      page.getByRole('heading', { name: 'Session workspace', exact: true }),
    ).toBeVisible();
    await createFirstConcept(page, PLUGIN_FREE_TITLE, PLUGIN_FREE_REFERENCE);
    const beforeStart = page.url();
    await startStudy(page, 'Start');
    const sessionId = await waitForSessionRoute(page, beforeStart);
    const card = studyCardByTitle(page, PLUGIN_FREE_TITLE);
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: 'Begin', exact: true }).click();
    await chooseIntent(page, 'Answer');
    await expect(
      page.getByRole('button', { name: 'Submit for feedback', exact: true }),
    ).toHaveCount(0);
    await answerField(page).fill(PLUGIN_FREE_ANSWER);
    await sendAnswerButton(page).click();
    await expect(card.getByText(PLUGIN_FREE_ANSWER, { exact: true })).toBeVisible();
    await chooseAssessment(page, 'Correct');
    await confirmOutcomeButton(page).click();
    await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);
    const firstAttempt = (await readAttempts(daemon.dataDir))[0];
    if (firstAttempt === undefined) throw new Error('Expected first attempt');
    expect(firstAttempt).toMatchObject({
      outcome: 'correct',
      selfExplanation: PLUGIN_FREE_ANSWER,
      sessionId,
    });

    const recordedAt = await attemptRecordedAt(daemon.dataDir, firstAttempt.conceptId);
    const dueAtMs = recordedAt + LEARNING_INTERVAL_DAYS[1]! * LEARNING_DAY_MS;
    await clock.setOffset(dueAtMs - Date.now());
    await daemon.restart();
    await page.reload();
    await reconnectChat(page, daemon);
    await openDestination(page, 'Session workspace');
    await expect(page).toHaveURL((url) => url.pathname === '/');
    await expect(page.getByText(PLUGIN_FREE_TITLE, { exact: true }).first()).toBeVisible();
    const continueButton = studyActionButton(page, 'Continue');
    await expect(continueButton).toBeEnabled();
    const beforeReview = page.url();
    await continueButton.click();
    const reviewSessionId = await waitForSessionRoute(page, beforeReview);
    const reviewCard = studyCardByTitle(page, PLUGIN_FREE_TITLE);
    await expect(reviewCard).toBeVisible();
    await expect(reviewCard.getByText('Review', { exact: true }).first()).toBeVisible();
    await expect(reviewCard.getByText(PLUGIN_FREE_REFERENCE, { exact: true })).toHaveCount(0);
    await reviewCard.getByRole('button', { name: 'Begin', exact: true }).click();
    await chooseIntent(page, 'Answer');
    await answerField(page).fill(PLUGIN_FREE_ANSWER);
    await sendAnswerButton(page).click();
    await expect(reviewCard.getByText(PLUGIN_FREE_ANSWER, { exact: true })).toBeVisible();
    await chooseAssessment(page, 'Correct');
    await confirmOutcomeButton(page).click();
    await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(2);
    expect((await readAttempts(daemon.dataDir))[1]).toMatchObject({
      outcome: 'correct',
      sessionId: reviewSessionId,
    });
    await expect(page.getByRole('article', { name: 'Program applied', exact: true })).toHaveCount(
      0,
    );
  } finally {
    await daemon.dispose();
    await clock.dispose();
  }
});
