import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import {
  ChatSessionsSnapshotSchema,
  ChatSessionSummarySchema,
  ChatTranscriptEventSchema,
  ChatTranscriptSnapshotSchema,
  ExerciseResultSchema,
  type ExerciseResult,
  type ExercisePin,
  StudyResultSchema,
  type ChatStudyMessage,
  type ChatTranscriptSnapshot,
  type StudyAction,
  type StudyConfirmRequest,
  type StudyResult,
  type StudyStep,
} from '@ophinion/protocol/llm';
import { RUNTIME_PROTOCOL_VERSION, RUNTIME_WELCOME_TYPE } from '@ophinion/protocol/runtime';
import { createDaemonRuntime, type DaemonRuntime } from './composition.js';

const TOKEN = 'study-integration-token';
const SESSION_ID = 'manual-study-session';
const HTML_ID = 'html-parsing';
const CSS_ID = 'css-cascade';
const WW2_ID = 'ww2-causes';
const HTML_TITLE = 'HTML parsing';
const CSS_TITLE = 'CSS cascade';
const WW2_TITLE = 'Causes of WW2';
const HTML_DESCRIPTION = 'Browsers tokenize HTML and build a DOM tree.';
const CSS_DESCRIPTION = 'The cascade resolves competing CSS declarations.';
const ANSWER = 'Tokens become element nodes and text nodes in a DOM tree.';
const SETTINGS_REQUEST = 'llm.settings.request';
const SETTINGS_RESPONSE = 'llm.settings.response';
const TRANSCRIPT_UPDATE = 'llm.chatTranscript.update';
const GRAPH_UPDATE = 'learning.graph.update';
const PLAN_UPDATE = 'learning.plan.update';

type Wire = Record<string, unknown>;

interface Waiter {
  predicate: (message: Wire) => boolean;
  resolve: (message: Wire) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

function isRecord(value: unknown): value is Wire {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function payloadOf(message: Wire): Wire {
  return isRecord(message.payload) ? message.payload : {};
}

function rawDataToText(data: Buffer | ArrayBuffer | Buffer[]): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

class WireClient {
  readonly ws: WebSocket;
  private readonly inbox: Wire[] = [];
  private readonly waiters: Waiter[] = [];
  private readonly openPromise: Promise<void>;

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on('error', () => undefined);
    this.openPromise = new Promise<void>((resolveOpen, rejectOpen) => {
      this.ws.once('open', () => resolveOpen());
      this.ws.once('error', (error) => rejectOpen(error));
    });
    this.ws.on('message', (data: Buffer | ArrayBuffer | Buffer[]) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawDataToText(data));
      } catch {
        return;
      }
      if (!isRecord(parsed)) return;
      this.receive(parsed);
    });
    this.ws.on('close', (code: number) => {
      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`Connection closed (${code}) before expected message`));
      }
    });
  }

  async connected(): Promise<void> {
    await this.openPromise;
  }

  send(message: unknown): void {
    this.ws.send(JSON.stringify(message));
  }

  next(predicate: (message: Wire) => boolean = () => true, timeoutMs = 3000): Promise<Wire> {
    const existingIndex = this.inbox.findIndex(predicate);
    if (existingIndex >= 0) {
      const [existing] = this.inbox.splice(existingIndex, 1);
      if (existing !== undefined) return Promise.resolve(existing);
    }
    return new Promise<Wire>((resolveMessage, rejectMessage) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((waiter) => waiter.timer === timer);
        if (index >= 0) this.waiters.splice(index, 1);
        rejectMessage(new Error('Timed out waiting for wire message'));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve: resolveMessage, reject: rejectMessage, timer });
    });
  }

  hasMessage(predicate: (message: Wire) => boolean): boolean {
    return this.inbox.some(predicate);
  }

  close(): void {
    this.ws.close();
  }

  private receive(message: Wire): void {
    this.inbox.push(message);
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (let index = 0; index < this.waiters.length; index += 1) {
        const waiter = this.waiters[index];
        if (waiter === undefined) continue;
        const messageIndex = this.inbox.findIndex(waiter.predicate);
        if (messageIndex < 0) continue;
        const [matched] = this.inbox.splice(messageIndex, 1);
        clearTimeout(waiter.timer);
        this.waiters.splice(index, 1);
        index -= 1;
        progressed = true;
        if (matched !== undefined) waiter.resolve(matched);
      }
    }
  }
}

