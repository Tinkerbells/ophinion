import type { Page } from '@playwright/test';
import type { StudyStep } from '../packages/protocol/src/llm/descriptor';
import { StudyResultSchema } from '../packages/protocol/src/llm/schemas';
import {
  configureHttpProvider,
  connectLlm,
  daemonSettingsRequest,
  expect,
  expectNoLeaks,
  expectNoLeaksInDaemonLog,
  grantLocalChat,
  openModels,
  routeLlmWire,
  test,
  type DaemonHandle,
  type FakeProviderServer,
  type FakeStreamChunk,
} from './llm-fixtures';
import {
  openDestination,
  openSidebar,
  reconnectChat,
  sendMessage,
  sessionRow,
  waitForSessionRoute,
} from './llm-helpers';
import { observeNetwork, readAttempts, readConceptIds } from './practice-fixtures';
import {
  answerField,
  askQuestionButton,
  backToAnswerButton,
  controlHeight,
  createFirstConcept,
  expectNoHorizontalScroll,
  sendAnswerButton,
  submitForFeedbackButton,
} from './practice-helpers';

const reference = 'Private reference: the task queue runs after the microtask queue.';
const question = 'Which task runs first?';
const title = 'Event order';
const oneChoice =
  '<Choice label="First task"><Option id="private-timer">Timer</Option><Option id="private-job">Promise</Option><Option id="private-paint">Paint</Option><Option id="private-click">Click</Option></Choice>';
const trace =
  '<CodeTrace label="Read the trace">globalThis.traceExecuted = true;\nconsole.log("Start");</CodeTrace>';
const ordering =
  '<Ordering label="Execution order"><Option id="private-timer">Timer</Option><Option id="private-job">Promise</Option><Option id="private-sync">Stack</Option></Ordering>';
const mixed = `<Markdown>${question}\n\n$P(A) = 1/2$\n\n| Queue | Size |\n| --- | --- |\n| Jobs | 1 |\n\n\`\`\`js\nqueueMicrotask(run);\n\`\`\`</Markdown>`;
const discoveryLabel = 'Allow widget discovery for Alpha Model';
const localLabel = 'Use specialist widgets in this window';

function present(blocks: string) {
  return {
    mode: 'question',
    diagnostic: true,
    document: {
      version: 1,
      source: `<Exercise>${mixed}${blocks}<Submit /><Continue /></Exercise>`,
    },
  };
}

async function openTutor(page: Page, daemon: DaemonHandle) {
  await openModels(page);
  await connectLlm(page, daemon.endpoint, daemon.token);
  const tutor = page.getByRole('switch', {
    name: 'Allow tutor tools for Alpha Model',
    exact: true,
  });
  await expect(tutor).toBeEnabled();
  if ((await tutor.getAttribute('aria-checked')) !== 'true') await tutor.click();
  await expect(tutor).toBeChecked();
}

async function prepare(
  page: Page,
  daemon: DaemonHandle,
  provider: FakeProviderServer,
  specialist = false,
) {
  await configureHttpProvider(daemon, {
    id: 'lesson',
    label: 'Lesson',
    model: 'alpha',
    baseUrl: provider.baseUrl,
    toolsEnabled: true,
  });
  await grantLocalChat(daemon);
  await openTutor(page, daemon);
  const discovery = page.getByRole('switch', { name: discoveryLabel, exact: true });
  await expect(discovery).not.toBeChecked();
  if (specialist) {
    await discovery.click();
    await expect(discovery).toBeChecked();
    await expect(page.getByRole('switch', { name: localLabel })).toBeChecked();
  }
  await openDestination(page, 'Session workspace');
  await createFirstConcept(page, title, reference);
  await expect.poll(() => readConceptIds(daemon.dataDir)).toHaveLength(1);
}

