// Exercise bank acceptance against a real loopback daemon.
// Covers manual question authoring without a tutor or provider, persistence and practice after a
// daemon restart with no model, consented paid batch and one-off generation with explicit review,
// cancellation, hidden solutions and cross-session promotion. The browser talks only to the
// exported app and the real daemon; the daemon talks to a test-controlled loopback provider.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import type { Locator, Page } from '@playwright/test';
import {
  configureHttpProvider,
  connectLlm,
  expect,
  expectNoExternalOrSecretLeaks,
  FAKE_PROVIDER_SECRET,
  grantLocalChat,
  openModels,
  setTutorConsent,
  startPluginFreeDaemon,
  test,
  type DaemonHandle,
} from './llm-fixtures';
import {
  chooseOption,
  newChatSession,
  openDestination,
  openSidebar,
  sessionRow,
  waitForSessionRoute,
} from './llm-helpers';
import {
  answerField,
  chooseIntent,
  controlHeight,
  controlWidth,
  createFirstConcept,
  expectNoHorizontalScroll,
  fillConnection,
  leaveSettings,
  openHome,
  openSettingsModels,
  sendAnswerButton,
  submitConnection,
  tabTo,
} from './practice-helpers';
import { observeNetwork, readAttempts, type JournalAttempt } from './practice-fixtures';

const CONCEPT_TITLE = 'Bayes rule from conditional probability';
const CONCEPT_REFERENCE = 'P(A|B) = P(B|A) P(A) / P(B)';
const CHOICE_PROMPT = 'Which expression matches Bayes rule for two events?';
const CHOICE_REFERENCE = 'P(A|B) = P(B|A) P(A) / P(B), normalizing over B.';
const EDITED_CHOICE_PROMPT = 'Which expression is the normalized form of Bayes rule?';
const SOURCED_PROMPT = 'Summarize Bayes rule in one sentence.';
const SOURCED_REFERENCE = 'The posterior is proportional to likelihood times prior over evidence.';
const SOURCE_LOCATOR = 'Mock probability interview, round two';
const ANSWER_PROMPT = 'Explain why Bayes rule divides by the evidence term.';
const ANSWER_REFERENCE =
  'Dividing by P(B) normalizes the likelihood times prior over the sample space.';
const PRACTICE_ANSWER = 'It rescales the joint probability of A and B onto the event B.';
const PRACTICE_REASONING =
  'Conditioning restricts outcomes to B, so the total must sum to one over B.';
const GENERATED_PROMPT = 'Generated question: explain the rule in one sentence.';
const GENERATED_REFERENCE = 'Generated reference: condition on the evidence and normalize.';
const ONE_OFF_PROMPT = 'One-off question: why does evidence normalize the posterior?';
const ONE_OFF_REFERENCE = 'One-off reference: the evidence makes the posterior sum to one over B.';
const ONE_OFF_ANSWER = 'Because P(B) rescales the likelihood times prior onto B.';
const ONE_OFF_REASONING = 'Only outcomes inside B remain, so their probabilities must sum to one.';
const LONG_TOKEN = 'unbroken-explanation-segment-'.repeat(5);
const LONG_PROMPT = `Explain why ${LONG_TOKEN} wraps inside a narrow touch sheet.`;
const LONG_REFERENCE = `${LONG_TOKEN} is the reference solution that must wrap without horizontal scrolling.`;

interface ControlledChatCall {
  readonly index: number;
  readonly model: string;
  readonly messages: readonly { readonly role: string; readonly content: string }[];
  readonly authorization: string | null;
  responded: boolean;
  aborted: boolean;
}

interface ControlledProvider {
  readonly baseUrl: string;
  readonly chatRequests: ControlledChatCall[];
  responseFor: (call: ControlledChatCall) => string;
  releaseNext(): void;
  close(): Promise<void>;
}

interface GenerationRequest {
  readonly conceptId: string;
  readonly mode: string;
  readonly count: number;
  readonly oneOff: boolean;
}

interface AttemptPayload extends JournalAttempt {
  readonly exercise?: {
    readonly questionId: string;
    readonly questionRevision: number;
    readonly format: string;
    readonly assistance: string;
  };
}

interface ManualQuestionFields {
  readonly concept: string;
  readonly mode?: string;
  readonly format?: string;
  readonly prompt: string;
  readonly options?: string;
  readonly key?: string;
  readonly reference: string;
  readonly reasoning?: string;
  readonly hint?: string;
  readonly worked?: string;
  readonly scaffold?: string;
  readonly source?: string;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function providerMessage(value: unknown): { role: string; content: string } | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.role !== 'string') return null;
  let content = '';
  if (typeof record.content === 'string') content = record.content;
  else if (Array.isArray(record.content)) {
    content = record.content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (typeof part === 'object' && part !== null) {
          const entry = part as Record<string, unknown>;
          if (entry.type === 'text' && typeof entry.text === 'string') return entry.text;
        }
        return '';
      })
      .join('');
  }
  return { role: record.role, content };
}

function completionBody(model: string, content: string): Record<string, unknown> {
  return {
    id: 'controlled-completion',
    object: 'chat.completion',
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 12, completion_tokens: 24, total_tokens: 36 },
  };
}

/** Loopback OpenAI-compatible provider that holds chat responses until the test releases them. */
async function startControlledProvider(): Promise<ControlledProvider> {
  const chatRequests: ControlledChatCall[] = [];
  const held: Array<{
    readonly call: ControlledChatCall;
    readonly res: ServerResponse;
  }> = [];
  const sockets = new Set<Socket>();
  let baseUrl = '';
  let counter = 0;
  const provider: ControlledProvider = {
    get baseUrl() {
      return baseUrl;
    },
    chatRequests,
    responseFor: () => '{}',
    releaseNext() {
      const entry = held.find((item) => !item.call.responded && !item.call.aborted);
      if (entry === undefined) return;
      entry.call.responded = true;
      sendJson(entry.res, 200, completionBody(entry.call.model, provider.responseFor(entry.call)));
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      await closed.promise;
    },
  };
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = req.url ?? '';
    if (req.method === 'GET' && (url === '/v1/models' || url.startsWith('/v1/models?'))) {
      sendJson(res, 200, { data: [{ id: 'alpha', name: 'Alpha Model' }] });
      return;
    }
    if (
      req.method !== 'POST' ||
      (url !== '/v1/chat/completions' && !url.startsWith('/v1/chat/completions?'))
    ) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    const raw = await readBody(req);
    let parsed: Record<string, unknown> = {};
    try {
      const value = JSON.parse(raw) as unknown;
      if (typeof value === 'object' && value !== null) parsed = value as Record<string, unknown>;
    } catch {
      // Invalid JSON is recorded as an empty request.
    }
    const messages = Array.isArray(parsed.messages)
      ? parsed.messages
          .map((entry) => providerMessage(entry))
          .filter((entry): entry is { role: string; content: string } => entry !== null)
      : [];
    counter += 1;
    const call: ControlledChatCall = {
      index: counter,
      model: typeof parsed.model === 'string' ? parsed.model : '',
      messages,
      authorization: req.headers.authorization ?? null,
      responded: false,
      aborted: false,
    };
    chatRequests.push(call);
    held.push({ call, res });
    res.on('close', () => {
      if (!call.responded && !call.aborted) call.aborted = true;
    });
  };
  const server: Server = createServer((req, res) => {
    void handle(req, res);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => {
      sockets.delete(socket);
    });
  });
  const started = Promise.withResolvers<void>();
  server.once('error', started.reject);
  server.listen(0, '127.0.0.1', () => started.resolve());
  await started.promise;
  const address = server.address();
  if (typeof address !== 'object' || address === null) {
    throw new Error('Controlled provider did not bind a loopback port');
  }
  baseUrl = `http://127.0.0.1:${address.port}/v1`;
  return provider;
}