const runtimes: DaemonRuntime[] = [];
const dataDirs: string[] = [];
const clients: WireClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) {
    try {
      client.close();
    } catch {
      // Already closed.
    }
  }
  for (const runtime of runtimes.splice(0)) {
    await runtime.stop().catch(() => undefined);
  }
  await Promise.all(dataDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

let idCounter = 0;
function nextId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${idCounter}`;
}

function operationId(label: string): string {
  return nextId(`op-${label}`);
}

async function makeDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-study-'));
  dataDirs.push(dir);
  return dir;
}

async function startDaemon(
  existingDir?: string,
): Promise<{ runtime: DaemonRuntime; dataDir: string; url: string }> {
  const dataDir = existingDir ?? (await makeDataDir());
  const runtime = await createDaemonRuntime({ dataDir, token: TOKEN });
  runtimes.push(runtime);
  const address = await runtime.start();
  return { runtime, dataDir, url: address.url };
}

async function connectAuthenticated(url: string, clientId: string): Promise<WireClient> {
  const client = new WireClient(url);
  clients.push(client);
  await client.connected();
  client.send({
    type: 'runtime.hello',
    requestId: nextId('hello'),
    clientId,
    token: TOKEN,
    protocolVersion: RUNTIME_PROTOCOL_VERSION,
  });
  const welcome = await client.next((message) => message.type === RUNTIME_WELCOME_TYPE);
  expect(payloadOf(welcome).protocolVersion).toBe(RUNTIME_PROTOCOL_VERSION);
  return client;
}

function sendSettings(client: WireClient, requestId: string, action: string, args: unknown): void {
  client.send({ type: SETTINGS_REQUEST, requestId, action, args });
}

function awaitSettings(client: WireClient, requestId: string): Promise<Wire> {
  return client.next(
    (message) => message.type === SETTINGS_RESPONSE && payloadOf(message).requestId === requestId,
  );
}

async function settingsRequest(client: WireClient, action: string, args: unknown): Promise<Wire> {
  const requestId = nextId(action);
  sendSettings(client, requestId, action, args);
  return payloadOf(await awaitSettings(client, requestId));
}

function expectStudyOk(response: Wire, context: string): StudyResult {
  expect(response.error, context).toBeNull();
  return StudyResultSchema.parse(response.result);
}

function sendStudy(client: WireClient, requestId: string, action: StudyAction): void {
  sendSettings(client, requestId, 'studyAction', action);
}

async function study(client: WireClient, action: StudyAction): Promise<StudyResult> {
  const requestId = nextId(`study-${action.kind}`);
  sendStudy(client, requestId, action);
  return expectStudyOk(payloadOf(await awaitSettings(client, requestId)), action.kind);
}

async function studyRaw(client: WireClient, action: StudyAction): Promise<Wire> {
  const requestId = nextId(`study-${action.kind}`);
  sendStudy(client, requestId, action);
  return payloadOf(await awaitSettings(client, requestId));
}

async function activeStep(client: WireClient, sessionId?: string): Promise<StudyResult> {
  const args = sessionId === undefined ? {} : { sessionId };
  return expectStudyOk(
    await settingsRequest(client, 'getActiveStudyStep', args),
    'getActiveStudyStep',
  );
}

function requireStep(result: StudyResult, context: string): StudyStep {
  expect(result.step, context).toBeDefined();
  return result.step as StudyStep;
}

async function subscribe(
  client: WireClient,
  prefix: string,
  args: unknown,
): Promise<{ subscriptionId: string; snapshot: Wire; sync: Wire }> {
  const requestId = nextId(`subscribe-${prefix}`);
  client.send({ type: `${prefix}.sync.request`, requestId, args, subscribe: {} });
  const frame = await client.next(
    (message) =>
      message.type === `${prefix}.sync.response` && payloadOf(message).requestId === requestId,
  );
  const payload = payloadOf(frame);
  expect(payload.error).toBeNull();
  expect(typeof payload.subscriptionId).toBe('string');
  if (!isRecord(payload.snapshot)) throw new TypeError('Sync response is missing a snapshot');
  const sync = isRecord(payload.sync) ? payload.sync : {};
  return { subscriptionId: payload.subscriptionId as string, snapshot: payload.snapshot, sync };
}

async function readTranscript(
  client: WireClient,
  sessionId: string,
): Promise<ChatTranscriptSnapshot> {
  const requestId = nextId('read-transcript');
  client.send({
    type: 'llm.chatTranscript.sync.request',
    requestId,
    args: { sessionId },
  });
  const frame = await client.next(
    (message) =>
      message.type === 'llm.chatTranscript.sync.response' &&
      payloadOf(message).requestId === requestId,
  );
  const payload = payloadOf(frame);
  expect(payload.error).toBeNull();
  return ChatTranscriptSnapshotSchema.parse(payload.snapshot);
}

let graphTransactionCounter = 0;
async function graphTransaction(client: WireClient, intent: unknown): Promise<number> {
  graphTransactionCounter += 1;
  const requestId = nextId('graph-transaction');
  client.send({
    type: 'learning.graph.transaction.request',
    requestId,
    clientId: 'study-integration-seed',
    transactionId: graphTransactionCounter,
    args: {},
    intent,
  });
  const frame = await client.next(
    (message) =>
      message.type === 'learning.graph.transaction.response' &&
      payloadOf(message).requestId === requestId,
  );
  const payload = payloadOf(frame);
  expect(payload.error).toBeNull();
  expect(payload.status).toBe('accepted');
  expect(typeof payload.syncId).toBe('number');
  return payload.syncId as number;
}

function collectionValues(snapshot: Wire): Wire[] {
  const items = snapshot.items;
  if (!Array.isArray(items)) throw new TypeError('Collection snapshot is missing items');
  return items.map((item) => {
    const value = isRecord(item) ? item.value : undefined;
    if (!isRecord(value)) throw new TypeError('Collection snapshot item is malformed');
    return value;
  });
}

function updateEvent(message: Wire): Wire {
  const event = payloadOf(message).event;
  if (!isRecord(event)) throw new TypeError('Sync update is missing event');
  return event;
}

function upsertedValues(message: Wire): Wire[] {
  const upserts = updateEvent(message).upserts;
  if (!Array.isArray(upserts)) return [];
  return upserts.map((entry) => {
    const value = isRecord(entry) ? entry.value : undefined;
    if (!isRecord(value)) throw new TypeError('Sync upsert is malformed');
    return value;
  });
}

function removedIds(message: Wire): string[] {
  const removals = updateEvent(message).removals;
  if (!Array.isArray(removals)) return [];
  return removals.flatMap((entry) =>
    isRecord(entry) && typeof entry.id === 'string' ? [entry.id] : [],
  );
}

async function awaitStudyUpdate(
  client: WireClient,
  sessionId: string,
  predicate: (step: StudyStep) => boolean,
): Promise<{ step: StudyStep; message: ChatStudyMessage; session: Wire; frame: Wire }> {
  const frame = await client.next((message) => {
    if (message.type !== TRANSCRIPT_UPDATE) return false;
    const event = payloadOf(message).event;
    if (!isRecord(event) || event.kind !== 'study') return false;
    if (!isRecord(event.session) || event.session.id !== sessionId) return false;
    const card = event.message;
    if (!isRecord(card) || card.role !== 'study' || !isRecord(card.step)) return false;
    return predicate(card.step as unknown as StudyStep);
  });
  const event = ChatTranscriptEventSchema.parse(payloadOf(frame).event);
  if (event.kind !== 'study') throw new Error('Expected a study transcript event');
  return {
    step: event.message.step,
    message: event.message,
    session: event.session,
    frame,
  };
}

async function readJournal(dataDir: string): Promise<Wire[]> {
  let content: string;
  try {
    content = await readFile(join(dataDir, 'learning', 'journal.jsonl'), 'utf8');
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return [];
    throw error;
  }
  return content
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) throw new TypeError('Learning journal line is not an object');
      return parsed;
    });
}

interface JournalAttempt {
  syncId: number;
  payload: Wire;
  record: Wire;
}

function journalAttempts(records: readonly Wire[]): JournalAttempt[] {
  const attempts: JournalAttempt[] = [];
  for (const record of records) {
    const events = Array.isArray(record.events) ? record.events : [];
    for (const event of events) {
      if (!isRecord(event) || event.type !== 'attempt.recorded') continue;
      if (!isRecord(event.payload) || typeof record.syncId !== 'number') continue;
      attempts.push({ syncId: record.syncId, payload: event.payload, record });
    }
  }
  return attempts;
}

function exerciseRequest(input: Wire, step?: StudyStep): Wire {
  return {
    sessionId: SESSION_ID,
    operationId: operationId('exercise'),
    ...(step ? { stepId: step.id, revision: step.revision } : {}),
    ...input,
  };
}
async function exercise(
  client: WireClient,
  input: Wire,
  step?: StudyStep,
): Promise<ExerciseResult> {
  const response = await settingsRequest(client, 'exerciseAction', exerciseRequest(input, step));
  expect(response.error, `${String(input.kind)}: ${JSON.stringify(response.error)}`).toBeNull();
  return ExerciseResultSchema.parse(response.result);
}
async function exerciseStep(client: WireClient, input: Wire, step?: StudyStep): Promise<StudyStep> {
  const result = await exercise(client, input, step);
  expect(result.step?.exercise).toBeDefined();
  return result.step!;
}
async function refuseExercise(client: WireClient, input: Wire, step?: StudyStep): Promise<void> {
  const response = await settingsRequest(client, 'exerciseAction', exerciseRequest(input, step));
  expect(response.error).toMatchObject({ code: 'conflict' });
}
async function question(client: WireClient, conceptId: string, fields: Wire): Promise<ExercisePin> {
  await graphTransaction(client, {
    kind: 'upsertConcept',
    concept: { id: conceptId, title: conceptId, topic: 'frontend' },
  });
  const draft = {
    conceptId,
    mode: 'recall',
    format: 'answer',
    prompt: `Explain ${conceptId}`,
    reference: `Private solution for ${conceptId}`,
    ...fields,
  };
  const result = await exercise(client, { kind: 'save', draft });
  const { questionId, questionRevision } = result.questions![0]!;
  return { questionId, questionRevision };
}

test('exercise reasoning resumes across clients, survives mode removal and only a confirmed rating changes the plan', async () => {
  const { runtime, url, dataDir } = await startDaemon();
  const a = await connectAuthenticated(url, 'exercise-a');
  const b = await connectAuthenticated(url, 'exercise-b');
  const pin = await question(a, HTML_ID, {
    format: 'choice',
    options: ['Tokens', 'Pixels'],
    key: [1],
    hint: 'Consider parsing.',
    reasoning: ['What is the input?', 'What is built?', 'Why in that order?'],
  });
  const first = await exerciseStep(a, { kind: 'start', pin });
  expect(first.exercise?.modeOwner).toBe('exercise-modes');
  await subscribe(b, 'llm.chatTranscript', { sessionId: SESSION_ID });
  const hinted = await exerciseStep(a, { kind: 'hint' }, first);
  const block = hinted.exercise!.items[0]!.document.blocks.find((entry) => entry.kind === 'choice');
  if (!block || block.kind !== 'choice') throw new Error('Missing choice');
  const choice = await exerciseStep(
    a,
    { kind: 'respond', answer: '', selection: [block.options[0]!.id] },
    hinted,
  );
  expect(choice.exercise?.stage).toBe('reasoning');
  await refuseExercise(b, { kind: 'rate', outcome: 'correct' }, choice);
  await refuseExercise(b, { kind: 'inspect', pin, sessionId: 'other-session' });
  await refuseExercise(b, { kind: 'start', pin, repeat: true, sessionId: 'other-session' });
  const bypass = await studyRaw(b, {
    kind: 'reveal',
    sessionId: SESSION_ID,
    operationId: operationId('reveal'),
    stepId: choice.id,
    revision: choice.revision,
  });
  expect(bypass.error).toMatchObject({ code: 'conflict' });
  const one = await exerciseStep(a, { kind: 'respond', answer: 'HTML bytes' }, choice);
  await refuseExercise(b, { kind: 'respond', answer: 'Stale' }, choice);
  const two = await exerciseStep(a, { kind: 'respond', answer: 'A tree' }, one);
  const update = await awaitStudyUpdate(b, SESSION_ID, (step) => step.revision === two.revision);
  expect(update.step.exercise?.part).toBe(2);
  expect(JSON.stringify(update)).not.toContain('Private solution');
  b.close();
  const c = await connectAuthenticated(url, 'exercise-c');
  const resumed = (await activeStep(c, SESSION_ID)).step!;
  expect(resumed).toEqual(two);
  expect(journalAttempts(await readJournal(dataDir))).toEqual([]);
  await runtime.pluginHost.disable('exercise-modes');
  const feedback = await exerciseStep(
    c,
    { kind: 'respond', answer: 'Parsing precedes construction.' },
    resumed,
  );
  expect(feedback.exercise?.notice).toContain('manually');
  expect(feedback.exercise?.items[0]?.feedback?.verdict).toBe('correct');
  expect(feedback.exercise?.modeOwner).toBeUndefined();
  const disputed = await exerciseStep(c, { kind: 'dispute' }, feedback);
  expect((await exercise(a, { kind: 'list' })).questions?.[0]?.status).toBe('disputed');
  expect(journalAttempts(await readJournal(dataDir))).toEqual([]);
  const rate = exerciseRequest({ kind: 'rate', outcome: 'correct' }, disputed);
  const [left, right] = await Promise.all([exercise(a, rate), exercise(c, rate)]);
  expect(left.step).toEqual(right.step);
  expect(left.step?.phase).toBe('completed');
  await refuseExercise(a, { ...rate, outcome: 'incorrect' });
  expect(journalAttempts(await readJournal(dataDir))).toMatchObject([
    {
      payload: {
        mode: 'recall',
        selfExplanation: 'HTML bytes\nA tree\nParsing precedes construction.',
        exercise: { ...pin, assistance: 'hint', format: 'choice' },
      },
    },
  ]);
  expect(runtime.learning.studyEligible(HTML_ID)).toBe(false);
  expect(runtime.llm.taskStore.list()).toHaveLength(0);
});

test('a crash after the first test receipt advances only that review; stale confirmations cannot rate a second item', async () => {
  const { runtime, url, dataDir } = await startDaemon();
  const a = await connectAuthenticated(url, 'test-a');
  const b = await connectAuthenticated(url, 'test-b');
  for (const id of [HTML_ID, CSS_ID, WW2_ID]) await question(a, id, {});
  let step = await exerciseStep(a, { kind: 'test', count: 3 });
  for (const index of [0, 1, 2]) {
    step = await exerciseStep(a, { kind: 'navigate', index }, step);
    step = await exerciseStep(a, { kind: 'respond', answer: `Response ${index}` }, step);
  }
  const first = step.exercise!.items[0]!;
  const pin = { questionId: first.questionId, questionRevision: first.questionRevision };
  await refuseExercise(b, { kind: 'inspect', pin, sessionId: 'another' });
  await refuseExercise(b, { kind: 'hint' }, step);
  await refuseExercise(b, { kind: 'rate', outcome: 'correct' }, step);
  expect(JSON.stringify(await readTranscript(b, SESSION_ID))).not.toContain('Private solution');
  const summary = await exerciseStep(a, { kind: 'finishTest' }, step);
  expect(summary.exercise?.items.map((item) => item.feedback?.verdict)).toEqual([
    'pending',
    'pending',
    'pending',
  ]);
  const review = await exerciseStep(b, { kind: 'review' }, summary);
  expect(journalAttempts(await readJournal(dataDir))).toEqual([]);
  const committed = await runtime.learning.confirmStudyStep({
    stepId: `${step.id}:0`,
    revision: review.revision,
    conceptVersion: first.conceptVersion,
    attempt: {
      sessionId: SESSION_ID,
      conceptId: first.conceptId,
      mode: first.mode,
      outcome: 'correct',
      selfExplanation: first.answer,
      exercise: { ...pin, format: first.format, assistance: first.assistance },
    },
  });
  expect(committed.status).toBe('accepted');
  a.close();
  b.close();
  await runtime.stop();
  const restarted = await startDaemon(dataDir);
  const c = await connectAuthenticated(restarted.url, 'test-c');
  const recovered = (await activeStep(c, SESSION_ID)).step!;
  expect(recovered.exercise).toMatchObject({ stage: 'review', index: 1 });
  expect(recovered.exercise?.items.map((item) => item.rating)).toEqual([
    'correct',
    undefined,
    undefined,
  ]);
  expect((await exercise(c, { kind: 'rate', outcome: 'correct' }, review)).step).toEqual(recovered);
  await refuseExercise(c, { kind: 'rate', outcome: 'partial' }, review);
  const invalid = recovered.exercise!.items[1]!;
  await graphTransaction(c, {
    kind: 'upsertConcept',
    concept: { id: invalid.conceptId, title: 'Updated meaning', description: 'New material' },
  });
  await refuseExercise(c, { kind: 'rate', outcome: 'partial' }, recovered);
  const third = await exerciseStep(c, { kind: 'dismiss' }, recovered);
  const rating = exerciseRequest({ kind: 'rate', outcome: 'partial' }, third);
  const final = await exerciseStep(c, rating);
  expect(final.exercise?.stage).toBe('finished');
  expect((await exercise(c, rating)).step).toEqual(final);
  expect(
    journalAttempts(await readJournal(dataDir)).map((entry) => entry.payload.conceptId),
  ).toEqual([first.conceptId, third.exercise!.items[2]!.conceptId]);
});

test('empty and exhausted banks keep manual recall available; a repeat never becomes blind after solution inspection', async () => {
  const { runtime, url, dataDir } = await startDaemon();
  const client = await connectAuthenticated(url, 'bank-repeat');
  await refuseExercise(client, { kind: 'start' });
  const pin = await question(client, HTML_ID, {});
  await exercise(client, { kind: 'inspect', pin });
  await refuseExercise(client, { kind: 'start' });
  const manual = await study(client, {
    kind: 'start',
    sessionId: 'manual-fallback',
    action: 'learn',
    operationId: operationId('manual'),
  });
  expect(manual.step?.conceptId).toBe(HTML_ID);
  const first = await exerciseStep(client, { kind: 'test', count: 1, repeat: true });
  expect(first.exercise?.items[0]).toMatchObject({ ...pin, repeat: true, assistance: 'none' });
  const second = await question(client, CSS_ID, {});
  const another = await exerciseStep(client, {
    kind: 'start',
    repeat: true,
    sessionId: 'parallel',
  });
  expect(another.exercise?.items[0]).toMatchObject({ ...second, repeat: false });
  const answer = await exerciseStep(
    client,
    { kind: 'respond', answer: 'Tokens form the tree.' },
    first,
  );
  expect(JSON.stringify(answer)).not.toContain('Private solution');
  const summary = await exerciseStep(client, { kind: 'finishTest' }, answer);
  expect(summary.exercise?.items[0]?.assistance).toBe('revealed');
  const review = await exerciseStep(client, { kind: 'review' }, summary);
  await exerciseStep(client, { kind: 'rate', outcome: 'partial' }, review);
  expect(journalAttempts(await readJournal(dataDir))).toMatchObject([
    { payload: { exercise: { ...pin, assistance: 'revealed' } } },
  ]);
  expect(runtime.llm.taskStore.list()).toHaveLength(0);
});

test('a blind repeat masks released answers on other clients and restores history after cancellation', async () => {
  const { url, dataDir } = await startDaemon();
  const a = await connectAuthenticated(url, 'history-a');
  const b = await connectAuthenticated(url, 'history-b');
  const pin = await question(a, HTML_ID, {});
  const practice = await exerciseStep(a, { kind: 'start', pin });
  const response = exerciseRequest({ kind: 'respond', answer: 'Previous explanation' }, practice);
  const feedback = await exerciseStep(a, response);
  await exerciseStep(a, { kind: 'rate', outcome: 'partial' }, feedback);
  const history = async () => JSON.stringify(await readTranscript(b, SESSION_ID));
  expect(await history()).toContain('Private solution');
  const test = await exerciseStep(a, { kind: 'test', count: 1, repeat: true });
  for (const snapshot of [await history(), JSON.stringify(await exercise(b, response))]) {
    expect(snapshot).not.toMatch(/Private solution|Previous explanation/);
  }
  await exerciseStep(b, { kind: 'cancel' }, test);
  expect(await history()).toContain('Private solution');
  expect(journalAttempts(await readJournal(dataDir))).toMatchObject([
    { payload: { outcome: 'partial', exercise: pin } },
  ]);
});

test('source withdrawal redacts saved work and operation replay, without blocking dismissal', async () => {
  const { url, dataDir } = await startDaemon();
  const client = await connectAuthenticated(url, 'source-reader');
  const pin = await question(client, HTML_ID, {
    source: 'Manual, section 5',
    prompt: 'Licensed question',
  });
  const first = await exerciseStep(client, { kind: 'start', pin });
  const answer = exerciseRequest({ kind: 'respond', answer: 'Original response' }, first);
  const submitted = await exerciseStep(client, answer);
  expect(submitted.exercise?.items[0]?.feedback?.reference).toContain('Private solution');
  await exercise(client, { kind: 'retire', pin });
  for (const projection of [
    await readTranscript(client, SESSION_ID),
    await activeStep(client, SESSION_ID),
    await exercise(client, answer),
  ]) {
    expect(JSON.stringify(projection)).not.toMatch(
      /Licensed question|Private solution|Original response|Manual, section/,
    );
    expect(JSON.stringify(projection)).toContain('Source withdrawn');
  }
  await refuseExercise(client, { kind: 'rate', outcome: 'correct' }, submitted);
  await refuseExercise(client, { kind: 'transfer' }, submitted);
  expect((await exerciseStep(client, { kind: 'dismiss' }, submitted)).phase).toBe('skipped');
  expect(journalAttempts(await readJournal(dataDir))).toEqual([]);
});

test('manual study journey with two clients survives restart, records one journal outcome and diagnoses', async () => {
  const dataDir = await makeDataDir();
  const first = await startDaemon(dataDir);
  const clientA = await connectAuthenticated(first.url, 'study-a');
  const clientB = await connectAuthenticated(first.url, 'study-b');

  await graphTransaction(clientA, {
    kind: 'upsertConcept',
    concept: {
      id: HTML_ID,
      title: HTML_TITLE,
      description: HTML_DESCRIPTION,
      topic: 'frontend',
    },
  });
  await graphTransaction(clientA, {
    kind: 'upsertConcept',
    concept: {
      id: CSS_ID,
      title: CSS_TITLE,
      description: CSS_DESCRIPTION,
      topic: 'frontend',
    },
  });
  await graphTransaction(clientA, {
    kind: 'setPrerequisites',
    conceptId: CSS_ID,
    prerequisites: [HTML_ID],
  });
  await graphTransaction(clientA, {
    kind: 'upsertConcept',
    concept: {
      id: WW2_ID,
      title: WW2_TITLE,
      description: 'Trace the causes of the Second World War.',
      topic: 'history',
    },
  });

  const graphSubA = await subscribe(clientA, 'learning.graph', {});
  const graphSubB = await subscribe(clientB, 'learning.graph', {});
  const planSubA = await subscribe(clientA, 'learning.plan', {});
  await subscribe(clientB, 'learning.plan', {});
  await subscribe(clientA, 'llm.chatSessions', {});
  await subscribe(clientB, 'llm.chatSessions', {});

  expect(graphSubA.sync.headSyncId).toBe(planSubA.sync.headSyncId);
  expect(collectionValues(planSubA.snapshot).map((item) => item.conceptId)).toEqual([
    HTML_ID,
    WW2_ID,
  ]);
  expect(collectionValues(graphSubB.snapshot).map((item) => item.id)).toEqual([
    HTML_ID,
    CSS_ID,
    WW2_ID,
  ]);

  const startAction: StudyAction = {
    sessionId: SESSION_ID,
    operationId: operationId('start-learn'),
    kind: 'start',
    action: 'learn',
  };
  const started = await study(clientA, startAction);
  const firstStep = requireStep(started, 'started step');
  expect(firstStep).toMatchObject({
    sessionId: SESSION_ID,
    conceptId: HTML_ID,
    title: HTML_TITLE,
    topic: 'frontend',
    mode: 'recall',
    reason: 'new',
    phase: 'explaining',
    revealed: false,
  });
  expect(firstStep.prompt.length).toBeGreaterThan(0);
  expect(firstStep.reference).toBeUndefined();
  expect(firstStep.readOnly).not.toBe(true);
  expect(started.session).toMatchObject({
    id: SESSION_ID,
    title: HTML_TITLE,
    activeStepId: firstStep.id,
  });
  expect(started.session?.modelId).toBeUndefined();
  expect(ChatSessionSummarySchema.parse(started.session)).toBeDefined();

  const sessionEvent = await clientB.next((message) => {
    if (message.type !== 'llm.chatSessions.update') return false;
    const event = payloadOf(message).event;
    if (!isRecord(event) || event.kind !== 'upsert') return false;
    return isRecord(event.session) && event.session.id === SESSION_ID;
  });
  expect(ChatSessionSummarySchema.parse(updateEvent(sessionEvent).session)).toMatchObject({
    id: SESSION_ID,
    title: HTML_TITLE,
    activeStepId: firstStep.id,
  });
  expect(ChatSessionSummarySchema.parse(updateEvent(sessionEvent).session).modelId).toBeUndefined();

  const transcriptSubB = await subscribe(clientB, 'llm.chatTranscript', {
    sessionId: SESSION_ID,
  });
  const firstTranscript = ChatTranscriptSnapshotSchema.parse(transcriptSubB.snapshot);
  expect(firstTranscript.session).toMatchObject({
    id: SESSION_ID,
    title: HTML_TITLE,
    activeStepId: firstStep.id,
  });
  expect(firstTranscript.session.modelId).toBeUndefined();
  expect(firstTranscript.activeStep).toMatchObject({
    id: firstStep.id,
    phase: 'explaining',
    revision: firstStep.revision,
  });
  expect(firstTranscript.messages).toHaveLength(1);
  const firstCard = firstTranscript.messages[0];
  expect(firstCard).toMatchObject({ role: 'study', text: HTML_TITLE, seq: 1 });
  expect(firstCard?.role === 'study' ? firstCard.step.id : undefined).toBe(firstStep.id);
  expect(
    firstTranscript.messages.some(
      (message) => message.role === 'learner' || message.role === 'assistant',
    ),
  ).toBe(false);

  expect(requireStep(await activeStep(clientA), 'global active').id).toBe(firstStep.id);
  expect(requireStep(await activeStep(clientB, SESSION_ID), 'session active').id).toBe(
    firstStep.id,
  );

  const competing = await study(clientB, {
    sessionId: SESSION_ID,
    operationId: operationId('competing-start'),
    kind: 'start',
    action: 'learn',
  });
  expect(competing.step?.id).toBe(firstStep.id);
  expect(competing.step?.revision).toBe(firstStep.revision);
  expect(competing.step?.phase).toBe('explaining');
  expect(competing.session?.activeStepId).toBe(firstStep.id);

  const began = await study(clientA, {
    sessionId: SESSION_ID,
    operationId: operationId('begin'),
    kind: 'begin',
    stepId: firstStep.id,
    revision: firstStep.revision,
  });
  const awaitingAnswer = requireStep(began, 'began step');
  expect(awaitingAnswer).toMatchObject({
    id: firstStep.id,
    phase: 'awaiting_answer',
  });
  expect(awaitingAnswer.answer).toBeUndefined();
  expect(awaitingAnswer.revision).toBeGreaterThan(firstStep.revision);
  const beginUpdate = await awaitStudyUpdate(
    clientB,
    SESSION_ID,
    (step) => step.id === firstStep.id && step.phase === 'awaiting_answer',
  );
  expect(beginUpdate.message.id).toBe(firstCard?.id);
  expect(beginUpdate.session.activeStepId).toBe(firstStep.id);

  const submission = {
    sessionId: SESSION_ID,
    operationId: operationId('answer'),
    kind: 'answer' as const,
    stepId: awaitingAnswer.id,
    revision: awaitingAnswer.revision,
    answer: ANSWER,
  };
  const answered = await study(clientA, submission);
  // Before consuming the sync event, the other client still targets the old revision.
  const [replay, rejected] = await Promise.all([
    study(clientA, submission),
    studyRaw(clientB, {
      ...submission,
      operationId: operationId('other-answer'),
      answer: 'Different reasoning',
    }),
  ]);
  expect(replay.step).toEqual(answered.step);
  expect(rejected.error).toMatchObject({ code: 'conflict' });
  expect((await activeStep(clientB, SESSION_ID)).step).toEqual(answered.step);
  const discussing = requireStep(answered, 'answered step');
  expect(discussing).toMatchObject({
    id: firstStep.id,
    phase: 'discussing',
    answer: ANSWER,
    revealed: false,
  });
  expect(discussing.revision).toBeGreaterThan(awaitingAnswer.revision);
  const answerUpdate = await awaitStudyUpdate(
    clientB,
    SESSION_ID,
    (step) => step.id === firstStep.id && step.phase === 'discussing' && step.answer === ANSWER,
  );
  expect(answerUpdate.message.id).toBe(firstCard?.id);

  const revealed = await study(clientA, {
    sessionId: SESSION_ID,
    operationId: operationId('reveal'),
    kind: 'reveal',
    stepId: discussing.id,
    revision: discussing.revision,
  });
  const withReference = requireStep(revealed, 'revealed step');
  expect(withReference).toMatchObject({
    id: firstStep.id,
    phase: 'discussing',
    answer: ANSWER,
    revealed: true,
    reference: HTML_DESCRIPTION,
  });
  const revealUpdate = await awaitStudyUpdate(
    clientB,
    SESSION_ID,
    (step) => step.id === firstStep.id && step.revealed && step.reference === HTML_DESCRIPTION,
  );
  expect(revealUpdate.message.id).toBe(firstCard?.id);
  expect(await readJournal(dataDir)).toHaveLength(4);
  expect(journalAttempts(await readJournal(dataDir))).toHaveLength(0);
  expect(
    clientB.hasMessage((message) => message.type === GRAPH_UPDATE || message.type === PLAN_UPDATE),
  ).toBe(false);

  clientA.close();
  clientB.close();
  await first.runtime.stop();

  const restarted = await startDaemon(dataDir);
  const clientC = await connectAuthenticated(restarted.url, 'study-c');
  const clientD = await connectAuthenticated(restarted.url, 'study-d');
  await subscribe(clientC, 'learning.graph', {});
  const graphSubD = await subscribe(clientD, 'learning.graph', {});
  await subscribe(clientC, 'learning.plan', {});
  const planSubD = await subscribe(clientD, 'learning.plan', {});
  const sessionsAfterRestart = ChatSessionsSnapshotSchema.parse(
    (await subscribe(clientC, 'llm.chatSessions', {})).snapshot,
  );
  expect(sessionsAfterRestart.sessions).toMatchObject([
    {
      id: SESSION_ID,
      title: HTML_TITLE,
      activeStepId: firstStep.id,
    },
  ]);
  await subscribe(clientD, 'llm.chatSessions', {});

  const restoredTranscript = await readTranscript(clientC, SESSION_ID);
  expect(restoredTranscript.session).toMatchObject({
    id: SESSION_ID,
    title: HTML_TITLE,
    activeStepId: firstStep.id,
  });
  expect(restoredTranscript.session.modelId).toBeUndefined();
  expect(restoredTranscript.activeStep).toMatchObject({
    id: firstStep.id,
    phase: 'discussing',
    answer: ANSWER,
    revealed: true,
    reference: HTML_DESCRIPTION,
    revision: withReference.revision,
  });
  expect(restoredTranscript.messages).toHaveLength(1);
  expect(restoredTranscript.messages[0]?.role).toBe('study');
  const restoredCard = restoredTranscript.messages[0];
  expect(restoredCard?.role === 'study' ? restoredCard.step : undefined).toMatchObject({
    id: firstStep.id,
    phase: 'discussing',
    answer: ANSWER,
    revealed: true,
    reference: HTML_DESCRIPTION,
  });
  expect(restoredCard?.id).toBe(firstCard?.id);

  const restoredActive = requireStep(await activeStep(clientD, SESSION_ID), 'restored active step');
  expect(restoredActive.id).toBe(firstStep.id);
  expect(restoredActive.revision).toBe(withReference.revision);
  expect(requireStep(await activeStep(clientD), 'restored global active').id).toBe(firstStep.id);
  expect(journalAttempts(await readJournal(dataDir))).toHaveLength(0);
  await subscribe(clientD, 'llm.chatTranscript', { sessionId: SESSION_ID });

  const confirmHtml: StudyConfirmRequest = {
    sessionId: SESSION_ID,
    operationId: operationId('confirm-html'),
    kind: 'confirm',
    stepId: restoredActive.id,
    revision: restoredActive.revision,
    outcome: 'correct',
  };
  const confirmed = await study(clientC, confirmHtml);
  const htmlCompleted = requireStep(confirmed, 'confirmed html step');
  expect(htmlCompleted).toMatchObject({
    id: firstStep.id,
    phase: 'completed',
    outcome: 'correct',
    answer: ANSWER,
    revealed: true,
    reference: HTML_DESCRIPTION,
  });
  expect(typeof htmlCompleted.syncId).toBe('number');
  expect(htmlCompleted.readOnly).not.toBe(true);
  expect(confirmed.session?.activeStepId).toBeUndefined();
  expect(confirmed.session?.modelId).toBeUndefined();

  const graphUpdate = await clientD.next(
    (message) =>
      message.type === GRAPH_UPDATE && payloadOf(message).syncId === htmlCompleted.syncId,
  );
  expect(payloadOf(graphUpdate).subscriptionId).toBe(graphSubD.subscriptionId);
  expect(upsertedValues(graphUpdate)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: HTML_ID,
        mastery: 'reviewing',
        stage: 1,
        attemptCount: 1,
        lastOutcome: 'correct',
      }),
    ]),
  );
  const planUpdate = await clientD.next(
    (message) => message.type === PLAN_UPDATE && payloadOf(message).syncId === htmlCompleted.syncId,
  );
  expect(payloadOf(planUpdate).subscriptionId).toBe(planSubD.subscriptionId);
  expect(removedIds(planUpdate)).toContain(HTML_ID);
  expect(upsertedValues(planUpdate)).toEqual(
    expect.arrayContaining([expect.objectContaining({ conceptId: WW2_ID, position: 1 })]),
  );
  const confirmUpdate = await awaitStudyUpdate(
    clientD,
    SESSION_ID,
    (step) => step.id === firstStep.id && step.phase === 'completed',
  );
  expect(confirmUpdate.message.id).toBe(firstCard?.id);
  expect(confirmUpdate.step).toMatchObject({
    id: firstStep.id,
    outcome: 'correct',
    syncId: htmlCompleted.syncId,
  });
  expect(confirmUpdate.session.activeStepId).toBeUndefined();
  expect(payloadOf(confirmUpdate.frame).syncId as number).toBeGreaterThan(
    htmlCompleted.syncId as number,
  );
  const afterHtmlTranscript = await readTranscript(clientD, SESSION_ID);
  expect(afterHtmlTranscript.session.id).toBe(SESSION_ID);
  expect(afterHtmlTranscript.session.activeStepId).toBeUndefined();
  expect(afterHtmlTranscript.messages).toHaveLength(1);
  expect(afterHtmlTranscript.messages[0]?.role).toBe('study');
  expect(
    afterHtmlTranscript.messages[0]?.role === 'study'
      ? afterHtmlTranscript.messages[0].step.outcome
      : undefined,
  ).toBe('correct');

  const attemptsAfterHtml = journalAttempts(await readJournal(dataDir));
  expect(attemptsAfterHtml).toHaveLength(1);
  expect(attemptsAfterHtml[0]).toMatchObject({
    syncId: htmlCompleted.syncId,
    payload: {
      conceptId: HTML_ID,
      mode: 'recall',
      outcome: 'correct',
      sessionId: SESSION_ID,
      selfExplanation: ANSWER,
      stepId: firstStep.id,
      stepRevision: restoredActive.revision,
      conceptVersion: firstStep.conceptVersion,
    },
  });

  const retryHtml = await study(clientD, {
    ...confirmHtml,
    operationId: operationId('confirm-html-retry'),
  });
  expect(requireStep(retryHtml, 'duplicate html step')).toMatchObject({
    id: firstStep.id,
    phase: 'completed',
    outcome: 'correct',
    syncId: htmlCompleted.syncId,
  });
  const conflictingHtml = await studyRaw(clientD, {
    ...confirmHtml,
    operationId: operationId('confirm-html-conflict'),
    outcome: 'incorrect',
  });
  expect(conflictingHtml.error).toMatchObject({ code: 'conflict' });
  expect(journalAttempts(await readJournal(dataDir))).toHaveLength(1);
  expect(await readTranscript(clientD, SESSION_ID)).toMatchObject({
    messages: [
      {
        role: 'study',
        step: { id: firstStep.id, phase: 'completed', outcome: 'correct' },
      },
    ],
  });

  const reviewEmpty = await study(clientC, {
    sessionId: SESSION_ID,
    operationId: operationId('review'),
    kind: 'start',
    action: 'review',
  });
  expect(reviewEmpty.step).toBeUndefined();
  expect(reviewEmpty.empty).toBe('no_reviews');

  const nextStarted = await study(clientC, {
    sessionId: SESSION_ID,
    operationId: operationId('next-ww2'),
    kind: 'start',
    action: 'next',
  });
  const secondStep = requireStep(nextStarted, 'next step');
  expect(secondStep).toMatchObject({
    sessionId: SESSION_ID,
    conceptId: WW2_ID,
    title: WW2_TITLE,
    topic: 'history',
    mode: 'recall',
    reason: 'new',
    phase: 'explaining',
    revealed: false,
  });
  expect(secondStep.id).not.toBe(firstStep.id);
  expect(nextStarted.session?.activeStepId).toBe(secondStep.id);
  const secondBegan = requireStep(
    await study(clientC, {
      sessionId: SESSION_ID,
      operationId: operationId('begin-ww2'),
      kind: 'begin',
      stepId: secondStep.id,
      revision: secondStep.revision,
    }),
    'began ww2 step',
  );
  const secondAnswered = requireStep(
    await study(clientC, {
      sessionId: SESSION_ID,
      operationId: operationId('answer-ww2'),
      kind: 'answer',
      stepId: secondBegan.id,
      revision: secondBegan.revision,
      answer: 'Economic crisis, treaty resentment and expansionism.',
    }),
    'answered ww2 step',
  );
  expect(secondAnswered).toMatchObject({
    id: secondStep.id,
    phase: 'discussing',
    answer: 'Economic crisis, treaty resentment and expansionism.',
  });

  const raceRevision = secondAnswered.revision;
  const requestC = nextId('race-correct');
  const requestD = nextId('race-incorrect');
  sendStudy(clientC, requestC, {
    sessionId: SESSION_ID,
    operationId: operationId('race-correct'),
    kind: 'confirm',
    stepId: secondStep.id,
    revision: raceRevision,
    outcome: 'correct',
  });
  sendStudy(clientD, requestD, {
    sessionId: SESSION_ID,
    operationId: operationId('race-incorrect'),
    kind: 'confirm',
    stepId: secondStep.id,
    revision: raceRevision,
    outcome: 'incorrect',
  });
  const [responseC, responseD] = await Promise.all([
    awaitSettings(clientC, requestC).then(payloadOf),
    awaitSettings(clientD, requestD).then(payloadOf),
  ]);
  const succeeded = [responseC, responseD].filter((response) => response.error === null);
  const conflicted = [responseC, responseD].filter((response) => response.error !== null);
  expect(succeeded).toHaveLength(1);
  expect(conflicted).toHaveLength(1);
  expect(conflicted[0]?.error).toMatchObject({ code: 'conflict' });
  const winnerOutcome = responseC.error === null ? 'correct' : 'incorrect';
  const winner = responseC.error === null ? clientC : clientD;
  const loser = responseC.error === null ? clientD : clientC;
  const winnerAction: StudyAction = {
    sessionId: SESSION_ID,
    operationId: operationId('winner-retry'),
    kind: 'confirm',
    stepId: secondStep.id,
    revision: raceRevision,
    outcome: winnerOutcome,
  };
  const wonResult = expectStudyOk(succeeded[0] ?? {}, 'race winner');
  const ww2Completed = requireStep(wonResult, 'completed ww2 step');
  expect(ww2Completed).toMatchObject({
    id: secondStep.id,
    phase: 'completed',
    outcome: winnerOutcome,
  });
  expect(typeof ww2Completed.syncId).toBe('number');
  expect(ww2Completed.syncId).not.toBe(htmlCompleted.syncId);

  const duplicateWinner = await study(winner, winnerAction);
  expect(requireStep(duplicateWinner, 'duplicate ww2 step')).toMatchObject({
    id: secondStep.id,
    phase: 'completed',
    outcome: winnerOutcome,
    syncId: ww2Completed.syncId,
  });
  const duplicateOtherClient = await study(loser, {
    ...winnerAction,
    operationId: operationId('winner-retry-other-client'),
  });
  expect(requireStep(duplicateOtherClient, 'cross-client duplicate ww2 step')).toMatchObject({
    id: secondStep.id,
    phase: 'completed',
    outcome: winnerOutcome,
    syncId: ww2Completed.syncId,
  });
  const conflictingWw2 = await studyRaw(loser, {
    sessionId: SESSION_ID,
    operationId: operationId('conflict-ww2'),
    kind: 'confirm',
    stepId: secondStep.id,
    revision: raceRevision,
    outcome: winnerOutcome === 'correct' ? 'partial' : 'correct',
  });
  expect(conflictingWw2.error).toMatchObject({ code: 'conflict' });
  const ww2Attempts = journalAttempts(await readJournal(dataDir)).filter(
    (attempt) => attempt.payload.conceptId === WW2_ID,
  );
  expect(ww2Attempts).toHaveLength(1);
  expect(ww2Attempts[0]).toMatchObject({
    syncId: ww2Completed.syncId,
    payload: {
      conceptId: WW2_ID,
      mode: 'recall',
      outcome: winnerOutcome,
      stepId: secondStep.id,
      stepRevision: raceRevision,
      conceptVersion: secondStep.conceptVersion,
    },
  });
  const loserTranscript = await readTranscript(loser, SESSION_ID);
  expect(loserTranscript.messages).toHaveLength(2);
  expect(loserTranscript.messages[1]).toMatchObject({
    role: 'study',
    step: {
      id: secondStep.id,
      phase: 'completed',
      outcome: winnerOutcome,
      syncId: ww2Completed.syncId,
    },
  });
  expect(loserTranscript.session.activeStepId).toBeUndefined();

  const placement = await study(clientC, {
    sessionId: SESSION_ID,
    operationId: operationId('placement-css'),
    kind: 'start',
    action: 'placement',
    conceptId: CSS_ID,
  });
  const diagnostic = requireStep(placement, 'placement step');
  expect(diagnostic).toMatchObject({
    sessionId: SESSION_ID,
    conceptId: CSS_ID,
    title: CSS_TITLE,
    topic: 'frontend',
    mode: 'diagnostic',
    reason: 'diagnostic',
    phase: 'awaiting_assessment',
    revealed: false,
  });
  expect(diagnostic.reference).toBeUndefined();
  expect(journalAttempts(await readJournal(dataDir))).toHaveLength(2);

  const diagnosticRevealed = requireStep(
    await study(clientC, {
      sessionId: SESSION_ID,
      operationId: operationId('placement-reveal'),
      kind: 'reveal',
      stepId: diagnostic.id,
      revision: diagnostic.revision,
    }),
    'revealed diagnostic step',
  );
  expect(diagnosticRevealed).toMatchObject({
    id: diagnostic.id,
    phase: 'awaiting_assessment',
    revealed: true,
    reference: CSS_DESCRIPTION,
  });
  expect(diagnosticRevealed.answer).toBeUndefined();
  expect(journalAttempts(await readJournal(dataDir))).toHaveLength(2);

  const diagnosticConfirmed = await study(clientC, {
    sessionId: SESSION_ID,
    operationId: operationId('placement-confirm'),
    kind: 'confirm',
    stepId: diagnosticRevealed.id,
    revision: diagnosticRevealed.revision,
    outcome: 'correct',
  });
  const diagnosticCompleted = requireStep(diagnosticConfirmed, 'completed diagnostic step');
  expect(diagnosticCompleted).toMatchObject({
    id: diagnostic.id,
    phase: 'completed',
    outcome: 'correct',
    revealed: true,
    reference: CSS_DESCRIPTION,
  });
  expect(diagnosticCompleted.answer).toBeUndefined();
  expect(typeof diagnosticCompleted.syncId).toBe('number');
  expect(diagnosticConfirmed.session?.activeStepId).toBeUndefined();

  const diagnosticGraphUpdate = await clientD.next(
    (message) =>
      message.type === GRAPH_UPDATE && payloadOf(message).syncId === diagnosticCompleted.syncId,
  );
  expect(upsertedValues(diagnosticGraphUpdate)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: CSS_ID,
        mastery: 'mastered',
        masterySource: 'diagnostic',
        stage: 4,
        attemptCount: 1,
        lastOutcome: 'correct',
      }),
    ]),
  );
  const diagnosticUpdate = await awaitStudyUpdate(
    clientD,
    SESSION_ID,
    (step) => step.id === diagnostic.id && step.phase === 'completed',
  );
  expect(diagnosticUpdate.session.activeStepId).toBeUndefined();
  expect(payloadOf(diagnosticUpdate.frame).syncId as number).toBeGreaterThan(
    diagnosticCompleted.syncId as number,
  );

  const finalAttempts = journalAttempts(await readJournal(dataDir));
  expect(finalAttempts).toHaveLength(3);
  expect(finalAttempts.filter((attempt) => attempt.payload.conceptId === CSS_ID)).toMatchObject([
    {
      syncId: diagnosticCompleted.syncId,
      payload: {
        conceptId: CSS_ID,
        mode: 'diagnostic',
        outcome: 'correct',
        sessionId: SESSION_ID,
        stepId: diagnostic.id,
        stepRevision: diagnosticRevealed.revision,
        conceptVersion: diagnostic.conceptVersion,
      },
    },
  ]);
  const finalTranscript = await readTranscript(clientD, SESSION_ID);
  expect(finalTranscript.session.activeStepId).toBeUndefined();
  expect(finalTranscript.activeStep).toBeUndefined();
  expect(finalTranscript.messages).toHaveLength(3);
  expect(finalTranscript.messages.map((message) => message.role)).toEqual([
    'study',
    'study',
    'study',
  ]);
  expect(
    finalTranscript.messages.map((message) =>
      message.role === 'study' ? { id: message.step.id, outcome: message.step.outcome } : undefined,
    ),
  ).toEqual([
    { id: firstStep.id, outcome: 'correct' },
    { id: secondStep.id, outcome: winnerOutcome },
    { id: diagnostic.id, outcome: 'correct' },
  ]);
  expect((await activeStep(clientC, SESSION_ID)).step).toBeUndefined();
}, 30_000);