function scripted(provider: FakeProviderServer, blocks: string, lookups = false) {
  const calls = lookups
    ? [
        { name: 'core_ui_search', arguments: { query: 'order' } },
        { name: 'core_ui_describe', arguments: { id: 'ai-tutor/Ordering@1' } },
      ]
    : [];
  provider.responsePlan = ({ index }) => {
    const call =
      calls[index - 1] ??
      (index === calls.length + 1
        ? { name: 'core_learning_present', arguments: present(blocks) }
        : undefined);
    if (call) return { toolCalls: [{ id: `call-${index}`, ...call }] };
    return { text: 'Compare the two queues.' };
  };
}

async function active(pageDaemon: DaemonHandle, sessionId: string): Promise<StudyStep> {
  const result = await daemonSettingsRequest(pageDaemon, 'getActiveStudyStep', { sessionId });
  expect(result.error).toBeNull();
  const { step } = StudyResultSchema.parse(result.result);
  if (!step) throw new Error('Expected a pending question');
  return step;
}

async function ask(page: Page) {
  await sendMessage(page, 'Check what I know about task scheduling.');
  const id = await waitForSessionRoute(page);
  await expect(page.getByText(question, { exact: false }).first()).toBeVisible();
  return id;
}

function splitPresentation(): FakeStreamChunk[] {
  const args = JSON.stringify(present(oneChoice));
  const split = args.indexOf('private-job') + 3;
  return [
    { content: 'Use this probability: $P(' },
    { content: 'A) = 1/2$.\n\n```js\nqueueMicro' },
    { content: 'task(run);\n```\n' },
    {
      tool_calls: [
        {
          index: 0,
          id: 'present-1',
          type: 'function',
          function: { name: 'core_learning_present', arguments: args.slice(0, split) },
        },
      ],
    },
    { tool_calls: [{ index: 0, function: { arguments: args.slice(split) } }] },
  ];
}