function firstJsonObject(content: string, start: number): unknown {
  const masked = content.replace(
    /"(?:\\.|[^"\\])*"/g,
    (match) => `"${'x'.repeat(match.length - 2)}"`,
  );
  let depth = 0;
  for (let index = start; index < masked.length; index += 1) {
    const char = masked[index];
    if (char === '{') depth += 1;
    if (char !== '}') continue;
    depth -= 1;
    if (depth === 0) return JSON.parse(content.slice(start, index + 1)) as unknown;
  }
  throw new Error('Exercise generation request JSON was incomplete');
}

function generationRequest(call: ControlledChatCall): GenerationRequest {
  const marker = 'Exercise generation request:';
  const user = [...call.messages]
    .reverse()
    .find((message) => message.role === 'user' && message.content.includes(marker));
  if (user === undefined) throw new Error('Exercise generation request marker was not sent');
  const markerIndex = user.content.indexOf(marker);
  const start = user.content.indexOf('{', markerIndex);
  if (start < 0) throw new Error('Exercise generation request JSON was not sent');
  const parsed = firstJsonObject(user.content, start) as Record<string, unknown>;
  return {
    conceptId: typeof parsed.conceptId === 'string' ? parsed.conceptId : '',
    mode: typeof parsed.mode === 'string' ? parsed.mode : '',
    count: typeof parsed.count === 'number' ? parsed.count : 0,
    oneOff: parsed.oneOff === true,
  };
}

function choiceCandidate(
  request: GenerationRequest,
  prompt: string,
  reference: string,
): Record<string, unknown> {
  return {
    conceptId: request.conceptId,
    mode: request.mode,
    format: 'choice',
    prompt,
    options: ['Prior times likelihood over evidence', 'Prior plus likelihood over evidence'],
    key: [1],
    reference,
    reasoning: ['Why does the denominator normalize the posterior?'],
  };
}

function answerCandidate(
  request: GenerationRequest,
  prompt: string,
  reference: string,
): Record<string, unknown> {
  return {
    conceptId: request.conceptId,
    mode: request.mode,
    format: 'answer',
    prompt,
    reference,
  };
}

function questionBankTrigger(page: Page): Locator {
  return page.getByRole('button', { name: 'Question bank', exact: true });
}

function questionBankDialog(page: Page): Locator {
  return page.getByRole('dialog', { name: 'Question bank', exact: true });
}

async function openQuestionBank(page: Page): Promise<Locator> {
  await questionBankTrigger(page).click();
  const dialog = questionBankDialog(page);
  await expect(dialog).toBeVisible();
  return dialog;
}

function questionCard(dialog: Locator, prompt: string): Locator {
  return dialog.locator('[data-testid^="exercise-bank-item-"]').filter({ hasText: prompt });
}

async function questionIdOfCard(card: Locator): Promise<string> {
  const testId = await card.getAttribute('data-testid');
  if (testId === null || !testId.startsWith('exercise-bank-item-')) {
    throw new Error('Question card is missing its stable test id');
  }
  return testId.slice('exercise-bank-item-'.length);
}

async function connectBrowser(page: Page, daemon: DaemonHandle): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: 'light' });
  await openModels(page);
  await connectLlm(page, daemon.endpoint, daemon.token);
  await openDestination(page, 'Session workspace');
  await expect(page.getByRole('heading', { name: 'Session workspace', exact: true })).toBeVisible();
}

async function startManualQuestion(
  page: Page,
  fields: ManualQuestionFields,
  saveLabel: 'Save question' | 'Save changes' = 'Save question',
): Promise<void> {
  const dialog = questionBankDialog(page);
  const form = dialog.getByTestId('exercise-bank-form');
  await chooseOption(page, /^Concept: /, 'Concept', fields.concept);
  if (fields.mode !== undefined) await chooseOption(page, /^Mode: /, 'Mode', fields.mode);
  if (fields.format !== undefined) await chooseOption(page, /^Format: /, 'Format', fields.format);
  await form.getByRole('textbox', { name: 'Prompt', exact: true }).fill(fields.prompt);
  if (fields.options !== undefined) {
    await form.getByRole('textbox', { name: 'Options', exact: true }).fill(fields.options);
  }
  if (fields.key !== undefined) {
    await form.getByRole('textbox', { name: 'Answer key', exact: true }).fill(fields.key);
  }
  await form.getByRole('textbox', { name: 'Reference', exact: true }).fill(fields.reference);
  if (fields.reasoning !== undefined) {
    await form
      .getByRole('textbox', { name: 'Reasoning prompts', exact: true })
      .fill(fields.reasoning);
  }
  if (fields.hint !== undefined) {
    await form.getByRole('textbox', { name: 'Hint', exact: true }).fill(fields.hint);
  }
  if (fields.worked !== undefined) {
    await form.getByRole('textbox', { name: 'Worked example', exact: true }).fill(fields.worked);
  }
  if (fields.scaffold !== undefined) {
    await form.getByRole('textbox', { name: 'Scaffold', exact: true }).fill(fields.scaffold);
  }
  if (fields.source !== undefined) {
    await form.getByRole('textbox', { name: 'Source locator', exact: true }).fill(fields.source);
  }
  await form.getByRole('button', { name: saveLabel, exact: true }).click();
}

async function configureGeneration(
  page: Page,
  daemon: DaemonHandle,
  provider: ControlledProvider,
  options: { readonly tutorConsent: boolean },
): Promise<void> {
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
  if (options.tutorConsent) await setTutorConsent(daemon, 'http-main/alpha', true);
  await connectBrowser(page, daemon);
  await createFirstConcept(page, CONCEPT_TITLE, CONCEPT_REFERENCE);
  await expect(page.getByRole('button', { name: 'Model: Alpha Model', exact: true })).toBeVisible();
}