for (const stop of [false, true]) {
  test(`split markup stays inert until ${stop ? 'stopped without a question' : 'published as one keyboard-editable question'}`, async ({
    page,
    daemon,
    provider,
  }) => {
    const observation = observeNetwork(page);
    const chunks = splitPresentation();
    provider.streamPlan = ({ index }) => (index === 1 ? { chunks, hold: true } : null);
    await prepare(page, daemon, provider);
    await sendMessage(page, 'Ask one question about a task.');
    const sessionId = await waitForSessionRoute(page);
    await provider.waitForChatRequests(1);
    expect(provider.chatRequests[0]?.tools.map((tool) => tool.name)).not.toContain(
      'core_ui_search',
    );
    for (let i = 0; i < 4; i++) provider.releaseStreamStep(1, i);
    await expect(page.getByText(/Use this probability/).first()).toBeVisible();
    const radio = page.getByRole('radio', { name: 'Timer', exact: true });
    const next = page.getByRole('radio', { name: 'Promise', exact: true });
    await expect(radio).toHaveCount(0);
    await expect(submitForFeedbackButton(page)).toHaveCount(0);
    if (stop) await page.getByRole('button', { name: 'Stop', exact: true }).click();
    provider.releaseStreamStep(1, 4);
    provider.releaseStreamStep(1, 5);
    if (stop) {
      await expect(page.getByText('Stopped', { exact: true })).toBeVisible();
      await page.reload();
      await reconnectChat(page, daemon);
      await expect(page.getByText('Stopped', { exact: true })).toBeVisible();
      await expect(radio).toHaveCount(0);
      await expect(submitForFeedbackButton(page)).toHaveCount(0);
      return;
    }
    await expect(radio).toHaveCount(1);
    await expect(submitForFeedbackButton(page)).toBeDisabled();
    await expect(page.getByText('Jobs', { exact: true }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Copy code' }).first()).toBeVisible();
    await page.context().grantPermissions(['clipboard-write', 'clipboard-read']);
    await page.getByRole('button', { name: 'Copy exercise', exact: true }).click();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toContain(question);
    expect(copied).toContain('1. Timer\n2. Promise\n3. Paint\n4. Click');
    expect(copied).not.toContain('private-job');
    expect(copied).not.toContain(reference);
    const accessible = await page.getByRole('radiogroup', { name: 'First task' }).ariaSnapshot();
    expect(accessible).toMatch(/Timer[\s\S]*Promise[\s\S]*Paint[\s\S]*Click/);
    expect(accessible).not.toContain('private-job');
    expect(accessible).not.toContain(reference);
    await radio.focus();
    await page.keyboard.press('Space');
    await expect(radio).toBeChecked();
    await page.keyboard.press('ArrowDown');
    await expect(next).toBeFocused();
    await expect(next).toBeChecked();
    await expect(radio).not.toBeChecked();
    await askQuestionButton(page).click();
    provider.responsePlan = () => ({ text: 'Consider what happens when the stack clears.' });
    await sendMessage(page, 'Can you clarify this?');
    await expect(
      page.getByText('Consider what happens when the stack clears.').first(),
    ).toBeVisible();
    await backToAnswerButton(page).click();
    await expect(next).toBeChecked();
    const before = await active(daemon, sessionId);
    expect(before.answer).toBeUndefined();
    expect(JSON.stringify(before)).not.toContain('private-job');
    await expectNoLeaks(page, observation, [reference, 'private-job', '<Exercise>']);
    await sendAnswerButton(page).click();
    await expect.poll(async () => (await active(daemon, sessionId)).answer).toBe('2. Promise');
    expect(provider.chatRequests).toHaveLength(2);
    await page.reload();
    await reconnectChat(page, daemon);
    await expect(page.getByText('2. Promise', { exact: true }).first()).toBeVisible();
    expect((await active(daemon, sessionId)).tutorRequest).toEqual(before.tutorRequest);
    await expectNoHorizontalScroll(page);
  });
}

test('two windows resolve the same specialist exercise once across restart and stale submission', async ({
  page,
  daemon,
  provider,
  context,
}) => {
  const wire = await routeLlmWire(page);
  await prepare(page, daemon, provider, true);
  scripted(provider, trace + ordering, true);
  const sessionId = await ask(page);
  const move = page.getByRole('button', { name: 'Move Stack up', exact: true });
  await expect(move).toBeEnabled();
  await expect(submitForFeedbackButton(page)).toBeDisabled();
  const [discovery, description, presentation] = provider.chatRequests;
  expect(JSON.stringify(discovery?.messages)).not.toContain('ai-tutor/Ordering@1');
  expect(discovery?.tools.map((tool) => tool.name).sort()).toEqual([
    'core_learning_get_active_step',
    'core_learning_get_concept',
    'core_learning_get_plan',
    'core_learning_get_progress',
    'core_learning_present',
    'core_learning_propose_assessment',
    'core_ui_describe',
    'core_ui_search',
  ]);
  expect(description?.messages.at(-1)?.content).toContain('ai-tutor/Ordering@1');
  expect(presentation?.messages.at(-1)?.content).toContain('<Ordering');
  expect(presentation?.messages.at(-1)?.content).not.toContain('<Matching');
  expect(await page.evaluate(() => Reflect.has(globalThis, 'traceExecuted'))).toBe(false);
  const before = await active(daemon, sessionId);
  const second = await context.newPage();
  await openTutor(second, daemon);
  const local = second.getByRole('switch', { name: localLabel });
  await local.click();
  await expect(local).not.toBeChecked();
  await openDestination(second, 'Session workspace');
  await openSidebar(second);
  await sessionRow(second, sessionId).click();
  await expect(second.getByText('Widget unavailable').first()).toBeVisible();
  await expect(second.getByText(question, { exact: false }).first()).toBeVisible();
  await expect(second.getByRole('button', { name: 'Move Stack up' })).toHaveCount(0);
  await expect(submitForFeedbackButton(second)).toHaveCount(0);
  const draft = 'A private alternate sequence.';
  await answerField(second).fill(draft);
  await expect(sendAnswerButton(second)).toBeEnabled();
  await move.focus();
  await page.keyboard.press('Enter');
  await move.click();
  await expect(move).toBeDisabled();
  provider.responsePlan = () => ({
    toolCalls: [
      {
        id: 'review',
        name: 'core_learning_propose_assessment',
        arguments: {
          stepId: before.id,
          revision: before.revision + 1,
          outcome: 'partial',
          rationale: 'Compare the two queues.',
        },
      },
    ],
  });
  await submitForFeedbackButton(page).click();
  const answer = '1. Stack\n2. Timer\n3. Promise';
  await expect(page.getByText('Compare the two queues.').first()).toBeVisible();
  await expect(second.getByText(answer, { exact: true }).first()).toBeVisible();
  await expect(second.getByText('Widget unavailable').first()).toBeVisible();
  await expect(second.getByText(/Answer in the composer below/)).toHaveCount(0);
  await expect(sendAnswerButton(second)).toHaveCount(0);
  const after = await active(daemon, sessionId);
  expect(after.answer).toBe(answer);
  expect(after.tutorRequest).toEqual(before.tutorRequest);
  expect(after.selection).toHaveLength(3);
  expect(provider.chatRequests).toHaveLength(4);
  expect(provider.chatRequests[3]?.tools.map((tool) => tool.name)).not.toContain('core_ui_search');
  expect(JSON.stringify(provider.chatRequests)).not.toContain(draft);
  const late = await daemonSettingsRequest(daemon, 'studyAction', {
    kind: 'answer',
    sessionId,
    stepId: before.id,
    revision: before.revision,
    operationId: 'late-answer',
    answer: draft,
  });
  expect(late.error).toMatchObject({ code: 'conflict' });
  await daemon.restart();
  await wire.waitForWelcome(2);
  await expect(page.getByText(answer, { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Move Stack up' })).toHaveCount(0);
  await expect(page.getByText('Widget unavailable')).toHaveCount(0);
  expect(await active(daemon, sessionId)).toEqual(after);
  expect(provider.chatRequests).toHaveLength(4);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
  await page.getByRole('button', { name: 'Confirm partial', exact: true }).click();
  await expect
    .poll(() => readAttempts(daemon.dataDir))
    .toMatchObject([{ stepId: before.id, outcome: 'partial', selfExplanation: answer }]);
  await expect(second.getByRole('button', { name: 'Confirm partial', exact: true })).toHaveCount(0);
  expect(provider.chatRequests).toHaveLength(4);
  await expectNoLeaksInDaemonLog(daemon.dataDir, [
    draft,
    reference,
    question,
    'private-job',
    'traceExecuted',
    '<Exercise>',
    answer,
  ]);
  await second.close();
});

test('quoted controls and rejected handlers leave a readable reply and no live request', async ({
  page,
  daemon,
  provider,
}) => {
  await prepare(page, daemon, provider);
  const quoted = '<Choice><Option>Never a control</Option></Choice>';
  provider.responsePlan = ({ index }) =>
    index === 1
      ? {
          toolCalls: [
            {
              id: 'unsafe',
              name: 'core_learning_present',
              arguments: present('<Input label="Answer" onPress="confirm" />'),
            },
          ],
        }
      : { text: `Example only: \`${quoted}\`` };
  await sendMessage(page, 'Show me the notation.');
  const sessionId = await waitForSessionRoute(page);
  await expect(page.getByText(quoted, { exact: false }).first()).toBeVisible();
  await expect(page.getByRole('radio')).toHaveCount(0);
  await expect(sendAnswerButton(page)).toHaveCount(0);
  const result = await daemonSettingsRequest(daemon, 'getActiveStudyStep', { sessionId });
  expect(result.error).toBeNull();
  expect(StudyResultSchema.parse(result.result).step).toBeUndefined();
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
});

test('a worked example offers a hint draft, a deliberate reveal and one extended answer', async ({
  page,
  daemon,
  provider,
}) => {
  await prepare(page, daemon, provider);
  const source =
    '<Exercise><Markdown>A queue has a **first** item.</Markdown><Example>Item A enters before B. A leaves first.</Example><Markdown>Which item leaves a stack first?</Markdown><Hint /><Reveal /><Answer label="Explain your reasoning" /><Submit /><Continue /></Exercise>';
  provider.responsePlan = () => ({
    toolCalls: [
      {
        id: 'explanation',
        name: 'core_learning_present',
        arguments: { mode: 'explain', document: { version: 1, source } },
      },
    ],
  });
  await sendMessage(page, 'Teach me about queues.');
  const id = await waitForSessionRoute(page);
  const explanation = page.getByRole('textbox', { name: 'Explain your reasoning', exact: true });
  await expect(explanation).toBeVisible();
  await expect(
    page.getByText('Item A enters before B. A leaves first.', { exact: true }),
  ).toHaveCount(1);
  await expect(page.getByText(reference, { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Hint', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toHaveValue(
    'Give me a hint for this question.',
  );
  await backToAnswerButton(page).click();
  await page.getByRole('button', { name: 'Reveal reference', exact: true }).click();
  await expect(page.getByText(reference, { exact: true })).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Reveal reference', exact: true })).toHaveCount(0);
  const answer = '/review is text here. ' + 'The last item comes off first. '.repeat(11).trim();
  await explanation.fill(answer);
  await sendAnswerButton(page).click();
  await expect.poll(async () => (await active(daemon, id)).answer).toBe(answer);
  await expect(explanation).toHaveCount(0);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
  expect(provider.chatRequests).toHaveLength(1);
});

test.describe('compact learner controls', () => {
  test.use({ viewport: { width: 390, height: 700 }, hasTouch: true });

  test('short answers enforce the limit and keep long code inside the message', async ({
    page,
    daemon,
    provider,
  }) => {
    await prepare(page, daemon, provider);
    scripted(
      provider,
      `<Markdown>\n\n$$${'a+'.repeat(64)}b$$\n\n\`\`\`js\nconst value = "${'x'.repeat(250)}";\n\`\`\`</Markdown><Input label="First callback" />`,
    );
    const id = await ask(page);
    const field = page.getByRole('textbox', { name: 'First callback', exact: true });
    await field.fill('x'.repeat(257));
    await expect(sendAnswerButton(page)).toBeDisabled();
    await expectNoHorizontalScroll(page);
    await field.fill('x'.repeat(256));
    await sendAnswerButton(page).tap();
    await expect.poll(async () => (await active(daemon, id)).answer).toBe('x'.repeat(256));
    await expectNoHorizontalScroll(page);
    expect(provider.chatRequests).toHaveLength(1);
  });
  test('multiple choices remain editable and only submit deliberately', async ({
    page,
    daemon,
    provider,
  }) => {
    await prepare(page, daemon, provider);
    scripted(
      provider,
      oneChoice.replaceAll('Choice', 'MultiChoice').replace('First task', 'Select all tasks'),
    );
    const id = await ask(page);
    const timer = page.getByRole('checkbox', { name: 'Timer', exact: true });
    const promise = page.getByRole('checkbox', { name: 'Promise', exact: true });
    expect(await controlHeight(timer)).toBeGreaterThanOrEqual(44);
    await timer.tap();
    await promise.focus();
    await page.keyboard.press('Space');
    await expect(promise).toBeChecked();
    expect(await controlHeight(submitForFeedbackButton(page))).toBeGreaterThanOrEqual(44);
    expect(await controlHeight(sendAnswerButton(page))).toBeGreaterThanOrEqual(44);
    await timer.tap();
    await expect(timer).not.toBeChecked();
    await expectNoHorizontalScroll(page);
    await timer.tap();
    await sendAnswerButton(page).tap();
    await expect.poll(async () => (await active(daemon, id)).answer).toBe('1. Timer\n2. Promise');
    expect(provider.chatRequests).toHaveLength(1);
    await expectNoHorizontalScroll(page);
  });

  test('revocation from another window refuses a stale selection and restores manual input', async ({
    page,
    daemon,
    provider,
  }) => {
    await prepare(page, daemon, provider, true);
    scripted(provider, ordering);
    const id = await ask(page);
    await page.getByRole('button', { name: 'Keep this order', exact: true }).tap();
    await expect(submitForFeedbackButton(page)).toBeEnabled();
    const revoked = await daemonSettingsRequest(daemon, 'setTutorAccess', {
      modelId: 'lesson/alpha',
      enabled: true,
      discoverWidgets: false,
    });
    expect(revoked.error).toBeNull();
    await submitForFeedbackButton(page).tap();
    await expect(answerField(page)).toBeVisible();
    await expect(submitForFeedbackButton(page)).toHaveCount(0);
    expect((await active(daemon, id)).answer).toBeUndefined();
    expect(provider.chatRequests).toHaveLength(1);
    expect(await readAttempts(daemon.dataDir)).toEqual([]);
  });

  test('a revoked specialist becomes a readable manual question without a paid continuation', async ({
    page,
    daemon,
    provider,
  }) => {
    await prepare(page, daemon, provider, true);
    scripted(provider, ordering);
    const id = await ask(page);
    const keep = page.getByRole('button', { name: 'Keep this order', exact: true });
    await expect(keep).toBeEnabled();
    expect(await controlHeight(keep)).toBeGreaterThanOrEqual(44);
    const move = page.getByRole('button', { name: 'Move Stack up', exact: true });
    expect(await controlHeight(move)).toBeGreaterThanOrEqual(44);
    await move.tap();
    await expect(submitForFeedbackButton(page)).toBeEnabled();
    await openDestination(page, 'Models');
    const discovery = page.getByRole('switch', { name: discoveryLabel, exact: true });
    await expect(discovery).toBeChecked();
    await discovery.tap();
    await expect(discovery).not.toBeChecked();
    await openDestination(page, 'Session workspace');
    await expect(move).toHaveCount(0);
    await expect(page.getByText('Widget unavailable').first()).toBeVisible();
    await expect(submitForFeedbackButton(page)).toHaveCount(0);
    await expect(answerField(page)).toBeVisible();
    await answerField(page).fill('Stack, Promise, Timer');
    await sendAnswerButton(page).tap();
    await expect.poll(async () => (await active(daemon, id)).answer).toBe('Stack, Promise, Timer');
    expect((await active(daemon, id)).selection).toBeUndefined();
    await expectNoHorizontalScroll(page);
    expect(provider.chatRequests).toHaveLength(1);
    expect(await readAttempts(daemon.dataDir)).toEqual([]);
  });

  test('matching does not require dragging or accept incomplete pairs', async ({
    page,
    daemon,
    provider,
  }) => {
    await prepare(page, daemon, provider, true);
    scripted(
      provider,
      '<Matching label="Match events"><Option id="a">Promise</Option><Option id="b">Timer</Option><Target id="c">Task</Target><Target id="d">Microtask</Target></Matching>',
    );
    const id = await ask(page);
    for (const [left, target] of [
      ['Promise', 'Microtask'],
      ['Timer', 'Task'],
    ] as const) {
      await expect(sendAnswerButton(page)).toBeDisabled();
      const button = page.getByRole('button', { name: `${left}: Not matched`, exact: true });
      await expect(button).toBeEnabled();
      expect(await controlHeight(button)).toBeGreaterThanOrEqual(44);
      await button.tap();
      await page.getByRole('option', { name: target, exact: true }).tap();
      await expectNoHorizontalScroll(page);
    }
    await sendAnswerButton(page).tap();
    await expect
      .poll(async () => (await active(daemon, id)).answer)
      .toBe('1. Promise -> 2. Microtask\n2. Timer -> 1. Task');
    expect(provider.chatRequests).toHaveLength(1);
  });
});