async function waitForStage(
  activity: Locator,
  matches: (stage: string) => boolean,
): Promise<string> {
  let current = '';
  await expect
    .poll(
      async () => {
        current = (await activity.getByTestId('exercise-stage').innerText()).trim();
        return matches(current);
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  return current;
}

async function checkStatusUntilReady(jobView: Locator, status: Locator): Promise<void> {
  const check = jobView.getByRole('button', { name: 'Check status', exact: true });
  await expect
    .poll(
      async () => {
        const state = (await status.innerText()).trim();
        if (state === 'Job status: Ready') return true;
        if (!/^Job status: (Queued|Running)$/.test(state))
          throw new Error(await jobView.innerText());
        if (await check.isEnabled()) await check.click();
        return false;
      },
      { timeout: 20_000 },
    )
    .toBe(true);
}

async function answerAtComposer(
  page: Page,
  activity: Locator,
  answer: string,
  nextStages: readonly string[],
): Promise<string> {
  await chooseIntent(page, 'Answer');
  const field = answerField(page);
  await expect(field).toBeVisible();
  await field.fill(answer);
  await sendAnswerButton(page).click();
  return waitForStage(activity, (stage) => nextStages.includes(stage));
}

async function solvePracticeItem(
  page: Page,
  options: { readonly answer: string; readonly reasoning: string; readonly reference: string },
): Promise<void> {
  const activity = page.getByTestId('exercise-activity').last();
  await expect(activity).toBeVisible();
  const stage = await waitForStage(activity, (value) =>
    ['Worked example', 'Scaffold', 'Answer'].includes(value),
  );
  if (stage === 'Worked example' || stage === 'Scaffold') {
    const independent = activity.getByRole('button', { name: 'Try independently', exact: true });
    await expect(independent).toBeVisible();
    await independent.click();
    await waitForStage(activity, (value) => value === 'Answer');
  }
  await expect(activity.getByTestId('exercise-stage')).toHaveText('Answer');
  const afterAnswer = await answerAtComposer(page, activity, options.answer, [
    'Reasoning',
    'Feedback',
  ]);
  if (afterAnswer === 'Reasoning') {
    await answerAtComposer(page, activity, options.reasoning, ['Feedback']);
  }
  await expect(activity.getByTestId('exercise-stage')).toHaveText('Feedback');
  await expect(activity.getByTestId('exercise-feedback-reference')).toContainText(
    options.reference,
  );
  const confirm = page.getByRole('button', { name: 'Confirm correct', exact: true });
  await expect(confirm).toBeVisible();
  await confirm.click();
  await waitForStage(activity, (value) => value === 'Finished');
  await expect(confirm).toHaveCount(0);
}

test('manual question bank validates, edits, retires and distinguishes sourced items without a tutor', async ({
  page,
}) => {
  const observation = observeNetwork(page);
  const daemon = await startPluginFreeDaemon();
  try {
    await connectBrowser(page, daemon);
    await createFirstConcept(page, CONCEPT_TITLE, CONCEPT_REFERENCE);

    const trigger = questionBankTrigger(page);
    await expect(trigger).toBeVisible();
    expect(await controlHeight(trigger)).toBe(28);
    await tabTo(page, trigger, 120);
    await page.keyboard.press('Enter');
    const dialog = questionBankDialog(page);
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText('No questions yet. Create one manually or generate candidates.', {
        exact: true,
      }),
    ).toBeVisible();

    const create = dialog.getByRole('button', { name: 'Create question', exact: true });
    expect(await controlHeight(create)).toBe(28);
    await tabTo(page, create, 160);
    await page.keyboard.press('Enter');
    const form = dialog.getByTestId('exercise-bank-form');
    await expect(form).toBeVisible();
    expect(
      await controlHeight(form.getByRole('textbox', { name: 'Prompt', exact: true })),
    ).toBeGreaterThanOrEqual(32);

    // Empty save reports field errors; malformed markup, duplicate options and a bad key stay local.
    await form.getByRole('button', { name: 'Save question', exact: true }).click();
    await expect(dialog.getByText('Choose a concept.', { exact: true })).toBeVisible();
    await expect(dialog.getByText('Enter a prompt.', { exact: true })).toBeVisible();
    await expect(
      dialog.getByText('Enter a reference solution or rubric.', { exact: true }),
    ).toBeVisible();

    await chooseOption(page, /^Concept: /, 'Concept', CONCEPT_TITLE);
    await chooseOption(page, /^Mode: /, 'Mode', 'Recall');
    await chooseOption(page, /^Format: /, 'Format', 'Single choice');
    await form
      .getByRole('textbox', { name: 'Prompt', exact: true })
      .fill('<script>alert(1)</script>');
    await form
      .getByRole('textbox', { name: 'Options', exact: true })
      .fill('Same option\nSame option');
    await form.getByRole('textbox', { name: 'Answer key', exact: true }).fill('3');
    await form.getByRole('textbox', { name: 'Reference', exact: true }).fill(CHOICE_REFERENCE);
    await form.getByRole('button', { name: 'Save question', exact: true }).click();
    await expect(
      dialog.getByText('Remove scripts, event handlers or HTML markup from the prompt.', {
        exact: true,
      }),
    ).toBeVisible();
    await expect(dialog.getByText('Options must be distinct.', { exact: true })).toBeVisible();
    await expect(
      dialog.getByText('Answer key numbers must match the listed options.', { exact: true }),
    ).toBeVisible();
    await expect(
      dialog.locator('[data-testid^="exercise-bank-item-"]').filter({ hasText: '<script>' }),
    ).toHaveCount(0);

    // Save a valid manual single-choice recall question with supporting authoring fields.
    await form.getByRole('textbox', { name: 'Prompt', exact: true }).fill(CHOICE_PROMPT);
    await form
      .getByRole('textbox', { name: 'Options', exact: true })
      .fill('Prior times likelihood over evidence\nPrior plus likelihood over evidence');
    await form.getByRole('textbox', { name: 'Answer key', exact: true }).fill('1');
    await form.getByRole('textbox', { name: 'Reference', exact: true }).fill(CHOICE_REFERENCE);
    await form
      .getByRole('textbox', { name: 'Reasoning prompts', exact: true })
      .fill('Why does the denominator normalize the posterior?');
    await form
      .getByRole('textbox', { name: 'Hint', exact: true })
      .fill('Start from the definition of conditional probability.');
    await form
      .getByRole('textbox', { name: 'Worked example', exact: true })
      .fill('Condition on B so the sample space contains only outcomes inside B.');
    await form
      .getByRole('textbox', { name: 'Scaffold', exact: true })
      .fill('Write the numerator before dividing by P(B).');
    const save = form.getByRole('button', { name: 'Save question', exact: true });
    expect(await controlHeight(save)).toBe(32);
    await tabTo(page, save, 200);
    await page.keyboard.press('Enter');
    await expect(dialog.getByText('Question saved', { exact: true })).toBeVisible();
    const manualCard = questionCard(dialog, CHOICE_PROMPT);
    await expect(manualCard).toContainText('Manual');
    await expect(manualCard).toContainText('Recall');
    await expect(manualCard).toContainText('Single choice');
    await expect(manualCard).toContainText('Approved');
    await expect(manualCard).toContainText('Unseen');
    await expect(dialog.getByText(CHOICE_REFERENCE, { exact: false })).toHaveCount(0);

    // Inspection exposes the solution and marks the revision exposed; editing changes the prompt.
    await manualCard.getByRole('button', { name: 'Inspect', exact: true }).click();
    const detail = dialog.getByTestId('exercise-bank-detail');
    await expect(detail).toContainText(CHOICE_REFERENCE);
    await expect(detail).toContainText('Prior times likelihood over evidence');
    await detail.getByRole('button', { name: 'Edit question', exact: true }).click();
    await expect(form).toBeVisible();
    await form.getByRole('textbox', { name: 'Prompt', exact: true }).fill(EDITED_CHOICE_PROMPT);
    await startManualQuestion(
      page,
      {
        concept: CONCEPT_TITLE,
        mode: 'Recall',
        format: 'Single choice',
        prompt: EDITED_CHOICE_PROMPT,
        options: 'Prior times likelihood over evidence\nPrior plus likelihood over evidence',
        key: '1',
        reference: CHOICE_REFERENCE,
        reasoning: 'Why does the denominator normalize the posterior?',
        hint: 'Start from the definition of conditional probability.',
        worked: 'Condition on B so the sample space contains only outcomes inside B.',
        scaffold: 'Write the numerator before dividing by P(B).',
      },
      'Save changes',
    );
    await expect(dialog.getByText('Question updated', { exact: true })).toBeVisible();
    await expect(dialog.getByText(CHOICE_PROMPT, { exact: true })).toHaveCount(0);
    const editedCard = questionCard(dialog, EDITED_CHOICE_PROMPT);
    await expect(editedCard).toContainText('Exposed');
    await expect(editedCard).toContainText('Approved');

    // Sourced items keep their locator, are distinct from manual items, and can be retired.
    await dialog.getByRole('button', { name: 'Create question', exact: true }).click();
    await expect(form).toBeVisible();
    await startManualQuestion(page, {
      concept: CONCEPT_TITLE,
      mode: 'Recall',
      format: 'Written answer',
      prompt: SOURCED_PROMPT,
      reference: SOURCED_REFERENCE,
      source: SOURCE_LOCATOR,
    });
    await expect(dialog.getByText('Question saved', { exact: true })).toBeVisible();
    const sourcedCard = questionCard(dialog, SOURCED_PROMPT);
    await expect(sourcedCard).toContainText('Sourced');
    await expect(sourcedCard).toContainText('Written answer');
    await expect(dialog.getByText(SOURCE_LOCATOR, { exact: true })).toHaveCount(0);
    await sourcedCard.getByRole('button', { name: 'Inspect', exact: true }).click();
    await expect(detail).toContainText(SOURCE_LOCATOR);
    await expect(detail).toContainText('Sourced');
    await detail.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(dialog.getByTestId('exercise-bank-browse')).toBeVisible();
    await expect(sourcedCard).toContainText('Exposed');

    // A manual revision can be retired; retired items stay visible but cannot be started.
    await editedCard.getByRole('button', { name: 'Inspect', exact: true }).click();
    await expect(detail).toContainText(EDITED_CHOICE_PROMPT);
    await detail.getByRole('button', { name: 'Retire question', exact: true }).click();
    await expect(dialog.getByText('Retire this question?', { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Confirm retire', exact: true }).click();
    await expect(dialog.getByText('Question retired', { exact: true })).toBeVisible();
    const retiredCard = questionCard(dialog, EDITED_CHOICE_PROMPT);
    await expect(retiredCard).toContainText('Retired');
    await expect(retiredCard.getByRole('button', { name: 'Inspect', exact: true })).toBeVisible();
    await expect(
      retiredCard.getByRole('button', { name: 'Practice question', exact: true }),
    ).toHaveCount(0);
    await expect(
      retiredCard.getByRole('button', { name: 'Repeat question', exact: true }),
    ).toHaveCount(0);

    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expectNoExternalOrSecretLeaks(page, observation, daemon);
  } finally {
    await daemon.dispose();
  }
});

test('approved manual question survives restart and practice records confirmed evidence without a model', async ({
  page,
}) => {
  const observation = observeNetwork(page);
  const daemon = await startPluginFreeDaemon();
  try {
    await connectBrowser(page, daemon);
    await createFirstConcept(page, CONCEPT_TITLE, CONCEPT_REFERENCE);
    const dialog = await openQuestionBank(page);
    await dialog.getByRole('button', { name: 'Create question', exact: true }).click();
    await expect(dialog.getByTestId('exercise-bank-form')).toBeVisible();
    await startManualQuestion(page, {
      concept: CONCEPT_TITLE,
      mode: 'Recall',
      format: 'Written answer',
      prompt: ANSWER_PROMPT,
      reference: ANSWER_REFERENCE,
      reasoning: 'Why does the evidence term normalize the posterior?',
    });
    await expect(dialog.getByText('Question saved', { exact: true })).toBeVisible();
    const card = questionCard(dialog, ANSWER_PROMPT);
    const questionId = await questionIdOfCard(card);
    await expect(card).toContainText('Approved');
    await expect(card).toContainText('Unseen');
    await expect(dialog.getByText(ANSWER_REFERENCE, { exact: false })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    // Restart the daemon and browser without any provider or tutor plugin.
    await daemon.restart();
    await page.reload();
    await openModels(page);
    await connectLlm(page, daemon.endpoint, daemon.token);
    await openDestination(page, 'Session workspace');
    await expect(
      page.getByRole('heading', { name: 'Session workspace', exact: true }),
    ).toBeVisible();

    const reopenedDialog = await openQuestionBank(page);
    const reopenedCard = questionCard(reopenedDialog, ANSWER_PROMPT);
    await expect(reopenedCard).toContainText('Approved');
    await expect(reopenedCard).toContainText('Unseen');
    await expect(reopenedDialog.getByText(ANSWER_REFERENCE, { exact: false })).toHaveCount(0);
    const before = page.url();
    await reopenedCard.getByRole('button', { name: 'Practice question', exact: true }).click();
    await expect(questionBankDialog(page)).toHaveCount(0);
    if (new URL(before).pathname === '/') await waitForSessionRoute(page, before);
    const activity = page.getByTestId('exercise-activity').last();
    await expect(activity).toBeVisible();
    await expect(activity).toContainText(ANSWER_PROMPT);
    await expect(page.getByText(ANSWER_REFERENCE, { exact: false })).toHaveCount(0);
    await expect(questionBankTrigger(page)).toHaveCount(0);

    await solvePracticeItem(page, {
      answer: PRACTICE_ANSWER,
      reasoning: PRACTICE_REASONING,
      reference: ANSWER_REFERENCE,
    });
    await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);
    const attempts = (await readAttempts(daemon.dataDir)) as AttemptPayload[];
    expect(attempts[0]).toMatchObject({
      conceptId: expect.any(String),
      mode: 'recall',
      outcome: 'correct',
      sessionId: expect.any(String),
      stepId: expect.any(String),
    });
    expect(attempts[0]?.exercise).toEqual({
      questionId,
      questionRevision: 1,
      format: 'answer',
      assistance: 'none',
    });
    await expect(questionBankTrigger(page)).toBeVisible();
    const completedDialog = await openQuestionBank(page);
    const completedCard = questionCard(completedDialog, ANSWER_PROMPT);
    await expect(completedCard).toContainText('Exposed');
    await expect(
      completedCard.getByRole('button', { name: 'Repeat question', exact: true }),
    ).toBeVisible();
    await expect(
      completedCard.getByRole('button', { name: 'Practice question', exact: true }),
    ).toHaveCount(0);
    await expectNoExternalOrSecretLeaks(page, observation, daemon);
  } finally {
    await daemon.dispose();
  }
});

test.describe('compact touch', () => {
  test.use({ viewport: { width: 420, height: 760 }, hasTouch: true });

  test('question bank keeps touch sizing, accessible names and compact width', async ({ page }) => {
    const observation = observeNetwork(page);
    const daemon = await startPluginFreeDaemon();
    try {
      await page.emulateMedia({ colorScheme: 'light' });
      await openHome(page);
      expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
      await openSettingsModels(page);
      await fillConnection(page, daemon.endpoint, daemon.token);
      await submitConnection(page);
      await expect(page.getByTestId('connection-status')).toHaveText('Connected');
      await leaveSettings(page);
      await expect(
        page.getByRole('heading', { name: 'Session workspace', exact: true }),
      ).toBeVisible();
      await expectNoHorizontalScroll(page);
      await createFirstConcept(page, CONCEPT_TITLE, CONCEPT_REFERENCE);
      await expectNoHorizontalScroll(page);

      const trigger = questionBankTrigger(page);
      expect(await controlHeight(trigger)).toBe(44);
      expect(await controlWidth(trigger)).toBeGreaterThanOrEqual(44);
      await trigger.click();
      const dialog = questionBankDialog(page);
      await expect(dialog).toBeVisible();
      await expectNoHorizontalScroll(page);
      const create = dialog.getByRole('button', { name: 'Create question', exact: true });
      expect(await controlHeight(create)).toBe(44);
      await create.click();
      const form = dialog.getByTestId('exercise-bank-form');
      await expect(form).toBeVisible();
      const promptField = form.getByRole('textbox', { name: 'Prompt', exact: true });
      const referenceField = form.getByRole('textbox', { name: 'Reference', exact: true });
      expect(await controlHeight(promptField)).toBeGreaterThanOrEqual(40);
      expect(await controlHeight(referenceField)).toBeGreaterThanOrEqual(40);
      expect(
        await controlHeight(form.getByRole('button', { name: /^Concept: / })),
      ).toBeGreaterThanOrEqual(40);
      const save = form.getByRole('button', { name: 'Save question', exact: true });
      expect(await controlHeight(save)).toBe(44);
      await expect(form.getByRole('textbox', { name: 'Prompt', exact: true })).toBeVisible();
      await expect(form.getByRole('textbox', { name: 'Reference', exact: true })).toBeVisible();

      await chooseOption(page, /^Concept: /, 'Concept', CONCEPT_TITLE);
      await chooseOption(page, /^Mode: /, 'Mode', 'Recall');
      await chooseOption(page, /^Format: /, 'Format', 'Written answer');
      // Wait for the nested touch picker to release focus before editing the parent sheet.
      await promptField.tap();
      await promptField.fill(LONG_PROMPT);
      await referenceField.tap();
      await referenceField.fill(LONG_REFERENCE);
      await expect(promptField).toHaveValue(LONG_PROMPT);
      await expect(referenceField).toHaveValue(LONG_REFERENCE);
      await expectNoHorizontalScroll(page);
      await save.click();
      await expect(dialog.getByText('Question saved', { exact: true })).toBeVisible();
      await expectNoHorizontalScroll(page);
      const card = questionCard(dialog, LONG_PROMPT);
      await expect(card).toBeVisible();
      const inspect = card.getByRole('button', { name: 'Inspect', exact: true });
      expect(await controlHeight(inspect)).toBe(44);
      await inspect.click();
      const detail = dialog.getByTestId('exercise-bank-detail');
      await expect(detail).toContainText(LONG_REFERENCE);
      expect(await controlHeight(dialog.getByRole('button', { name: 'Back', exact: true }))).toBe(
        44,
      );
      await expectNoHorizontalScroll(page);
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expectNoExternalOrSecretLeaks(page, observation, daemon);
    } finally {
      await daemon.dispose();
    }
  });
});

test('bank test start announces scope and withholds the solution until final submission and review', async ({
  page,
}) => {
  const observation = observeNetwork(page);
  const daemon = await startPluginFreeDaemon();
  try {
    await connectBrowser(page, daemon);
    await createFirstConcept(page, CONCEPT_TITLE, CONCEPT_REFERENCE);
    const dialog = await openQuestionBank(page);
    await dialog.getByRole('button', { name: 'Create question', exact: true }).click();
    await expect(dialog.getByTestId('exercise-bank-form')).toBeVisible();
    await startManualQuestion(page, {
      concept: CONCEPT_TITLE,
      mode: 'Recall',
      format: 'Written answer',
      prompt: ANSWER_PROMPT,
      reference: ANSWER_REFERENCE,
    });
    await expect(dialog.getByText('Question saved', { exact: true })).toBeVisible();

    await dialog.getByRole('button', { name: 'Start test', exact: true }).click();
    const view = dialog.getByTestId('exercise-bank-test-view');
    await expect(view).toBeVisible();
    await expect(view.getByTestId('exercise-bank-test-summary')).toContainText(
      'No count set · Any concept · Unseen first',
    );
    await view.getByRole('textbox', { name: 'Number of questions', exact: true }).fill('1');
    await chooseOption(page, /^Concept scope: /, 'Concept scope', CONCEPT_TITLE);
    await expect(view.getByTestId('exercise-bank-test-summary')).toContainText(
      `1 question · ${CONCEPT_TITLE} · Unseen first`,
    );
    const repeat = view.getByRole('switch', {
      name: 'Allow repeating seen questions',
      exact: true,
    });
    await expect(repeat).toHaveAttribute('aria-checked', 'false');
    const before = page.url();
    await view.getByRole('button', { name: 'Start test', exact: true }).click();
    await expect(questionBankDialog(page)).toHaveCount(0);
    if (new URL(before).pathname === '/') await waitForSessionRoute(page, before);

    const activity = page.getByTestId('exercise-activity').last();
    await expect(activity).toBeVisible();
    await expect(activity.getByTestId('exercise-stage')).toHaveText('Answer');
    await expect(activity.getByTestId('exercise-test-withheld')).toContainText(
      'Answers and verdicts are revealed after you submit the test.',
    );
    await expect(activity).toContainText(ANSWER_PROMPT);
    await expect(page.getByText(ANSWER_REFERENCE, { exact: false })).toHaveCount(0);
    await expect(activity.getByTestId('exercise-position')).toHaveText('Question 1 of 1');
    await expect(activity.getByTestId('exercise-answered-count')).toHaveText('Answered 0 of 1');
    await expect(activity.getByRole('button', { name: 'Show hint', exact: true })).toHaveCount(0);
    await expect(activity.getByRole('button', { name: 'Reveal answer', exact: true })).toHaveCount(
      0,
    );
    await expect(questionBankTrigger(page)).toHaveCount(0);

    await chooseIntent(page, 'Answer');
    await answerField(page).fill(PRACTICE_ANSWER);
    await sendAnswerButton(page).click();
    await expect(activity.getByTestId('exercise-answered-count')).toHaveText('Answered 1 of 1');
    await expect(activity.getByTestId('exercise-stage')).toHaveText('Answer');
    await expect(page.getByText(ANSWER_REFERENCE, { exact: false })).toHaveCount(0);

    await activity.getByRole('button', { name: 'Submit test', exact: true }).click();
    const submitDialog = page.getByRole('dialog', { name: 'Submit test?', exact: true });
    await expect(submitDialog).toBeVisible();
    await expect(submitDialog).toContainText(
      'All 1 answers are submitted. You can review each answer before confirming a rating.',
    );
    await submitDialog.getByTestId('exercise-submit-confirm').click();
    await waitForStage(activity, (value) => value === 'Summary');
    await expect(activity.getByTestId('exercise-summary')).toBeVisible();
    await expect(activity.getByTestId('exercise-summary-pending')).toContainText(
      'Pending evaluation: 1',
    );
    await expect(activity.getByTestId('exercise-summary-unanswered')).toContainText(
      'Unanswered: 0',
    );
    await expect(questionBankTrigger(page)).toHaveCount(0);

    await activity.getByRole('button', { name: 'Review answers', exact: true }).click();
    await waitForStage(activity, (value) => value === 'Review');
    await expect(activity.getByTestId('exercise-review-progress')).toHaveText('Review 1 of 1');
    await expect(activity.getByTestId('exercise-feedback-reference')).toContainText(
      ANSWER_REFERENCE,
    );
    const confirm = activity.getByRole('button', { name: 'Confirm correct', exact: true });
    await expect(confirm).toBeVisible();
    await confirm.click();
    await waitForStage(activity, (value) => value === 'Finished');
    await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);
    const attempts = (await readAttempts(daemon.dataDir)) as AttemptPayload[];
    expect(attempts[0]).toMatchObject({
      mode: 'recall',
      outcome: 'correct',
      exercise: {
        questionRevision: 1,
        format: 'answer',
        assistance: 'none',
      },
    });
    await expect(questionBankTrigger(page)).toBeVisible();
    await expectNoExternalOrSecretLeaks(page, observation, daemon);
  } finally {
    await daemon.dispose();
  }
});

test('consented batch generation waits for Check status, rejects malformed candidates and exposes previews on approval', async ({
  page,
  daemon,
}) => {
  const observation = observeNetwork(page);
  const provider = await startControlledProvider();
  try {
    await configureGeneration(page, daemon, provider, { tutorConsent: true });
    provider.responseFor = (call) => {
      const request = generationRequest(call);
      const candidates = [
        choiceCandidate(request, GENERATED_PROMPT, GENERATED_REFERENCE),
        choiceCandidate(request, `${GENERATED_PROMPT}   `, GENERATED_REFERENCE),
        {
          conceptId: request.conceptId,
          mode: request.mode,
          format: 'choice',
          prompt: 'Malformed candidate without a valid reference.',
          options: ['Only one option'],
          key: [1],
        },
      ].slice(0, request.count);
      return JSON.stringify({ candidates });
    };
    const dialog = await openQuestionBank(page);
    await dialog.getByRole('button', { name: 'Generate questions', exact: true }).click();
    const view = dialog.getByTestId('exercise-bank-generate-view');
    await expect(view).toBeVisible();
    await chooseOption(page, /^Concept: /, 'Concept', CONCEPT_TITLE);
    await chooseOption(page, /^Mode: /, 'Mode', 'Recall');
    await view.getByRole('textbox', { name: 'Number of questions', exact: true }).fill('3');
    const consent = view.getByRole('checkbox', { name: 'Allow model generation', exact: true });
    await expect(consent).toBeEnabled();
    await expect(consent).toHaveAttribute('aria-checked', 'false');
    const generate = view.getByRole('button', { name: 'Generate questions', exact: true });
    await expect(generate).toBeDisabled();
    expect(provider.chatRequests).toHaveLength(0);
    await consent.click();
    await expect(consent).toHaveAttribute('aria-checked', 'true');
    await expect(generate).toBeEnabled();
    expect(provider.chatRequests).toHaveLength(0);
    await generate.click();

    await expect.poll(() => provider.chatRequests.length, { timeout: 20_000 }).toBe(1);
    const request = provider.chatRequests[0];
    if (request === undefined) throw new Error('Expected one exercise generation request');
    expect(generationRequest(request)).toMatchObject({
      conceptId: expect.any(String),
      mode: 'recall',
      count: 3,
      oneOff: false,
    });
    expect(request.authorization).toContain(FAKE_PROVIDER_SECRET);
    const jobView = dialog.getByTestId('exercise-bank-job-view');
    const status = jobView.getByTestId('exercise-bank-job-status');
    await expect(jobView).toBeVisible();
    await expect(status).toHaveText(/Job status: (Queued|Running)/);
    provider.releaseNext();
    await expect.poll(() => request.responded, { timeout: 10_000 }).toBe(true);
    // The UI never polls the job: once the provider responded, only Check status advances it.
    await expect(status).toHaveText(/Job status: (Queued|Running)/);
    await checkStatusUntilReady(jobView, status);
    await expect(status).toHaveText('Job status: Ready');
    await expect(jobView).toContainText('Ready questions: 1');
    expect(provider.chatRequests).toHaveLength(1);

    await jobView.getByRole('button', { name: 'Review questions', exact: true }).click();
    await expect(dialog.getByTestId('exercise-bank-browse')).toBeVisible();
    const candidateCard = questionCard(dialog, GENERATED_PROMPT);
    await expect(candidateCard).toContainText('Candidate');
    await expect(candidateCard).toContainText('Generated');
    await expect(
      candidateCard.getByRole('button', { name: 'Practice question', exact: true }),
    ).toHaveCount(0);
    await expect(
      candidateCard.getByRole('button', { name: 'Repeat question', exact: true }),
    ).toHaveCount(0);
    await expect(dialog.getByText(GENERATED_REFERENCE, { exact: false })).toHaveCount(0);
    await expect(
      dialog.getByText('Malformed candidate without a valid reference.', { exact: false }),
    ).toHaveCount(0);

    // Explicit inspection shows the solution and counts as exposure before approval.
    await candidateCard.getByRole('button', { name: 'Inspect', exact: true }).click();
    const detail = dialog.getByTestId('exercise-bank-detail');
    await expect(detail).toContainText(GENERATED_REFERENCE);
    await expect(detail).toContainText('Prior times likelihood over evidence');
    await detail.getByRole('button', { name: 'Approve question', exact: true }).click();
    await expect(dialog.getByText('Question approved', { exact: true })).toBeVisible();
    const approvedCard = questionCard(dialog, GENERATED_PROMPT);
    await expect(approvedCard).toContainText('Approved');
    await expect(approvedCard).toContainText('Exposed');
    await expect(
      approvedCard.getByRole('button', { name: 'Repeat question', exact: true }),
    ).toBeVisible();
    await expect(
      approvedCard.getByRole('button', { name: 'Practice question', exact: true }),
    ).toHaveCount(0);
    expect(provider.chatRequests).toHaveLength(1);
    await expectNoExternalOrSecretLeaks(page, observation, daemon);
  } finally {
    await provider.close();
  }
});

test('generation requires tutor access and explicit consent without contacting the provider', async ({
  page,
  daemon,
}) => {
  const observation = observeNetwork(page);
  const provider = await startControlledProvider();
  try {
    await configureGeneration(page, daemon, provider, { tutorConsent: false });
    const dialog = await openQuestionBank(page);
    await dialog.getByRole('button', { name: 'Generate questions', exact: true }).click();
    const view = dialog.getByTestId('exercise-bank-generate-view');
    await expect(view.getByText('Tutor required', { exact: true })).toBeVisible();
    await expect(
      view.getByText(
        'Enable the tutor for the selected model in Models before generating questions.',
        { exact: true },
      ),
    ).toBeVisible();
    await expect(
      view.getByRole('button', { name: 'Generate questions', exact: true }),
    ).toBeDisabled();
    expect(provider.chatRequests).toHaveLength(0);

    await view.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(
      dialog.getByRole('button', { name: 'Create question', exact: true }),
    ).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Practice', exact: true })).toBeVisible();
    expect(provider.chatRequests).toHaveLength(0);
    await expectNoExternalOrSecretLeaks(page, observation, daemon);
  } finally {
    await provider.close();
  }
});

test('cancelling a held generation aborts the provider request and keeps manual practice available', async ({
  page,
  daemon,
}) => {
  const observation = observeNetwork(page);
  const provider = await startControlledProvider();
  try {
    await configureGeneration(page, daemon, provider, { tutorConsent: true });
    const dialog = await openQuestionBank(page);
    await dialog.getByRole('button', { name: 'Generate questions', exact: true }).click();
    const view = dialog.getByTestId('exercise-bank-generate-view');
    await chooseOption(page, /^Concept: /, 'Concept', CONCEPT_TITLE);
    await chooseOption(page, /^Mode: /, 'Mode', 'Recall');
    await view.getByRole('textbox', { name: 'Number of questions', exact: true }).fill('2');
    const consent = view.getByRole('checkbox', { name: 'Allow model generation', exact: true });
    await expect(consent).toBeEnabled();
    await consent.click();
    await view.getByRole('button', { name: 'Generate questions', exact: true }).click();
    await expect.poll(() => provider.chatRequests.length, { timeout: 20_000 }).toBe(1);
    const request = provider.chatRequests[0];
    if (request === undefined) throw new Error('Expected one exercise generation request');
    const jobView = dialog.getByTestId('exercise-bank-job-view');
    const status = jobView.getByTestId('exercise-bank-job-status');
    await expect(status).toHaveText(/Job status: (Queued|Running)/);
    await jobView.getByRole('button', { name: 'Cancel job', exact: true }).click();
    await expect(status).toHaveText('Job status: Cancelled');
    await expect.poll(() => request.aborted, { timeout: 10_000 }).toBe(true);
    await expect(jobView).toContainText('Exercise generation was cancelled.');
    await expect(jobView.getByText(/Ready questions:/)).toHaveCount(0);
    await expect(jobView.getByRole('button', { name: 'Open question', exact: true })).toHaveCount(
      0,
    );
    expect(provider.chatRequests).toHaveLength(1);

    await jobView.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(dialog.getByTestId('exercise-bank-browse')).toBeVisible();
    await dialog.getByRole('button', { name: 'Create question', exact: true }).click();
    await expect(dialog.getByTestId('exercise-bank-form')).toBeVisible();
    await startManualQuestion(page, {
      concept: CONCEPT_TITLE,
      mode: 'Recall',
      format: 'Written answer',
      prompt: ANSWER_PROMPT,
      reference: ANSWER_REFERENCE,
    });
    await expect(dialog.getByText('Question saved', { exact: true })).toBeVisible();
    const manualCard = questionCard(dialog, ANSWER_PROMPT);
    const before = page.url();
    await manualCard.getByRole('button', { name: 'Practice question', exact: true }).click();
    await expect(questionBankDialog(page)).toHaveCount(0);
    if (new URL(before).pathname === '/') await waitForSessionRoute(page, before);
    await expect(page.getByTestId('exercise-activity').last()).toBeVisible();
    expect(provider.chatRequests).toHaveLength(1);
    await expectNoExternalOrSecretLeaks(page, observation, daemon);
  } finally {
    await provider.close();
  }
});

test('one-off generation opens without preview, hides its solution until permitted and promotes only in the originating session', async ({
  page,
  daemon,
}) => {
  const observation = observeNetwork(page);
  const provider = await startControlledProvider();
  try {
    await configureGeneration(page, daemon, provider, { tutorConsent: true });
    provider.responseFor = (call) => {
      const request = generationRequest(call);
      return JSON.stringify({
        candidates: [answerCandidate(request, ONE_OFF_PROMPT, ONE_OFF_REFERENCE)],
      });
    };
    const dialog = await openQuestionBank(page);
    await dialog.getByRole('button', { name: 'Generate questions', exact: true }).click();
    const view = dialog.getByTestId('exercise-bank-generate-view');
    await chooseOption(page, /^Concept: /, 'Concept', CONCEPT_TITLE);
    await chooseOption(page, /^Mode: /, 'Mode', 'Recall');
    await view.getByRole('textbox', { name: 'Number of questions', exact: true }).fill('1');
    const oneOff = view.getByRole('switch', { name: 'One-off only', exact: true });
    await expect(oneOff).toHaveAttribute('aria-checked', 'false');
    await oneOff.click();
    await expect(oneOff).toHaveAttribute('aria-checked', 'true');
    const consent = view.getByRole('checkbox', { name: 'Allow model generation', exact: true });
    await expect(consent).toBeEnabled();
    await consent.click();
    await view.getByRole('button', { name: 'Generate questions', exact: true }).click();
    await expect.poll(() => provider.chatRequests.length, { timeout: 20_000 }).toBe(1);
    const request = provider.chatRequests[0];
    if (request === undefined) throw new Error('Expected one exercise generation request');
    expect(generationRequest(request)).toMatchObject({
      conceptId: expect.any(String),
      mode: 'recall',
      count: 1,
      oneOff: true,
    });
    const jobView = dialog.getByTestId('exercise-bank-job-view');
    const status = jobView.getByTestId('exercise-bank-job-status');
    await expect(status).toHaveText(/Job status: (Queued|Running)/);
    provider.releaseNext();
    await expect.poll(() => request.responded, { timeout: 10_000 }).toBe(true);
    await expect(status).toHaveText(/Job status: (Queued|Running)/);
    await checkStatusUntilReady(jobView, status);
    await expect(status).toHaveText('Job status: Ready');
    await expect(jobView).toContainText('Ready questions: 1');
    await expect(dialog.getByText(ONE_OFF_REFERENCE, { exact: false })).toHaveCount(0);

    const before = page.url();
    await jobView.getByRole('button', { name: 'Open question', exact: true }).click();
    await expect(questionBankDialog(page)).toHaveCount(0);
    if (new URL(before).pathname === '/') await waitForSessionRoute(page, before);
    const sessionA = decodeURIComponent(new URL(page.url()).pathname.slice('/sessions/'.length));
    const activity = page.getByTestId('exercise-activity').last();
    await expect(activity).toBeVisible();
    await expect(activity).toContainText(ONE_OFF_PROMPT);
    await expect(page.getByText(ONE_OFF_REFERENCE, { exact: false })).toHaveCount(0);
    await expect(questionBankTrigger(page)).toHaveCount(0);

    await solvePracticeItem(page, {
      answer: ONE_OFF_ANSWER,
      reasoning: ONE_OFF_REASONING,
      reference: ONE_OFF_REFERENCE,
    });
    await expect.poll(async () => (await readAttempts(daemon.dataDir)).length).toBe(1);
    const attempts = (await readAttempts(daemon.dataDir)) as AttemptPayload[];
    expect(attempts[0]).toMatchObject({
      conceptId: expect.any(String),
      mode: 'recall',
      outcome: 'correct',
      sessionId: sessionA,
      stepId: expect.any(String),
    });
    expect(attempts[0]?.exercise).toEqual({
      questionId: expect.any(String),
      questionRevision: 1,
      format: 'answer',
      assistance: 'none',
    });
    await expect(questionBankTrigger(page)).toBeVisible();

    // The private one-off is listed only in its originating session after completion.
    const dialogA = await openQuestionBank(page);
    const privateCard = questionCard(dialogA, ONE_OFF_PROMPT);
    await expect(privateCard).toBeVisible();
    await expect(privateCard).toContainText('Private');
    await expect(privateCard).toContainText('Generated');
    const questionId = await questionIdOfCard(privateCard);
    expect(attempts[0]?.exercise?.questionId).toBe(questionId);
    await expect(
      privateCard.getByRole('button', { name: 'Practice question', exact: true }),
    ).toHaveCount(0);
    await expect(
      privateCard.getByRole('button', { name: 'Repeat question', exact: true }),
    ).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialogA).toHaveCount(0);

    // Another session must not see the private one-off question in its bank.
    const sessionB = await newChatSession(page);
    await expect(page).toHaveURL(new RegExp(`/sessions/${sessionB}$`));
    const dialogB = await openQuestionBank(page);
    await expect(questionCard(dialogB, ONE_OFF_PROMPT)).toHaveCount(0);
    await expect(
      dialogB.getByText('No questions yet. Create one manually or generate candidates.', {
        exact: true,
      }),
    ).toBeVisible();
    expect(provider.chatRequests).toHaveLength(1);
    await page.keyboard.press('Escape');
    await expect(dialogB).toHaveCount(0);

    // Back in the originating session, inspect and explicitly promote the solved revision.
    await openSidebar(page);
    await sessionRow(page, sessionA).click();
    await expect(page).toHaveURL(new RegExp(`/sessions/${sessionA}$`));
    const dialogA2 = await openQuestionBank(page);
    const privateCardA = questionCard(dialogA2, ONE_OFF_PROMPT);
    await expect(privateCardA).toContainText('Private');
    await privateCardA.getByRole('button', { name: 'Inspect', exact: true }).click();
    const detail = dialogA2.getByTestId('exercise-bank-detail');
    await expect(detail).toContainText(ONE_OFF_REFERENCE);
    await detail.getByRole('button', { name: 'Promote to bank', exact: true }).click();
    await expect(dialogA2.getByText('Question promoted to bank', { exact: true })).toBeVisible();
    const approvedCard = questionCard(dialogA2, ONE_OFF_PROMPT);
    await expect(approvedCard).toContainText('Approved');
    await expect(approvedCard).toContainText('Exposed');
    await expect(
      approvedCard.getByRole('button', { name: 'Repeat question', exact: true }),
    ).toBeVisible();
    await expect(
      approvedCard.getByRole('button', { name: 'Practice question', exact: true }),
    ).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialogA2).toHaveCount(0);

    // Promotion makes it reusable from another session, but it never counts as unseen again.
    const sessionC = await newChatSession(page);
    await expect(page).toHaveURL(new RegExp(`/sessions/${sessionC}$`));
    const dialogC = await openQuestionBank(page);
    const reusableCard = questionCard(dialogC, ONE_OFF_PROMPT);
    await expect(reusableCard).toContainText('Approved');
    await expect(reusableCard).toContainText('Exposed');
    await expect(
      reusableCard.getByRole('button', { name: 'Repeat question', exact: true }),
    ).toBeVisible();
    await expect(
      reusableCard.getByRole('button', { name: 'Practice question', exact: true }),
    ).toHaveCount(0);
    expect(provider.chatRequests).toHaveLength(1);
    await expectNoExternalOrSecretLeaks(page, observation, daemon);
  } finally {
    await provider.close();
  }
});
