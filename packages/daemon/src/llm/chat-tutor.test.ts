import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CHAT_MESSAGE_MAX_BYTES,
  CHAT_PAGE_MAX_BYTES,
  ChatTranscriptEventSchema,
  ChatTranscriptSnapshotSchema,
  TUTOR_EFFECT_TEXT_MAX_LENGTH,
  TUTOR_RESPONSE_TEXT,
  learningAnswer,
  learningDocumentText,
  type ChatSessionsEvent,
  type ChatTranscriptEvent,
  type ChatTurn,
  type LearningDocument,
  type StudyStep,
  type TaskRecord,
  type TutorAssessmentEffect,
  type TutorPresentEffect,
  type TutorProgram,
  type TutorProgramEffect,
} from '@ophinion/protocol/llm';
import { LLM_SETTINGS_STRING_MAX_LENGTH } from '@ophinion/protocol/llm/descriptor';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { openDaemonDatabase, type DaemonDatabase } from '../database/index.js';
import { SyncSequencer } from '../sync/index.js';
import { createChatSync } from './chat-sync.js';
import { ChatSessionCoordinator, type TutorCommitResult } from './chat-coordinator.js';
import { ChatSessionStore, chatSessionsModule, type TutorOffer } from './chat-store.js';
import { TaskContentService } from './task-content.js';
import { TaskStore } from './task-store.js';

const MODEL_ID = 'local%2Fprovider/org/model';
const OTHER_MODEL_ID = 'local%2Fprovider/org/other';
const SESSION = 'session-tutor';

interface Harness {
  db: DaemonDatabase;
  store: ChatSessionStore;
  taskStore: TaskStore;
  taskContent: TaskContentService;
  sequencer: SyncSequencer;
  chat: ChatSessionCoordinator;
  events: Array<{ event: ChatSessionsEvent; transcript?: ChatTranscriptEvent }>;
  cleanup: () => void;
}

let harness: Harness;
const dataDirs: string[] = [];

async function openHarness(): Promise<Harness> {
  const dataDir = await mkdtemp(join(tmpdir(), 'ophinion-chat-tutor-'));
  dataDirs.push(dataDir);
  const db = await openDaemonDatabase({ path: ':memory:', modules: [chatSessionsModule] });
  const store = new ChatSessionStore(db);
  const sequencer = new SyncSequencer();
  const taskStore = new TaskStore({ dataDir });
  await taskStore.load();
  const taskContent = new TaskContentService({ sequencer });
  const chat = new ChatSessionCoordinator(store, taskStore, taskContent);
  const events: Harness['events'] = [];
  chat.subscribe((event, transcript) => {
    events.push({ event, ...(transcript === undefined ? {} : { transcript }) });
  });
  return {
    db,
    store,
    taskStore,
    taskContent,
    sequencer,
    chat,
    events,
    cleanup: () => {
      chat.shutdown();
      taskContent.shutdown();
      db.close();
    },
  };
}

beforeEach(async () => {
  harness = await openHarness();
});

afterEach(async () => {
  vi.restoreAllMocks();
  harness.cleanup();
  await Promise.all(dataDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function chatTurn(sessionId: string, index: number, overrides: Partial<ChatTurn> = {}): ChatTurn {
  return {
    sessionId,
    turnId: `turn-${index}`,
    learnerMessageId: `learner-${index}`,
    assistantMessageId: `assistant-${index}`,
    modelId: MODEL_ID,
    create: index === 1,
    ...overrides,
  };
}

function studyStep(overrides: Partial<StudyStep> = {}): StudyStep {
  return {
    id: 'step-1',
    sessionId: 'study-session',
    conceptId: 'concept-1',
    conceptVersion: 'v1',
    title: 'Event loop',
    topic: 'javascript',
    prompt: 'Explain the event loop order.',
    mode: 'recall',
    reason: 'new',
    phase: 'explaining',
    revision: 1,
    revealed: false,
    ...overrides,
  };
}

function presentEffect(overrides: Partial<TutorPresentEffect> = {}): TutorPresentEffect {
  return {
    kind: 'present',
    stepId: 'step-1',
    revision: 1,
    mode: 'explain',
    text: 'Microtasks run before the next macrotask.',
    example: 'Promise callbacks drain first.',
    question: 'What runs after the current stack unwinds?',
    assisted: false,
    ...overrides,
  };
}

function assessmentEffect(overrides: Partial<TutorAssessmentEffect> = {}): TutorAssessmentEffect {
  return {
    kind: 'assessment',
    stepId: 'step-1',
    revision: 1,
    outcome: 'partial',
    rationale: 'The queue order was mostly right.',
    misconception: 'Confused microtasks with macrotasks.',
    assisted: true,
    ...overrides,
  };
}

function programEffect(
  goal = 'Prepare for a JavaScript interview in two weeks.',
): TutorProgramEffect {
  return { kind: 'program', goal };
}

const choiceDocument: LearningDocument = {
  version: 1,
  occurrenceId: 'occurrence-document-1',
  blocks: [
    { id: 'markdown-doc-1', kind: 'markdown', text: 'Which term grows more slowly?' },
    {
      id: 'choice-doc-1',
      kind: 'choice',
      label: 'Choose one',
      options: [
        { id: 'opt-linear', label: '$n$' },
        { id: 'opt-log', label: '$\\log n$' },
      ],
    },
    { id: 'submit-doc-1', kind: 'submit' },
  ],
};

function commitDocumentQuestion(
  sessionId: string,
  options: { id?: string; document?: LearningDocument; turn?: ChatTurn } = {},
): { step: StudyStep; effect: TutorPresentEffect; turn: ChatTurn } {
  const turn =
    options.turn ??
    chatTurn(sessionId, 1, {
      tutor: { intent: 'conversation' },
    });
  const step = studyStep({
    id: options.id ?? `step-${sessionId}`,
    sessionId,
    prompt: 'Which term grows more slowly?',
    phase: 'awaiting_answer',
    tutorRequest: {
      messageId: turn.assistantMessageId,
      callId: 'call-document',
      modelId: MODEL_ID,
      document: options.document ?? choiceDocument,
    },
  });
  const effect: TutorPresentEffect = {
    kind: 'present',
    stepId: step.id,
    revision: 1,
    mode: 'question',
    text: 'Which term grows more slowly?',
    question: step.prompt,
    assisted: false,
  };
  harness.store.commit({
    chat: turn,
    learnerText: 'Ask about growth rates.',
    assistantText: 'Which term grows more slowly?',
    stopped: false,
    tutor: { effect, step },
  });
  return { step, effect, turn };
}

function selectionAnswerBinding(
  stepId: string,
  revision: number,
  answer: string,
  reviewModelId: string | null,
  selection: string[],
): string {
  return JSON.stringify(['answer', stepId, revision, answer, null, reviewModelId, selection]);
}

function answerBinding(
  step: StudyStep,
  revision: number,
  answer: string,
  reviewModelId?: string,
): string {
  return JSON.stringify([
    'answer',
    step.id,
    revision,
    answer,
    null,
    ...(reviewModelId === undefined ? [] : [reviewModelId]),
  ]);
}

function saveAnsweredQuestion(options: {
  sessionId: string;
  overrides?: Partial<StudyStep>;
  answer?: string;
  reviewModelId?: string | null;
  bindingAnswer?: string;
  bindingRevision?: number;
  operationId?: string;
  tutorRequest?: StudyStep['tutorRequest'] | null;
}): { step: StudyStep; answered: StudyStep; answer: string; operationId: string } {
  const request =
    options.tutorRequest === undefined
      ? { messageId: 'assistant-1', callId: 'call-1', modelId: MODEL_ID }
      : options.tutorRequest;
  const step = studyStep({
    id: `step-${options.sessionId}`,
    sessionId: options.sessionId,
    prompt: 'What runs after the current stack unwinds?',
    phase: 'awaiting_answer',
    ...(request === null ? {} : { tutorRequest: request }),
    ...options.overrides,
  });
  harness.store.saveStudyStep(step, `op-start-${options.sessionId}`, undefined, 'start');
  const answer = options.answer ?? 'Microtasks run before the next macrotask.';
  const answered: StudyStep = { ...step, phase: 'discussing', revision: 2, answer };
  const operationId = options.operationId ?? `op-answer-${options.sessionId}`;
  const reviewModelId =
    options.reviewModelId === null ? undefined : (options.reviewModelId ?? MODEL_ID);
  harness.store.saveStudyStep(
    answered,
    operationId,
    undefined,
    answerBinding(
      step,
      options.bindingRevision ?? 1,
      options.bindingAnswer ?? answer,
      reviewModelId,
    ),
  );
  return { step, answered, answer, operationId };
}

function responseTurn(
  sessionId: string,
  index: number,
  step: StudyStep,
  operationId: string,
  options: { modelId?: string; revision?: number } = {},
): ChatTurn {
  return chatTurn(sessionId, index, {
    create: false,
    modelId: options.modelId ?? MODEL_ID,
    tutor: {
      intent: 'response',
      stepId: step.id,
      revision: options.revision ?? step.revision,
      operationId,
    },
  });
}

function taskRecord(
  chat: ChatTurn,
  options: {
    id?: string;
    status?: TaskRecord['status'];
    learner?: string;
    answer?: string;
  } = {},
): TaskRecord {
  const status = options.status ?? 'succeeded';
  const result =
    status === 'succeeded'
      ? {
          text: options.answer ?? `Answer ${chat.turnId}`,
          usage: {
            inputTokens: 4,
            outputTokens: 6,
            totalTokens: 10,
            costUsd: null,
            costKnown: false,
          },
        }
      : null;
  return {
    id: options.id ?? `task-${chat.sessionId}-${chat.turnId}`,
    status,
    request: {
      messages: [{ role: 'user', content: options.learner ?? `Question ${chat.turnId}` }],
      chat,
      route: { configId: 'local%2Fprovider', model: 'org/model', reasoningLevel: 'high' },
    },
    result,
    attempts: 1,
  } as unknown as TaskRecord;
}

function effectRows(sessionId: string) {
  return harness.db.read((sql) =>
    sql.all(
      `SELECT message_id AS messageId, kind, step_id AS stepId FROM chat_tutor_effects
      WHERE session_id = ? ORDER BY seq`,
      sessionId,
    ),
  );
}

test('commits program and linked step effects atomically, exposes offer/history and strips forks', () => {
  const step = studyStep();
  harness.store.saveStudyStep(step, 'op-start', undefined, 'start');
  const linkedTurn = chatTurn(step.sessionId, 1, {
    create: false,
    tutor: { intent: 'conversation', stepId: step.id, revision: 1 },
  });
  const linkedEffect = presentEffect({ mode: 'example', assisted: true });
  const linked = harness.store.commit({
    chat: linkedTurn,
    learnerText: 'Teach me the event loop.',
    assistantText: 'Watch how the microtask queue drains.',
    stopped: false,
    tutor: { effect: linkedEffect },
  });
  expect(linked.inserted).toBe(true);
  expect(linked.study).toBeUndefined();
  expect(linked.messages[1]).toMatchObject({ role: 'assistant', tutor: linkedEffect });
  expect(harness.store.getStudyStep(step.id)).toMatchObject({ revision: 1, phase: 'explaining' });
  expect(harness.store.tutorHistory(step.sessionId, step.id)).toEqual([linkedEffect]);
  const linkedSnapshot = harness.store.transcript(step.sessionId);
  expect(ChatTranscriptSnapshotSchema.safeParse(linkedSnapshot).success).toBe(true);
  expect(linkedSnapshot.messages.map(({ seq, role }) => [seq, role])).toEqual([
    [1, 'study'],
    [2, 'learner'],
    [3, 'assistant'],
  ]);
  expect(linkedSnapshot.messages[2]).toMatchObject({ tutor: linkedEffect });
  const event = { kind: 'append', session: linked.session, messages: linked.messages };
  expect(ChatTranscriptEventSchema.safeParse(event).success).toBe(true);

  const replay = harness.store.commit({
    chat: linkedTurn,
    learnerText: 'Teach me the event loop.',
    assistantText: 'Different replay text.',
    stopped: false,
    tutor: { effect: linkedEffect },
  });
  expect(replay).toMatchObject({ inserted: false, messages: linked.messages });
  expect(effectRows(step.sessionId)).toEqual([
    { messageId: 'assistant-1', kind: 'present', stepId: step.id },
  ]);

  const offerTurn = chatTurn('offer-session', 1, {
    tutor: { intent: 'conversation' },
  });
  const offerEffect = programEffect();
  const offer = harness.store.commit({
    chat: offerTurn,
    learnerText: 'I want to prepare for a JavaScript interview.',
    assistantText: 'Shall I prepare a two-week program?',
    stopped: false,
    reasoningLevel: 'high',
    tutor: { effect: offerEffect },
  });
  expect(offer.messages[1]).toMatchObject({ role: 'assistant', tutor: offerEffect });
  const expectedOffer: TutorOffer = {
    goal: offerEffect.goal,
    modelId: MODEL_ID,
    reasoningLevel: 'high',
    turnId: 'turn-1',
  };
  expect(harness.store.tutorOffer('offer-session', 'assistant-1')).toEqual(expectedOffer);
  expect(harness.store.tutorHistory('offer-session', step.id)).toEqual([]);
  expect(harness.store.tutorOffer('offer-session', 'learner-1')).toBeUndefined();
  expect(harness.store.tutorOffer('offer-session', 'missing')).toBeUndefined();
  expect(harness.store.tutorOffer('missing-session', 'assistant-1')).toBeUndefined();
  expect(() => harness.store.tutorOffer('', 'assistant-1')).toThrowError(
    expect.objectContaining({ code: 'invalid_request' }),
  );

  const offerBranch = harness.store.fork({ sessionId: 'offer-session', messageId: 'assistant-1' });
  expect(harness.store.transcript(offerBranch.id).messages[1]).not.toHaveProperty('tutor');
  expect(harness.store.tutorOffer(offerBranch.id, 'assistant-1')).toBeUndefined();
  expect(harness.store.tutorOffer('offer-session', 'assistant-1')).toEqual(expectedOffer);

  const stepBranch = harness.store.fork({
    sessionId: step.sessionId,
    messageId: 'assistant-1',
  });
  const branchMessages = harness.store.transcript(stepBranch.id).messages;
  expect(branchMessages.at(-1)).not.toHaveProperty('tutor');
  const frozen = branchMessages[0];
  expect(frozen).toMatchObject({ role: 'study', step: { readOnly: true } });
  if (frozen?.role !== 'study') throw new Error('expected frozen study step');
  expect(harness.store.tutorHistory(stepBranch.id, frozen.step.id)).toEqual([]);
  expect(harness.store.tutorHistory(step.sessionId, step.id)).toEqual([linkedEffect]);

  expect(harness.store.delete('offer-session')).toBe(true);
  expect(effectRows('offer-session')).toEqual([]);
});

test('creates a new step card atomically with its presentation effect and rejects competing steps', () => {
  const newStep = studyStep({
    id: 'step-new',
    sessionId: SESSION,
    title: 'Closures',
    prompt: 'Explain lexical closures.',
  });
  const effect = presentEffect({ stepId: newStep.id, mode: 'explain' });
  const chat = chatTurn(SESSION, 1, { tutor: { intent: 'conversation' } });
  const saved = harness.store.commit({
    chat,
    learnerText: 'Teach me closures.',
    assistantText: 'A closure captures its lexical environment.',
    stopped: false,
    tutor: { effect, step: newStep },
  });
  expect(saved.inserted).toBe(true);
  expect(saved.messages.map(({ seq, role }) => [seq, role])).toEqual([
    [1, 'learner'],
    [2, 'assistant'],
  ]);
  expect(saved.messages[1]).toMatchObject({ role: 'assistant', tutor: effect });
  expect(saved.study?.message).toMatchObject({
    id: 'step-new',
    seq: 3,
    role: 'study',
    text: 'Closures',
    step: { id: 'step-new', revision: 1, phase: 'explaining' },
  });
  expect(saved.session).toMatchObject({ id: SESSION, activeStepId: 'step-new' });
  const transcript = harness.store.transcript(SESSION);
  expect(transcript.messages.map(({ seq, role }) => [seq, role])).toEqual([
    [1, 'learner'],
    [2, 'assistant'],
    [3, 'study'],
  ]);
  expect(transcript.messages[1]).toMatchObject({ role: 'assistant', tutor: effect });
  expect(transcript.activeStep).toEqual(newStep);
  expect(ChatTranscriptSnapshotSchema.safeParse(transcript).success).toBe(true);
  expect(harness.store.tutorHistory(SESSION, newStep.id)).toEqual([effect]);
  expect(
    harness.db.read((sql) =>
      sql.get(
        `SELECT count(*) AS count FROM chat_study_revisions
          WHERE session_id = ? AND step_id = ?`,
        SESSION,
        newStep.id,
      ),
    ),
  ).toEqual({ count: 1 });
  expect(
    harness.db.read((sql) =>
      sql.get('SELECT count(*) AS count FROM chat_study_operations WHERE session_id = ?', SESSION),
    ),
  ).toEqual({ count: 1 });

  const replay = harness.store.commit({
    chat,
    learnerText: 'Teach me closures.',
    assistantText: 'ignored replay',
    stopped: false,
    tutor: { effect, step: newStep },
  });
  expect(replay.inserted).toBe(false);
  expect(harness.store.transcript(SESSION).messages).toHaveLength(3);
  expect(harness.store.tutorHistory(SESSION, newStep.id)).toEqual([effect]);

  expect(() =>
    harness.store.commit({
      chat: chatTurn(SESSION, 2, {
        create: false,
        tutor: { intent: 'conversation' },
      }),
      learnerText: 'Teach another step.',
      assistantText: 'Attempting a second active step.',
      stopped: false,
      tutor: {
        effect: presentEffect({ stepId: 'step-competing' }),
        step: studyStep({
          id: 'step-competing',
          sessionId: SESSION,
          title: 'Hoisting',
          prompt: 'Explain hoisting.',
        }),
      },
    }),
  ).toThrowError(expect.objectContaining({ code: 'conflict' }));
  expect(harness.store.getStudyStep('step-competing')).toBeUndefined();
  expect(harness.store.transcript(SESSION).messages).toHaveLength(3);
  expect(effectRows(SESSION)).toHaveLength(1);
});

test('assessment links the exact active revision and stale or invalid effects are dropped by coordinator', () => {
  const assessmentStep = studyStep({
    id: 'assess-step',
    sessionId: 'assess-session',
    mode: 'diagnostic',
    reason: 'diagnostic',
    phase: 'awaiting_assessment',
  });
  harness.store.saveStudyStep(assessmentStep, 'op-assess-start', undefined, 'assess-start');
  const assessment = assessmentEffect({ stepId: 'assess-step', assisted: true });
  const committed = harness.store.commit({
    chat: chatTurn('assess-session', 2, {
      create: false,
      tutor: { intent: 'conversation', stepId: 'assess-step', revision: 1 },
    }),
    learnerText: 'My answer.',
    assistantText: 'Here is my feedback.',
    stopped: false,
    tutor: { effect: assessment },
  });
  expect(committed.messages[1]).toMatchObject({ role: 'assistant', tutor: assessment });
  expect(harness.store.tutorHistory('assess-session', 'assess-step')).toEqual([assessment]);
  expect(harness.store.getStudyStep('assess-step')).toEqual(assessmentStep);

  expect(() =>
    harness.store.commit({
      chat: chatTurn('assess-session', 3, {
        create: false,
        tutor: { intent: 'conversation' },
      }),
      learnerText: 'Invalid assessment step.',
      assistantText: 'Cannot create a step for assessment.',
      stopped: false,
      tutor: {
        effect: assessmentEffect({ stepId: 'new-assess-step' }),
        step: studyStep({ id: 'new-assess-step', sessionId: 'assess-session' }),
      },
    }),
  ).toThrowError(expect.objectContaining({ code: 'invalid_request' }));

  expect(() =>
    harness.store.commit({
      chat: chatTurn('assess-session', 4, { create: false }),
      learnerText: 'Rejected stopped effect.',
      assistantText: 'Partial',
      stopped: true,
      tutor: { effect: assessment },
    }),
  ).toThrowError(expect.objectContaining({ code: 'invalid_request' }));
});

test('coordinator resolver commits once, preserves ordinary, stopped and recovered turns, and drops stale effects', async () => {
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  let calls = 0;
  let resolved: TutorCommitResult | undefined;
  let shouldThrow = false;
  harness.chat.setTutorCommitResolver(() => {
    calls += 1;
    if (shouldThrow) throw new Error('sensitive learner text must not be logged');
    return resolved;
  });

  const ordinary = chatTurn(SESSION, 1);
  resolved = { effect: programEffect() };
  harness.chat.commitTerminal(taskRecord(ordinary), ordinary);
  expect(calls).toBe(1);
  expect(harness.store.transcript(SESSION).messages[1]).not.toHaveProperty('tutor');
  expect(harness.store.tutorOffer(SESSION, 'assistant-1')).toBeUndefined();

  const programTurn = chatTurn(SESSION, 2, {
    create: false,
    tutor: { intent: 'conversation' },
  });
  resolved = { effect: programEffect('Learn closures') };
  harness.chat.commitTerminal(
    taskRecord(programTurn, { answer: 'Let us build a program.' }),
    programTurn,
  );
  expect(calls).toBe(2);
  expect(harness.store.transcript(SESSION).messages.at(-1)).toMatchObject({
    role: 'assistant',
    tutor: { kind: 'program', goal: 'Learn closures' },
  });
  expect(harness.store.tutorOffer(SESSION, 'assistant-2')).toMatchObject({
    goal: 'Learn closures',
  });
  expect(harness.events.at(-1)?.transcript).toMatchObject({
    kind: 'append',
    messages: [
      { role: 'learner' },
      { role: 'assistant', tutor: { kind: 'program', goal: 'Learn closures' } },
    ],
  });

  const stopTurn = chatTurn(SESSION, 3, {
    create: false,
    tutor: { intent: 'conversation' },
  });
  const stopRecord = taskRecord(stopTurn, { id: 'task-stop', status: 'cancelled' });
  await harness.taskStore.save(stopRecord);
  harness.taskContent.apply({
    type: 'segment_start',
    taskId: 'task-stop',
    attempt: 1,
    segment: 0,
  });
  harness.taskContent.apply({
    type: 'delta',
    taskId: 'task-stop',
    attempt: 1,
    segment: 0,
    kind: 'text',
    delta: 'Partial streamed text',
  });
  resolved = { effect: presentEffect({ stepId: 'never-created' }) };
  const callsBeforeStop = calls;
  await expect(
    harness.chat.stop('task-stop', async () => {
      harness.chat.claimCancellation('task-stop');
      return true;
    }),
  ).resolves.toBe(true);
  harness.chat.commitTerminal(stopRecord, stopTurn);
  expect(calls).toBe(callsBeforeStop);
  const stoppedMessage = harness.store.transcript(SESSION).messages.at(-1);
  expect(stoppedMessage).toMatchObject({
    role: 'assistant',
    text: 'Partial streamed text',
    status: 'stopped',
  });
  expect(stoppedMessage).not.toHaveProperty('tutor');
  expect(harness.store.tutorOffer(SESSION, 'assistant-3')).toBeUndefined();

  const recoveryTurn = chatTurn(SESSION, 2, {
    create: false,
    tutor: { intent: 'conversation' },
  });
  const recoveryRecord = taskRecord(recoveryTurn, { id: 'task-recovery' });
  const recovered = harness.chat.recovered(recoveryRecord, recoveryTurn);
  expect(recovered).toMatchObject({
    status: 'succeeded',
    result: { text: 'Let us build a program.' },
  });
  expect(calls).toBe(callsBeforeStop);
  const eventsBeforeRecoveryCommit = harness.events.length;
  harness.chat.commitTerminal(recoveryRecord, recoveryTurn);
  expect(calls).toBe(callsBeforeStop);
  expect(harness.events).toHaveLength(eventsBeforeRecoveryCommit);
  expect(harness.store.transcript(SESSION).messages).toHaveLength(6);
  expect(effectRows(SESSION)).toHaveLength(1);

  const staleStep = studyStep({ id: 'stale-step', sessionId: 'stale-session' });
  harness.store.saveStudyStep(staleStep, 'op-stale-start', undefined, 'stale-start');
  const staleTurn = chatTurn('stale-session', 2, {
    create: false,
    tutor: { intent: 'conversation', stepId: 'stale-step', revision: 1 },
  });
  resolved = { effect: presentEffect({ stepId: 'stale-step', revision: 2, mode: 'hint' }) };
  const callsBeforeStale = calls;
  harness.chat.commitTerminal(taskRecord(staleTurn), staleTurn);
  expect(calls).toBe(callsBeforeStale + 1);
  const staleMessages = harness.store.transcript('stale-session').messages;
  expect(staleMessages.at(-1)).toMatchObject({ role: 'assistant', text: 'Answer turn-2' });
  expect(staleMessages.at(-1)).not.toHaveProperty('tutor');
  expect(harness.store.tutorHistory('stale-session', 'stale-step')).toEqual([]);
  expect(errorSpy).toHaveBeenCalledWith('[ophinion/daemon] Tutor effect was not committed');

  const throwingTurn = chatTurn('stale-session', 3, {
    create: false,
    tutor: { intent: 'conversation' },
  });
  shouldThrow = true;
  harness.chat.commitTerminal(taskRecord(throwingTurn), throwingTurn);
  expect(harness.store.transcript('stale-session').messages.at(-1)).toMatchObject({
    role: 'assistant',
    text: 'Answer turn-3',
  });
  expect(harness.store.transcript('stale-session').messages.at(-1)).not.toHaveProperty('tutor');
  expect(errorSpy).toHaveBeenCalledWith('[ophinion/daemon] Tutor commit resolver failed');

  shouldThrow = false;
  const invalidTurn = chatTurn('stale-session', 4, {
    create: false,
    tutor: { intent: 'conversation' },
  });
  resolved = { effect: { kind: 'present', bogus: true } as never };
  harness.chat.commitTerminal(taskRecord(invalidTurn), invalidTurn);
  expect(harness.store.transcript('stale-session').messages.at(-1)).not.toHaveProperty('tutor');
  expect(harness.store.tutorHistory('stale-session', 'stale-step')).toEqual([]);
  expect(errorSpy.mock.calls.some((call) => String(call[0]).includes('sensitive'))).toBe(false);
});

test('coordinator publishes an atomic new-step presentation as append then study events', () => {
  const session = 'tutor-new-session';
  const step = studyStep({
    id: 'tutor-new-step',
    sessionId: session,
    title: 'Hoisting',
    prompt: 'Explain variable hoisting.',
  });
  const effect = presentEffect({ stepId: step.id, mode: 'explain' });
  harness.chat.setTutorCommitResolver(() => ({ effect, step }));
  const turn = chatTurn(session, 1, { tutor: { intent: 'conversation' } });
  harness.chat.commitTerminal(taskRecord(turn), turn);
  expect(harness.events.map(({ transcript }) => transcript?.kind)).toEqual(['append', 'study']);
  expect(harness.events[0]?.transcript).toMatchObject({
    kind: 'append',
    messages: [{ role: 'learner' }, { role: 'assistant', tutor: effect }],
  });
  expect(harness.events[1]?.transcript).toMatchObject({
    kind: 'study',
    message: { id: step.id, seq: 3, step: { revision: 1, phase: 'explaining' } },
  });
  for (const { event, transcript } of harness.events) {
    if (transcript) expect(ChatTranscriptEventSchema.safeParse(transcript).success).toBe(true);
    else expect(event.kind).toBe('upsert');
  }
  const snapshot = harness.store.transcript(session);
  expect(snapshot.messages.map(({ seq, role }) => [seq, role])).toEqual([
    [1, 'learner'],
    [2, 'assistant'],
    [3, 'study'],
  ]);
  expect(snapshot.activeStep).toEqual(step);
  expect(harness.store.tutorHistory(session, step.id)).toEqual([effect]);
  expect(harness.store.tutorOffer(session, 'assistant-1')).toBeUndefined();
  const branch = harness.store.fork({ sessionId: session, messageId: 'assistant-1' });
  expect(harness.store.transcript(branch.id).messages[1]).not.toHaveProperty('tutor');
});

test('tutorHistory returns 64 newest chronological effects and malformed storage fails closed', () => {
  const step = studyStep({ id: 'history-step', sessionId: 'history-session' });
  harness.store.saveStudyStep(step, 'op-history-start', undefined, 'history-start');
  for (let index = 1; index <= 70; index++) {
    harness.store.commit({
      chat: chatTurn('history-session', index + 1, {
        create: false,
        tutor: { intent: 'conversation', stepId: step.id, revision: 1 },
      }),
      learnerText: `Turn ${index}`,
      assistantText: `Explanation ${index}`,
      stopped: false,
      tutor: {
        effect: presentEffect({
          stepId: step.id,
          mode: index % 2 === 0 ? 'example' : 'hint',
          text: `Effect ${index}`,
          assisted: index % 2 === 0,
        }),
      },
    });
  }
  harness.store.commit({
    chat: chatTurn('history-session', 72, {
      create: false,
      tutor: { intent: 'conversation' },
    }),
    learnerText: 'Offer a program.',
    assistantText: 'Here is a program offer.',
    stopped: false,
    tutor: { effect: programEffect('Goal') },
  });
  const history = harness.store.tutorHistory('history-session', step.id);
  expect(history).toHaveLength(64);
  expect(history[0]).toEqual(
    presentEffect({
      stepId: step.id,
      mode: 'hint',
      text: 'Effect 7',
      assisted: false,
    }),
  );
  expect(history.at(-1)).toEqual(
    presentEffect({
      stepId: step.id,
      mode: 'example',
      text: 'Effect 70',
      assisted: true,
    }),
  );
  expect(history.some((effect) => effect.kind === 'program')).toBe(false);
  expect(harness.store.tutorHistory('history-session', 'unknown-step')).toEqual([]);
  expect(harness.store.tutorHistory('missing-session', step.id)).toEqual([]);

  harness.db.write((sql) =>
    sql.run(
      `UPDATE chat_tutor_effects SET effect = '{bad json'
      WHERE session_id = 'history-session' AND message_id = 'assistant-50'`,
    ),
  );
  const error = expect.objectContaining({
    code: 'internal',
    message: 'Saved chat data is unreadable.',
  });
  expect(() => harness.store.transcript('history-session')).toThrowError(error);
  expect(() => harness.store.tutorHistory('history-session', step.id)).toThrowError(error);
  expect(() => harness.store.tutorOffer('history-session', 'assistant-50')).toThrowError(error);
});

test('recent learner reads and relearn feedback are bounded and use confirmed outcomes', () => {
  const session = 'learner-session';
  harness.store.commit({
    chat: chatTurn(session, 1),
    learnerText: 'First learner message',
    assistantText: 'First reply',
    stopped: false,
  });
  const longLearner = 'z'.repeat(700);
  harness.store.commit({
    chat: chatTurn(session, 2, { create: false }),
    learnerText: longLearner,
    assistantText: 'Second reply',
    stopped: false,
  });
  harness.store.commit({
    chat: chatTurn(session, 3, { create: false }),
    learnerText: 'Third learner message',
    assistantText: 'Third reply',
    stopped: false,
  });
  expect(harness.store.recentLearnerMessages(session, 2)).toEqual([
    { role: 'user', content: 'z'.repeat(512) },
    { role: 'user', content: 'Third learner message' },
  ]);
  expect(harness.store.recentLearnerMessages(session)).toEqual([
    { role: 'user', content: 'First learner message' },
    { role: 'user', content: 'z'.repeat(512) },
    { role: 'user', content: 'Third learner message' },
  ]);
  expect(harness.store.recentLearnerMessages('missing-session')).toEqual([]);
  expect(() => harness.store.recentLearnerMessages(session, 0)).toThrowError(
    expect.objectContaining({ code: 'invalid_request' }),
  );
  expect(() => harness.store.recentLearnerMessages(session, 11)).toThrowError(
    expect.objectContaining({ code: 'invalid_request' }),
  );

  const feedbackSession = 'feedback-session';
  const weakStep = studyStep({
    id: 'weak-step',
    sessionId: feedbackSession,
    conceptId: 'concept-gap',
    mode: 'diagnostic',
    reason: 'diagnostic',
    phase: 'awaiting_assessment',
  });
  harness.store.saveStudyStep(weakStep, 'op-weak', undefined, 'weak');
  const weakEffect = assessmentEffect({
    stepId: 'weak-step',
    outcome: 'incorrect',
    rationale: 'Missed the queue boundary.',
    misconception: 'Thought promises were macrotasks.',
    assisted: true,
  });
  harness.store.commit({
    chat: chatTurn(feedbackSession, 2, {
      create: false,
      tutor: { intent: 'conversation', stepId: 'weak-step', revision: 1 },
    }),
    learnerText: 'My weak answer.',
    assistantText: 'Assessment feedback.',
    stopped: false,
    tutor: { effect: weakEffect },
  });
  harness.store.saveStudyStep(
    {
      ...weakStep,
      revision: 2,
      phase: 'completed',
      outcome: 'partial',
    },
    'op-weak-complete',
    undefined,
    'weak-complete',
  );
  const strongStep = studyStep({
    id: 'strong-step',
    sessionId: feedbackSession,
    conceptId: 'concept-gap',
    mode: 'diagnostic',
    reason: 'diagnostic',
    phase: 'awaiting_assessment',
  });
  harness.store.saveStudyStep(strongStep, 'op-strong', undefined, 'strong');
  harness.store.commit({
    chat: chatTurn(feedbackSession, 3, {
      create: false,
      tutor: { intent: 'conversation', stepId: 'strong-step', revision: 1 },
    }),
    learnerText: 'Strong answer.',
    assistantText: 'Correct feedback.',
    stopped: false,
    tutor: {
      effect: assessmentEffect({
        stepId: 'strong-step',
        outcome: 'correct',
        rationale: 'Correct.',
        misconception: undefined,
        assisted: false,
      }),
    },
  });
  harness.store.saveStudyStep(
    {
      ...strongStep,
      revision: 2,
      phase: 'completed',
      outcome: 'correct',
    },
    'op-strong-complete',
    undefined,
    'strong-complete',
  );
  expect(harness.store.tutorConceptFeedback(feedbackSession, 'concept-gap', 3)).toEqual([
    {
      stepId: 'weak-step',
      stepRevision: 2,
      outcome: 'partial',
      rationale: 'Missed the queue boundary.',
      misconception: 'Thought promises were macrotasks.',
      assisted: true,
    },
  ]);
  expect(harness.store.tutorConceptFeedback(feedbackSession, 'unknown-concept')).toEqual([]);
  expect(() => harness.store.tutorConceptFeedback(feedbackSession, 'concept-gap', 11)).toThrowError(
    expect.objectContaining({ code: 'invalid_request' }),
  );
});

test('concealed recall and diagnostic history excludes tutored assistant messages until reveal', () => {
  const session = 'concealed-session';
  const ordinaryOne = chatTurn(session, 1);
  harness.store.commit({
    chat: ordinaryOne,
    learnerText: 'Question 1',
    assistantText: 'Answer 1',
    stopped: false,
  });
  const step = studyStep({ id: 'recall-step', sessionId: session });
  harness.store.saveStudyStep(step, 'op-conceal-start', undefined, 'conceal-start');
  harness.store.commit({
    chat: chatTurn(session, 2, {
      create: false,
      tutor: { intent: 'conversation', stepId: step.id, revision: 1 },
    }),
    learnerText: 'Teach me the loop.',
    assistantText: 'Solution bearing tutor explanation.',
    stopped: false,
    tutor: { effect: presentEffect({ stepId: step.id, text: 'Solution explanation' }) },
  });
  harness.store.commit({
    chat: chatTurn(session, 3, { create: false }),
    learnerText: 'Question 3',
    assistantText: 'Answer 3',
    stopped: false,
  });
  expect(harness.store.history(session)).toEqual([
    { role: 'user', content: 'Question 1' },
    { role: 'assistant', content: 'Answer 1' },
    { role: 'user', content: 'Question 3' },
    { role: 'assistant', content: 'Answer 3' },
  ]);
  const dispatch = harness.chat.forDispatch(
    taskRecord(chatTurn(session, 4, { create: false })),
    chatTurn(session, 4, { create: false }),
  );
  expect(dispatch.request.messages.map(({ content }) => content)).toEqual([
    'Question 1',
    'Answer 1',
    'Question 3',
    'Answer 3',
    'Question turn-4',
  ]);

  harness.store.saveStudyStep(
    {
      ...step,
      phase: 'discussing',
      revision: 2,
      answer: 'An answer',
      revealed: true,
    },
    'op-conceal-reveal',
    undefined,
    'conceal-reveal',
  );
  expect(harness.store.history(session)).toEqual([
    { role: 'user', content: 'Question 1' },
    { role: 'assistant', content: 'Answer 1' },
    { role: 'user', content: 'Teach me the loop.' },
    { role: 'assistant', content: 'Solution bearing tutor explanation.' },
    { role: 'user', content: 'Question 3' },
    { role: 'assistant', content: 'Answer 3' },
  ]);

  const diagnosticSession = 'diagnostic-session';
  const diagnosticStep = studyStep({
    id: 'diagnostic-step',
    sessionId: diagnosticSession,
    mode: 'diagnostic',
    reason: 'diagnostic',
    phase: 'awaiting_assessment',
  });
  harness.store.saveStudyStep(diagnosticStep, 'op-diag-start', undefined, 'diag-start');
  harness.store.commit({
    chat: chatTurn(diagnosticSession, 2, {
      create: false,
      tutor: { intent: 'conversation', stepId: diagnosticStep.id, revision: 1 },
    }),
    learnerText: 'Teach me feedback.',
    assistantText: 'Assessment feedback with rationale.',
    stopped: false,
    tutor: { effect: assessmentEffect({ stepId: diagnosticStep.id }) },
  });
  expect(harness.store.history(diagnosticSession)).toEqual([]);
  harness.store.saveStudyStep(
    { ...diagnosticStep, revision: 2, revealed: true, answer: 'Diagnostic answer' },
    'op-diag-reveal',
    undefined,
    'diag-reveal',
  );
  expect(harness.store.history(diagnosticSession)).toEqual([
    { role: 'user', content: 'Teach me feedback.' },
    { role: 'assistant', content: 'Assessment feedback with rationale.' },
  ]);
});

test('escaped tutor effects and message text fit append and transcript page budgets', () => {
  const step = studyStep({ id: 'budget-step', sessionId: 'budget-session' });
  harness.store.saveStudyStep(step, 'op-budget-start', undefined, 'budget-start');
  const text = '\u0001'.repeat(CHAT_MESSAGE_MAX_BYTES);
  const effect = presentEffect({
    stepId: step.id,
    text: '\u0001'.repeat(TUTOR_EFFECT_TEXT_MAX_LENGTH),
    example: '\u0001'.repeat(TUTOR_EFFECT_TEXT_MAX_LENGTH),
    question: '\u0001'.repeat(TUTOR_EFFECT_TEXT_MAX_LENGTH),
    assisted: true,
  });
  const saved = harness.store.commit({
    chat: chatTurn('budget-session', 2, {
      create: false,
      tutor: { intent: 'conversation', stepId: step.id, revision: 1 },
    }),
    learnerText: text,
    assistantText: text,
    stopped: false,
    tutor: { effect },
  });
  expect(saved.messages[1]).toMatchObject({ truncated: true, tutor: effect });
  const event = { kind: 'append', session: saved.session, messages: saved.messages };
  expect(ChatTranscriptEventSchema.safeParse(event).success).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(event))).toBeLessThanOrEqual(CHAT_PAGE_MAX_BYTES - 4096);
  const snapshot = harness.store.transcript('budget-session');
  expect(ChatTranscriptSnapshotSchema.safeParse(snapshot).success).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThanOrEqual(
    CHAT_PAGE_MAX_BYTES - 4096,
  );
  expect(
    snapshot.messages[2]?.role === 'assistant' ? snapshot.messages[2].tutor : undefined,
  ).toEqual(effect);
});

test('program lifecycle projection is attached to transcript snapshots and streamed events', async () => {
  const session = 'program-session';
  const turn = chatTurn(session, 1, { tutor: { intent: 'conversation' } });
  harness.chat.setTutorCommitResolver(() => ({ effect: programEffect('Program goal') }));
  harness.chat.commitTerminal(taskRecord(turn), turn);
  const program: TutorProgram = {
    sessionId: session,
    messageId: 'assistant-1',
    generationId: 'generation-1',
    status: 'queued',
    updatedAt: '2026-12-27T10:00:00.000Z',
  };
  harness.chat.setProgramReader((id) => (id === session ? program : undefined));
  const snapshot = harness.chat.transcript(session);
  expect(snapshot.program).toEqual(program);
  expect(ChatTranscriptSnapshotSchema.safeParse(snapshot).success).toBe(true);

  const sync = createChatSync(harness.chat, harness.sequencer);
  const read = await sync.transcript.read({ sessionId: session }, undefined, undefined);
  expect(read.mode).toBe('snapshot');
  if (read.mode !== 'snapshot') throw new Error('expected snapshot');
  expect(read.snapshot.program).toEqual(program);
  const frames: Array<{ event: ChatTranscriptEvent }> = [];
  const stop = sync.transcript.subscribe({ sessionId: session }, (frame) => {
    frames.push({ event: frame.event });
  });
  const updated = { ...program, status: 'ready' as const, updatedAt: '2026-12-27T10:01:00.000Z' };
  harness.chat.publishProgram(updated);
  expect(frames).toHaveLength(1);
  expect(frames[0]?.event).toMatchObject({
    kind: 'program',
    session: { id: session },
    program: updated,
  });
  expect(ChatTranscriptEventSchema.safeParse(frames[0]?.event).success).toBe(true);
  stop();
  sync.detach();

  expect(() =>
    harness.chat.publishProgram({
      ...program,
      sessionId: 'other',
      updatedAt: 'not-a-date',
    } as never),
  ).toThrowError(expect.objectContaining({ code: 'invalid_request' }));
  expect(harness.chat.transcript(session).program).toEqual(program);
  harness.chat.setProgramReader(undefined);
  expect(harness.chat.transcript(session).program).toBeUndefined();
  harness.chat.publishProgram({ ...program, sessionId: 'missing-session' });
});

test('commits a tutor-presented question with tutorRequest and actual prompt', () => {
  const session = 'presented-question-session';
  const step = studyStep({
    id: 'presented-question-step',
    sessionId: session,
    title: 'Closures',
    topic: 'javascript',
    prompt: 'What is a closure?',
    phase: 'awaiting_answer',
    tutorRequest: {
      messageId: 'assistant-1',
      callId: 'call-1',
      modelId: MODEL_ID,
    },
  });
  const effect: TutorPresentEffect = {
    kind: 'present',
    stepId: step.id,
    revision: 1,
    mode: 'question',
    text: 'Consider a function returning an inner function.',
    question: 'What is a closure?',
    assisted: false,
  };
  const chat = chatTurn(session, 1, { tutor: { intent: 'conversation' } });
  const saved = harness.store.commit({
    chat,
    learnerText: 'Ask me about closures.',
    assistantText: 'What is a closure?',
    stopped: false,
    tutor: { effect, step },
  });
  expect(saved.inserted).toBe(true);
  expect(saved.study?.message.step).toEqual(step);
  expect(harness.store.transcript(session).activeStep).toEqual(step);
  expect(harness.store.transcript(session).messages[2]).toMatchObject({
    role: 'study',
    text: 'Closures',
    step: {
      prompt: 'What is a closure?',
      phase: 'awaiting_answer',
      tutorRequest: step.tutorRequest,
    },
  });

  const replay = harness.store.commit({
    chat,
    learnerText: 'Ask me about closures.',
    assistantText: 'Different replay text.',
    stopped: false,
    tutor: { effect, step },
  });
  expect(replay.inserted).toBe(false);
  expect(harness.store.transcript(session).messages).toHaveLength(3);
  expect(harness.store.transcript(session).activeStep).toEqual(step);
});

test('persists tutorRequest across revisions, operations, replay and fork copies', () => {
  const session = 'tutor-request-session';
  const { step, answered, answer, operationId } = saveAnsweredQuestion({ sessionId: session });
  expect(step.prompt).toBe('What runs after the current stack unwinds?');
  expect(step.phase).toBe('awaiting_answer');
  expect(step.tutorRequest).toEqual({
    messageId: 'assistant-1',
    callId: 'call-1',
    modelId: MODEL_ID,
  });
  expect(harness.store.getStudyStep(step.id)).toEqual(answered);
  expect(harness.store.getStudyStep(step.id)?.tutorRequest).toEqual(step.tutorRequest);
  expect(harness.store.studyOperation(session, operationId)).toEqual(answered);
  expect(harness.store.studyOperationBinding(session, operationId)).toBe(
    answerBinding(step, 1, answer, MODEL_ID),
  );
  expect(harness.store.transcript(session).activeStep).toEqual(answered);

  const replayed = harness.store.saveStudyStep(
    answered,
    operationId,
    undefined,
    answerBinding(step, 1, answer, MODEL_ID),
  );
  expect(replayed.message.step).toEqual(answered);
  expect(replayed.message.step.tutorRequest).toEqual(step.tutorRequest);

  const revealed: StudyStep = {
    ...answered,
    revision: 3,
    revealed: true,
    reference: 'Promise callbacks drain before timers.',
  };
  const next = harness.store.saveStudyStep(revealed, 'op-reveal', undefined, 'reveal');
  expect(next.message.step.tutorRequest).toEqual(step.tutorRequest);
  expect(harness.store.transcript(session).messages.at(-1)).toMatchObject({
    role: 'study',
    step: { revision: 3, tutorRequest: step.tutorRequest },
  });

  expect(() =>
    harness.store.saveStudyStep(
      {
        ...revealed,
        revision: 4,
        tutorRequest: {
          messageId: 'assistant-1',
          callId: 'different-call',
          modelId: MODEL_ID,
        },
      },
      'op-mutate-tutor',
      undefined,
      'mutate-tutor',
    ),
  ).toThrowError(expect.objectContaining({ code: 'conflict' }));
  const withoutTutorRequest = { ...revealed, revision: 4 };
  delete withoutTutorRequest.tutorRequest;
  expect(() =>
    harness.store.saveStudyStep(withoutTutorRequest, 'op-drop-tutor', undefined, 'drop-tutor'),
  ).toThrowError(expect.objectContaining({ code: 'conflict' }));

  const branch = harness.store.fork({ sessionId: session, messageId: step.id });
  const branchCard = harness.store.transcript(branch.id).messages[0];
  expect(branchCard).toMatchObject({
    role: 'study',
    step: {
      readOnly: true,
      tutorRequest: step.tutorRequest,
      prompt: step.prompt,
      revision: 3,
    },
  });
});

test('commits one validated document tree with its pending question, replays identically and strips live ids on fork', async () => {
  const session = 'document-session';
  const { step } = commitDocumentQuestion(session);
  const saved = harness.store.getStudyStep(step.id);
  expect(saved).toEqual(step);
  expect(saved?.tutorRequest?.document).toEqual(choiceDocument);
  const transcript = harness.store.transcript(session);
  expect(ChatTranscriptSnapshotSchema.safeParse(transcript).success).toBe(true);
  expect(transcript.activeStep).toEqual(step);
  expect(transcript.messages.map(({ seq, role }) => [seq, role])).toEqual([
    [1, 'learner'],
    [2, 'assistant'],
    [3, 'study'],
  ]);
  expect(transcript.messages[2]).toMatchObject({
    role: 'study',
    step: { tutorRequest: { document: choiceDocument } },
  });
  expect(
    harness.db.read((sql) =>
      sql.get(
        `SELECT selection, tutor_request AS tutorRequest FROM chat_study_revisions
        WHERE session_id = ? AND step_id = ? AND revision = 1`,
        session,
        step.id,
      ),
    ),
  ).toEqual({ selection: null, tutorRequest: JSON.stringify(step.tutorRequest) });
  expect(effectRows(session)).toEqual([
    { messageId: 'assistant-1', kind: 'present', stepId: step.id },
  ]);

  const replayTurn = chatTurn(session, 1, { tutor: { intent: 'conversation' } });
  const replay = harness.store.commit({
    chat: replayTurn,
    learnerText: 'Ask about growth rates.',
    assistantText: 'Ignored replay text.',
    stopped: false,
    tutor: { effect: { ...presentEffect(), stepId: step.id }, step },
  });
  expect(replay.inserted).toBe(false);
  expect(harness.store.transcript(session).messages).toHaveLength(3);
  expect(harness.store.getStudyStep(step.id)?.tutorRequest?.document).toEqual(choiceDocument);

  const tail = harness.store.transcript(session, { direction: 'tail', limit: 1 });
  expect(ChatTranscriptSnapshotSchema.safeParse(tail).success).toBe(true);
  expect(tail.messages.map(({ seq }) => seq)).toEqual([3]);
  expect(tail.messages[0]).toMatchObject({
    role: 'study',
    step: { tutorRequest: { document: choiceDocument } },
  });
  const older = harness.store.transcript(session, {
    direction: 'before',
    cursor: tail.messages[0]?.seq,
  });
  expect([...older.messages, ...tail.messages].map(({ seq }) => seq)).toEqual([1, 2, 3]);
  expect(older.messages[0]).toMatchObject({ role: 'learner', seq: 1 });

  const sync = createChatSync(harness.chat, harness.sequencer);
  const read = await sync.transcript.read({ sessionId: session }, undefined, undefined);
  expect(read.mode).toBe('snapshot');
  if (read.mode !== 'snapshot') throw new Error('expected snapshot');
  expect(read.snapshot).toEqual(harness.store.transcript(session));
  sync.detach();

  const branch = harness.store.fork({ sessionId: session, messageId: step.id });
  const branchTranscript = harness.store.transcript(branch.id);
  expect(ChatTranscriptSnapshotSchema.safeParse(branchTranscript).success).toBe(true);
  const frozen = branchTranscript.messages[2];
  if (frozen?.role !== 'study') throw new Error('expected frozen study copy');
  expect(frozen.step).toMatchObject({
    readOnly: true,
    prompt: learningDocumentText(choiceDocument),
    tutorRequest: {
      messageId: 'assistant-1',
      callId: 'call-document',
      modelId: MODEL_ID,
    },
  });
  expect(frozen.step.tutorRequest).not.toHaveProperty('document');
  expect(JSON.stringify(frozen.step)).not.toContain('occurrence-document-1');
  expect(JSON.stringify(frozen.step)).not.toContain('opt-log');
});

test('publishes a document question with the committed turn and replays it on a stale cursor', async () => {
  const session = 'document-stream-session';
  const sync = createChatSync(harness.chat, harness.sequencer);
  const frames: Array<{ epoch: string; syncId: number; event: ChatTranscriptEvent }> = [];
  const stop = sync.transcript.subscribe({ sessionId: session }, (frame) => frames.push(frame));
  const turn = chatTurn(session, 1, { tutor: { intent: 'conversation' } });
  const step = studyStep({
    id: 'stream-document-step',
    sessionId: session,
    prompt: 'Which term grows more slowly?',
    phase: 'awaiting_answer',
    tutorRequest: {
      messageId: turn.assistantMessageId,
      callId: 'call-document',
      modelId: MODEL_ID,
      document: choiceDocument,
    },
  });
  const effect: TutorPresentEffect = {
    kind: 'present',
    stepId: step.id,
    revision: 1,
    mode: 'question',
    text: 'Which term grows more slowly?',
    question: step.prompt,
    assisted: false,
  };
  harness.chat.setTutorCommitResolver(() => ({ effect, step }));
  harness.chat.commitTerminal(
    taskRecord(turn, {
      learner: 'Ask about growth rates.',
      answer: 'Which term grows more slowly?',
    }),
    turn,
  );
  expect(frames.map(({ event }) => event.kind)).toEqual(['append', 'study']);
  for (const frame of frames) {
    expect(ChatTranscriptEventSchema.safeParse(frame.event).success).toBe(true);
  }
  const append = frames[0]?.event;
  if (append?.kind !== 'append') throw new Error('expected append first');
  expect(JSON.stringify(append)).not.toContain('occurrence-document-1');
  expect(frames[1]?.event).toMatchObject({
    kind: 'study',
    message: {
      step: {
        tutorRequest: { document: choiceDocument },
      },
    },
  });
  const replay = await sync.transcript.read(
    { sessionId: session },
    { epoch: frames[0]!.epoch, afterSyncId: 0 },
    undefined,
  );
  expect(replay).toMatchObject({ mode: 'snapshot', reason: 'cursor_expired' });
  if (replay.mode !== 'snapshot') throw new Error('expected snapshot');
  expect(replay.snapshot).toEqual(harness.store.transcript(session));
  expect(replay.snapshot.messages[2]).toMatchObject({
    role: 'study',
    step: { tutorRequest: { document: choiceDocument } },
  });
  stop();
  sync.detach();
});

test('rejects documents without their committed tutor origin and rejects document mutation', () => {
  const invalid = expect.objectContaining({ code: 'invalid_request' });
  const conflict = expect.objectContaining({ code: 'conflict' });

  const turn = chatTurn('forged-origin-session', 1, { tutor: { intent: 'conversation' } });
  const forged = studyStep({
    id: 'forged-origin-step',
    sessionId: 'forged-origin-session',
    prompt: 'Which term grows more slowly?',
    phase: 'awaiting_answer',
    tutorRequest: {
      messageId: 'some-other-message',
      callId: 'call-document',
      modelId: MODEL_ID,
      document: choiceDocument,
    },
  });
  expect(() =>
    harness.store.commit({
      chat: turn,
      learnerText: 'Ask about growth rates.',
      assistantText: 'Which term grows more slowly?',
      stopped: false,
      tutor: {
        effect: {
          kind: 'present',
          stepId: forged.id,
          revision: 1,
          mode: 'question',
          text: 'Which term grows more slowly?',
          question: forged.prompt,
          assisted: false,
        },
        step: forged,
      },
    }),
  ).toThrowError(invalid);
  expect(harness.store.get('forged-origin-session')).toBeUndefined();
  expect(harness.store.getStudyStep('forged-origin-step')).toBeUndefined();

  const boundTurn = chatTurn('bound-origin-session', 1, {
    tutor: { intent: 'conversation', stepId: 'other-step', revision: 1 },
  });
  const bound = studyStep({
    id: 'bound-origin-step',
    sessionId: 'bound-origin-session',
    prompt: 'Which term grows more slowly?',
    phase: 'awaiting_answer',
    tutorRequest: {
      messageId: boundTurn.assistantMessageId,
      callId: 'call-document',
      modelId: MODEL_ID,
      document: choiceDocument,
    },
  });
  expect(() =>
    harness.store.commit({
      chat: boundTurn,
      learnerText: 'Ask about growth rates.',
      assistantText: 'Which term grows more slowly?',
      stopped: false,
      tutor: {
        effect: {
          kind: 'present',
          stepId: bound.id,
          revision: 1,
          mode: 'question',
          text: 'Which term grows more slowly?',
          question: bound.prompt,
          assisted: false,
        },
        step: bound,
      },
    }),
  ).toThrowError(invalid);

  const session = 'document-immutable-session';
  const { step } = commitDocumentQuestion(session);
  const mutatedDocument: LearningDocument = {
    ...choiceDocument,
    blocks: choiceDocument.blocks.map((block) =>
      block.id === 'markdown-doc-1' ? { ...block, text: 'Changed question.' } : block,
    ),
  };
  expect(() =>
    harness.store.saveStudyStep(
      {
        ...step,
        phase: 'discussing',
        revision: 2,
        answer: 'Unrelated.',
        tutorRequest: { ...step.tutorRequest!, document: mutatedDocument },
      },
      'op-document-mutation',
      undefined,
      'mutation',
    ),
  ).toThrowError(conflict);
  const dropped = { ...step, phase: 'discussing' as const, revision: 2, answer: 'Unrelated.' };
  delete dropped.tutorRequest;
  expect(() =>
    harness.store.saveStudyStep(dropped, 'op-document-dropped', undefined, 'dropped'),
  ).toThrowError(conflict);
  expect(harness.store.getStudyStep(step.id)).toEqual(step);

  expect(() =>
    harness.store.commit({
      chat: chatTurn('effect-document-session', 1, { tutor: { intent: 'conversation' } }),
      learnerText: 'Ask.',
      assistantText: 'Answer.',
      stopped: false,
      tutor: {
        effect: {
          ...presentEffect({ stepId: 'effect-document-step' }),
          document: choiceDocument,
        } as never,
      },
    }),
  ).toThrowError(invalid);
  expect(harness.store.get('effect-document-session')).toBeUndefined();
});

test('claims a paid selection review only against the saved canonical answer and selection', () => {
  const session = 'selection-claim-session';
  const { step } = commitDocumentQuestion(session);
  const derived = learningAnswer(choiceDocument, ['opt-log']);
  if (derived === undefined) throw new Error('expected derived answer');
  const answered: StudyStep = {
    ...step,
    phase: 'discussing',
    revision: 2,
    answer: derived,
    selection: ['opt-log'],
  };
  const operationId = 'op-selection-answer';
  harness.store.saveStudyStep(
    answered,
    operationId,
    undefined,
    selectionAnswerBinding(step.id, 1, derived, MODEL_ID, ['opt-log']),
  );
  const turn = responseTurn(session, 2, answered, operationId);
  harness.store.claimTutorResponse(turn);
  expect(harness.store.getStudyStep(step.id)).toEqual(answered);
  expect(harness.store.committedTurn(turn)).toBeUndefined();

  const prepare = (
    sessionId: string,
    binding: (answer: string) => string,
  ): { answered: StudyStep; operationId: string } => {
    const prepared = commitDocumentQuestion(sessionId);
    const answer = learningAnswer(choiceDocument, ['opt-log']);
    if (answer === undefined) throw new Error('expected derived answer');
    const next: StudyStep = {
      ...prepared.step,
      phase: 'discussing',
      revision: 2,
      answer,
      selection: ['opt-log'],
    };
    const opId = `op-${sessionId}`;
    harness.store.saveStudyStep(next, opId, undefined, binding(answer));
    return { answered: next, operationId: opId };
  };
  const conflict = expect.objectContaining({ code: 'conflict' });

  const mismatchedSelection = prepare('selection-mismatch-session', (answer) =>
    selectionAnswerBinding('step-selection-mismatch-session', 1, answer, MODEL_ID, ['opt-linear']),
  );
  expect(() =>
    harness.store.claimTutorResponse(
      responseTurn(
        'selection-mismatch-session',
        2,
        mismatchedSelection.answered,
        mismatchedSelection.operationId,
      ),
    ),
  ).toThrowError(conflict);

  const legacyBinding = prepare('selection-legacy-session', (answer) =>
    answerBinding({ id: 'step-selection-legacy-session' } as StudyStep, 1, answer, MODEL_ID),
  );
  expect(() =>
    harness.store.claimTutorResponse(
      responseTurn(
        'selection-legacy-session',
        2,
        legacyBinding.answered,
        legacyBinding.operationId,
      ),
    ),
  ).toThrowError(conflict);

  const manualSelection = prepare('selection-manual-session', (answer) =>
    selectionAnswerBinding('step-selection-manual-session', 1, answer, null, ['opt-log']),
  );
  expect(() =>
    harness.store.claimTutorResponse(
      responseTurn(
        'selection-manual-session',
        2,
        manualSelection.answered,
        manualSelection.operationId,
      ),
    ),
  ).toThrowError(conflict);

  const drifted = prepare('selection-drift-session', (answer) =>
    selectionAnswerBinding('step-selection-drift-session', 1, answer, MODEL_ID, ['opt-log']),
  );
  harness.db.write((sql) =>
    sql.run(
      `UPDATE chat_study_revisions SET selection = NULL
      WHERE session_id = 'selection-drift-session' AND step_id = ? AND revision = 2`,
      drifted.answered.id,
    ),
  );
  expect(() =>
    harness.store.claimTutorResponse(
      responseTurn('selection-drift-session', 2, drifted.answered, drifted.operationId),
    ),
  ).toThrowError(conflict);
});

test('stopped output and a late success never publish a document question', async () => {
  const session = 'stopped-document-session';
  const turn = chatTurn(session, 1, { tutor: { intent: 'conversation' } });
  const step = studyStep({
    id: 'stopped-document-step',
    sessionId: session,
    prompt: 'Which term grows more slowly?',
    phase: 'awaiting_answer',
    tutorRequest: {
      messageId: turn.assistantMessageId,
      callId: 'call-document',
      modelId: MODEL_ID,
      document: choiceDocument,
    },
  });
  const effect: TutorPresentEffect = {
    kind: 'present',
    stepId: step.id,
    revision: 1,
    mode: 'question',
    text: 'Which term grows more slowly?',
    question: step.prompt,
    assisted: false,
  };
  harness.chat.setTutorCommitResolver(() => ({ effect, step }));
  const record = taskRecord(turn, { id: 'task-document-stop', status: 'cancelled' });
  await harness.taskStore.save(record);
  harness.taskContent.apply({
    type: 'segment_start',
    taskId: 'task-document-stop',
    attempt: 1,
    segment: 0,
  });
  harness.taskContent.apply({
    type: 'delta',
    taskId: 'task-document-stop',
    attempt: 1,
    segment: 0,
    kind: 'text',
    delta: 'Partial document question',
  });
  await expect(
    harness.chat.stop('task-document-stop', async () => {
      harness.chat.claimCancellation('task-document-stop');
      return true;
    }),
  ).resolves.toBe(true);
  harness.chat.commitTerminal(record, turn);
  const stopped = harness.store.transcript(session).messages.at(-1);
  expect(stopped).toMatchObject({
    role: 'assistant',
    text: 'Partial document question',
    status: 'stopped',
  });
  expect(stopped).not.toHaveProperty('tutor');
  expect(harness.store.getStudyStep(step.id)).toBeUndefined();
  expect(effectRows(session)).toEqual([]);

  const late = harness.store.commit({
    chat: turn,
    learnerText: 'Question turn-1',
    assistantText: 'Late document question',
    stopped: false,
    tutor: { effect, step },
  });
  expect(late.inserted).toBe(false);
  expect(harness.store.getStudyStep(step.id)).toBeUndefined();
  expect(effectRows(session)).toEqual([]);
});

test('rolls back a document question tree atomically when effect persistence fails', () => {
  const session = 'atomic-document-session';
  const turn = chatTurn(session, 1, { tutor: { intent: 'conversation' } });
  const step = studyStep({
    id: 'atomic-document-step',
    sessionId: session,
    prompt: 'Which term grows more slowly?',
    phase: 'awaiting_answer',
    tutorRequest: {
      messageId: turn.assistantMessageId,
      callId: 'call-document',
      modelId: MODEL_ID,
      document: choiceDocument,
    },
  });
  const effect: TutorPresentEffect = {
    kind: 'present',
    stepId: step.id,
    revision: 1,
    mode: 'question',
    text: 'Which term grows more slowly?',
    question: step.prompt,
    assisted: false,
  };
  harness.db.write((sql) =>
    sql.exec(
      `CREATE TRIGGER fail_document_effect BEFORE INSERT ON chat_tutor_effects
      BEGIN SELECT RAISE(ABORT, 'sensitive failure'); END`,
    ),
  );
  const error = expect.objectContaining({
    code: 'internal',
    message: 'Chat storage is unavailable.',
  });
  expect(() =>
    harness.store.commit({
      chat: turn,
      learnerText: 'Ask about growth rates.',
      assistantText: 'Which term grows more slowly?',
      stopped: false,
      tutor: { effect, step },
    }),
  ).toThrowError(error);
  expect(harness.store.get(session)).toBeUndefined();
  expect(harness.store.getStudyStep(step.id)).toBeUndefined();
  expect(effectRows(session)).toEqual([]);
  expect(
    harness.db.read((sql) =>
      sql.get('SELECT count(*) AS count FROM chat_messages WHERE session_id = ?', session),
    ),
  ).toEqual({ count: 0 });
  harness.db.write((sql) => sql.exec('DROP TRIGGER fail_document_effect'));
  const saved = harness.store.commit({
    chat: turn,
    learnerText: 'Ask about growth rates.',
    assistantText: 'Which term grows more slowly?',
    stopped: false,
    tutor: { effect, step },
  });
  expect(saved.inserted).toBe(true);
  expect(harness.store.getStudyStep(step.id)).toEqual(step);
});

test('validates tutor widget lists in turn metadata', () => {
  const valid = chatTurn('widget-session', 1, {
    tutor: { intent: 'conversation', widgets: ['ai-tutor/Ordering@1'] },
  });
  expect(() => harness.store.assertTurnAvailable(valid)).not.toThrow();
  expect(() =>
    harness.store.commit({
      chat: valid,
      learnerText: 'Question',
      assistantText: 'Answer',
      stopped: false,
    }),
  ).not.toThrow();

  const invalid = expect.objectContaining({ code: 'invalid_request' });
  expect(() =>
    harness.store.assertTurnAvailable(
      chatTurn('widget-bad', 1, {
        tutor: { intent: 'conversation', widgets: ['ai-tutor/Ordering@1\0'] },
      }),
    ),
  ).toThrowError(invalid);
  expect(() =>
    harness.store.assertTurnAvailable(
      chatTurn('widget-bad', 1, {
        tutor: {
          intent: 'response',
          stepId: 'step-1',
          revision: 1,
          operationId: 'op-1',
          widgets: ['ai-tutor/Ordering@1'],
        },
      }),
    ),
  ).toThrowError(invalid);
});

test('document-bearing study events and transcript pages stay within byte budgets', () => {
  const session = 'document-budget-session';
  const largeDocument: LearningDocument = {
    version: 1,
    occurrenceId: 'occurrence-budget',
    blocks: [
      {
        id: 'markdown-budget-a',
        kind: 'markdown',
        text: '\u0001'.repeat(4096),
      },
      {
        id: 'markdown-budget-b',
        kind: 'markdown',
        text: '\u0001'.repeat(1200),
      },
      {
        id: 'choice-budget',
        kind: 'choice',
        label: 'Choose one',
        options: [
          { id: 'opt-one', label: 'One' },
          { id: 'opt-two', label: 'Two' },
        ],
      },
      { id: 'submit-budget', kind: 'submit' },
    ],
  };
  const turn = chatTurn(session, 1, {
    goal: '\u0001'.repeat(LLM_SETTINGS_STRING_MAX_LENGTH),
    tutor: { intent: 'conversation' },
  });
  const step = studyStep({
    id: 'budget-document-step',
    sessionId: session,
    prompt: '\u0001'.repeat(32_000),
    phase: 'awaiting_answer',
    tutorRequest: {
      messageId: turn.assistantMessageId,
      callId: 'call-budget',
      modelId: MODEL_ID,
      document: largeDocument,
    },
  });
  const effect: TutorPresentEffect = {
    kind: 'present',
    stepId: step.id,
    revision: 1,
    mode: 'question',
    text: '\u0001'.repeat(TUTOR_EFFECT_TEXT_MAX_LENGTH),
    example: '\u0001'.repeat(TUTOR_EFFECT_TEXT_MAX_LENGTH),
    question: '\u0001'.repeat(TUTOR_EFFECT_TEXT_MAX_LENGTH),
    assisted: false,
  };
  const text = '\u0001'.repeat(CHAT_MESSAGE_MAX_BYTES);
  const saved = harness.store.commit({
    chat: turn,
    learnerText: text,
    assistantText: text,
    stopped: false,
    tutor: { effect, step },
  });
  expect(saved.study?.message.step.tutorRequest?.document).toEqual(largeDocument);
  expect(saved.study?.message.step.prompt).toBe('\u0001'.repeat(32_000));
  const append = { kind: 'append' as const, session: saved.session, messages: saved.messages };
  expect(ChatTranscriptEventSchema.safeParse(append).success).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(append))).toBeLessThanOrEqual(CHAT_PAGE_MAX_BYTES - 4096);
  // The live append carries only the text messages and tutor effect; the document and study
  // prompt ride the separate study event instead of consuming the append effect headroom.
  expect(JSON.stringify(append)).not.toContain('occurrence-budget');
  expect(JSON.stringify(append)).not.toContain('markdown-budget');
  const studyEvent = {
    kind: 'study' as const,
    session: saved.session,
    message: saved.study!.message,
  };
  expect(ChatTranscriptEventSchema.safeParse(studyEvent).success).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(studyEvent))).toBeLessThanOrEqual(
    CHAT_PAGE_MAX_BYTES - 4096,
  );
  expect(studyEvent.message.step.tutorRequest?.document).toEqual(largeDocument);

  let page = harness.store.transcript(session);
  const seen: number[] = [];
  for (;;) {
    expect(ChatTranscriptSnapshotSchema.safeParse(page).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(CHAT_PAGE_MAX_BYTES - 4096);
    seen.unshift(...page.messages.map(({ seq }) => seq));
    if (!page.hasOlder) break;
    page = harness.store.transcript(session, {
      direction: 'before',
      cursor: page.messages[0]!.seq,
    });
  }
  expect(seen).toEqual([1, 2, 3]);
  expect(harness.store.history(session)).toEqual([]);
});

test('program projection participates in transcript paging budget near cap with an active document', () => {
  const pageLimit = CHAT_PAGE_MAX_BYTES - 4096;
  const session = 'program-document-budget-session';
  const nearCapDocument: LearningDocument = {
    version: 1,
    occurrenceId: 'occurrence-program-budget',
    blocks: [
      {
        id: 'markdown-program-budget-a',
        kind: 'markdown',
        text: '\u0001'.repeat(4096),
      },
      {
        id: 'markdown-program-budget-b',
        kind: 'markdown',
        text: '\u0001'.repeat(1200),
      },
      {
        id: 'choice-program-budget',
        kind: 'choice',
        label: 'Choose one',
        options: [
          { id: 'opt-one-program-budget', label: 'One' },
          { id: 'opt-two-program-budget', label: 'Two' },
        ],
      },
      { id: 'submit-program-budget', kind: 'submit' },
    ],
  };
  const prompt = '\u0001'.repeat(32_000);
  const turn = chatTurn(session, 1, { tutor: { intent: 'conversation' } });
  const step = studyStep({
    id: 'program-budget-document-step',
    sessionId: session,
    prompt,
    phase: 'awaiting_answer',
    tutorRequest: {
      messageId: turn.assistantMessageId,
      callId: 'call-program-budget',
      modelId: MODEL_ID,
      document: nearCapDocument,
    },
  });
  const effect = presentEffect({
    stepId: step.id,
    mode: 'question',
    text: '\u0001'.repeat(TUTOR_EFFECT_TEXT_MAX_LENGTH),
    example: '\u0001'.repeat(TUTOR_EFFECT_TEXT_MAX_LENGTH),
    question: '\u0001'.repeat(TUTOR_EFFECT_TEXT_MAX_LENGTH),
    assisted: false,
  });
  harness.chat.setTutorCommitResolver(() => ({ effect, step }));
  harness.chat.commitTerminal(
    taskRecord(turn, {
      learner: 'Ask about growth rates. '.repeat(20),
      answer: 'Which term grows more slowly?',
    }),
    turn,
  );
  const append = harness.events.find(({ transcript }) => transcript?.kind === 'append')?.transcript;
  const study = harness.events.find(({ transcript }) => transcript?.kind === 'study')?.transcript;
  if (append?.kind !== 'append' || study?.kind !== 'study')
    throw new Error('expected committed document events');
  expect(Buffer.byteLength(JSON.stringify(append))).toBeLessThanOrEqual(pageLimit);
  expect(Buffer.byteLength(JSON.stringify(study))).toBeLessThanOrEqual(pageLimit);
  expect(JSON.stringify(append)).not.toContain('occurrence-program-budget');
  expect(study.message.step.prompt).toBe(prompt);
  expect(study.message.step.tutorRequest?.document).toEqual(nearCapDocument);
  const selection = ['opt-two-program-budget'];
  const canonical = learningAnswer(nearCapDocument, selection);
  if (canonical === undefined) throw new Error('expected canonical document answer');
  harness.store.saveStudyStep(
    {
      ...step,
      phase: 'discussing',
      revision: 2,
      answer: canonical,
      selection,
    },
    'op-program-budget-answer',
    undefined,
    JSON.stringify(['answer', step.id, 1, canonical, null, null, selection]),
  );

  harness.store.commit({
    chat: chatTurn(session, 2, { create: false }),
    learnerText: 'a'.repeat(250_000),
    assistantText: 'b'.repeat(250_000),
    stopped: false,
  });
  const beforeProbe = Buffer.byteLength(JSON.stringify(harness.store.transcript(session)));
  harness.store.commit({
    chat: chatTurn(session, 3, { create: false }),
    learnerText: 'x',
    assistantText: 'y',
    stopped: false,
  });
  const withProbe = Buffer.byteLength(JSON.stringify(harness.store.transcript(session)));
  const overhead = withProbe - beforeProbe - 2;
  const textLength = Math.floor((pageLimit - 32 - withProbe - overhead) / 2);
  expect(textLength).toBeGreaterThan(0);
  expect(textLength).toBeLessThanOrEqual(CHAT_MESSAGE_MAX_BYTES);
  harness.store.commit({
    chat: chatTurn(session, 4, { create: false }),
    learnerText: 'z'.repeat(textLength),
    assistantText: 'w'.repeat(textLength),
    stopped: false,
  });
  const withoutProgram = Buffer.byteLength(JSON.stringify(harness.store.transcript(session)));
  expect(harness.store.transcript(session).messages).toHaveLength(9);
  expect(withoutProgram).toBeLessThanOrEqual(pageLimit - 1);
  expect(withoutProgram).toBeGreaterThan(pageLimit - 64);

  const program: TutorProgram = {
    sessionId: session,
    messageId: 'assistant-1',
    generationId: 'generation-1',
    status: 'queued',
    updatedAt: '2026-12-27T10:00:00.000Z',
  };
  expect(withoutProgram + Buffer.byteLength(JSON.stringify(program)) + 11).toBeGreaterThan(
    pageLimit,
  );
  harness.chat.setProgramReader((id) => (id === session ? program : undefined));
  const first = harness.chat.transcript(session);
  expect(first.program).toEqual(program);
  expect(first.hasOlder).toBe(true);
  expect(first.truncated).toBe(true);
  expect(first.messages.length).toBeLessThan(9);
  expect(first.activeStep?.prompt).toBe(prompt);
  expect(first.activeStep?.tutorRequest?.document).toEqual(nearCapDocument);
  expect(first.activeStep?.selection).toEqual(selection);
  expect(first.activeStep?.answer).toBe(canonical);
  const studyCard = first.messages.find((message) => message.role === 'study');
  expect(studyCard?.role === 'study' ? studyCard.step.tutorRequest?.document : undefined).toEqual(
    nearCapDocument,
  );

  const seen: number[] = [];
  let page = first;
  for (;;) {
    expect(ChatTranscriptSnapshotSchema.safeParse(page).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(pageLimit);
    expect(page.program).toEqual(program);
    expect(page.activeStep?.prompt).toBe(prompt);
    expect(page.activeStep?.tutorRequest?.document).toEqual(nearCapDocument);
    expect(page.activeStep?.selection).toEqual(selection);
    expect(page.activeStep?.answer).toBe(canonical);
    seen.unshift(...page.messages.map(({ seq }) => seq));
    if (!page.hasOlder) break;
    page = harness.chat.transcript(session, {
      direction: 'before',
      cursor: page.messages[0]!.seq,
    });
  }
  expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('claims one explicit paid review and keeps response turns out of ordinary model context', () => {
  const session = 'response-session';
  const { step, answered, answer, operationId } = saveAnsweredQuestion({ sessionId: session });
  const turn = responseTurn(session, 2, answered, operationId);
  harness.store.claimTutorResponse(turn);
  expect(harness.store.getStudyStep(step.id)).toEqual(answered);
  expect(harness.store.transcript(session).activeStep).toEqual(answered);

  const effect = assessmentEffect({
    stepId: answered.id,
    revision: answered.revision,
    outcome: 'partial',
    rationale: 'Good order, but the justification was incomplete.',
    misconception: undefined,
    assisted: false,
  });
  const saved = harness.store.commit({
    chat: turn,
    learnerText: TUTOR_RESPONSE_TEXT,
    assistantText: 'Feedback on the submitted answer.',
    stopped: false,
    tutor: { effect },
  });
  expect(saved.inserted).toBe(true);
  const snapshot = harness.store.transcript(session);
  expect(ChatTranscriptSnapshotSchema.safeParse(snapshot).success).toBe(true);
  expect(snapshot.messages.map(({ role, text }) => [role, text])).toEqual([
    ['study', 'Event loop'],
    ['learner', TUTOR_RESPONSE_TEXT],
    ['assistant', 'Feedback on the submitted answer.'],
  ]);
  expect(snapshot.messages[0]).toMatchObject({
    role: 'study',
    step: {
      tutorRequest: answered.tutorRequest,
      prompt: answered.prompt,
      answer,
    },
  });
  expect(snapshot.messages[2]).toMatchObject({
    role: 'assistant',
    tutor: { kind: 'assessment', stepId: answered.id, revision: answered.revision },
  });
  expect(harness.store.history(session)).toEqual([]);
  expect(harness.store.recentLearnerMessages(session)).toEqual([]);

  harness.store.commit({
    chat: chatTurn(session, 3, { create: false }),
    learnerText: 'What about timers?',
    assistantText: 'Timers are macrotasks.',
    stopped: false,
  });
  expect(harness.store.history(session)).toEqual([
    { role: 'user', content: 'What about timers?' },
    { role: 'assistant', content: 'Timers are macrotasks.' },
  ]);
  expect(harness.store.recentLearnerMessages(session, 10)).toEqual([
    { role: 'user', content: 'What about timers?' },
  ]);

  const branch = harness.store.fork({ sessionId: session, messageId: 'assistant-2' });
  const branchTranscript = harness.store.transcript(branch.id);
  expect(ChatTranscriptSnapshotSchema.safeParse(branchTranscript).success).toBe(true);
  expect(branchTranscript.messages.map(({ role, text }) => [role, text])).toEqual([
    ['study', 'Event loop'],
    ['learner', TUTOR_RESPONSE_TEXT],
    ['assistant', 'Feedback on the submitted answer.'],
  ]);
  expect(branchTranscript.messages[0]).toMatchObject({
    role: 'study',
    step: {
      readOnly: true,
      tutorRequest: answered.tutorRequest,
      prompt: answered.prompt,
      answer,
      revision: 2,
    },
  });
  expect(harness.store.history(branch.id)).toEqual([]);
  expect(harness.store.recentLearnerMessages(branch.id)).toEqual([]);

  const frozen = branchTranscript.messages[0];
  if (frozen?.role !== 'study') throw new Error('expected frozen study copy');
  expect(() =>
    harness.store.claimTutorResponse(responseTurn(branch.id, 7, frozen.step, operationId)),
  ).toThrowError(expect.objectContaining({ code: 'conflict' }));
});

test('rejects stale, mismatched, duplicate and conflicting response claims and preserves manual recovery', () => {
  const conflict = expect.objectContaining({ code: 'conflict' });

  expect(() =>
    harness.store.claimTutorResponse(
      responseTurn(
        'missing-session',
        2,
        studyStep({ id: 'missing-step', sessionId: 'missing-session' }),
        'op',
      ),
    ),
  ).toThrowError(expect.objectContaining({ code: 'not_found' }));
  expect(() =>
    harness.store.claimTutorResponse(
      chatTurn('conversation-session', 1, { tutor: { intent: 'conversation' } }),
    ),
  ).toThrowError(expect.objectContaining({ code: 'invalid_request' }));

  const principal = saveAnsweredQuestion({ sessionId: 'principal-session' });
  expect(() =>
    harness.store.claimTutorResponse(
      responseTurn('principal-session', 2, principal.answered, principal.operationId, {
        revision: 1,
      }),
    ),
  ).toThrowError(conflict);
  expect(() =>
    harness.store.claimTutorResponse(
      responseTurn('principal-session', 2, principal.answered, 'missing-operation'),
    ),
  ).toThrowError(conflict);
  expect(() =>
    harness.store.claimTutorResponse(
      responseTurn('principal-session', 2, principal.answered, 'op-start-principal-session'),
    ),
  ).toThrowError(conflict);
  expect(() =>
    harness.store.claimTutorResponse(
      responseTurn('principal-session', 2, principal.answered, principal.operationId, {
        modelId: OTHER_MODEL_ID,
      }),
    ),
  ).toThrowError(conflict);

  const unpinned = saveAnsweredQuestion({
    sessionId: 'pinned-session',
    tutorRequest: { messageId: 'assistant-1', callId: 'call-1', modelId: OTHER_MODEL_ID },
  });
  expect(() =>
    harness.store.claimTutorResponse(
      responseTurn('pinned-session', 2, unpinned.answered, unpinned.operationId),
    ),
  ).toThrowError(conflict);

  const legacy = saveAnsweredQuestion({ sessionId: 'legacy-binding-session', reviewModelId: null });
  expect(() =>
    harness.store.claimTutorResponse(
      responseTurn('legacy-binding-session', 2, legacy.answered, legacy.operationId),
    ),
  ).toThrowError(conflict);

  const mismatched = saveAnsweredQuestion({
    sessionId: 'mismatched-answer-session',
    bindingAnswer: 'A different saved answer.',
  });
  expect(() =>
    harness.store.claimTutorResponse(
      responseTurn('mismatched-answer-session', 2, mismatched.answered, mismatched.operationId),
    ),
  ).toThrowError(conflict);

  const drift = saveAnsweredQuestion({ sessionId: 'concept-drift-session' });
  harness.db.write((sql) =>
    sql.run(
      `UPDATE chat_study_steps SET concept_version = 'v2' WHERE session_id = ? AND id = ?`,
      'concept-drift-session',
      drift.step.id,
    ),
  );
  expect(() =>
    harness.store.claimTutorResponse(
      responseTurn('concept-drift-session', 2, drift.answered, drift.operationId),
    ),
  ).toThrowError(conflict);

  const forks = saveAnsweredQuestion({ sessionId: 'fork-session' });
  const branch = harness.store.fork({ sessionId: 'fork-session', messageId: forks.step.id });
  const frozen = harness.store.transcript(branch.id).messages[0];
  if (frozen?.role !== 'study') throw new Error('expected frozen study copy');
  expect(() =>
    harness.store.claimTutorResponse(responseTurn(branch.id, 2, frozen.step, forks.operationId)),
  ).toThrowError(conflict);

  const finished = saveAnsweredQuestion({ sessionId: 'finished-session' });
  harness.store.saveStudyStep(
    {
      ...finished.answered,
      revision: 3,
      phase: 'completed',
      outcome: 'correct',
      syncId: 7,
    },
    'op-confirm-finished-session',
    undefined,
    JSON.stringify(['confirm', finished.answered.id, 2, null, 'correct']),
  );
  expect(() =>
    harness.store.claimTutorResponse(
      responseTurn('finished-session', 2, finished.answered, finished.operationId),
    ),
  ).toThrowError(conflict);

  const duplicate = saveAnsweredQuestion({ sessionId: 'duplicate-session' });
  const first = responseTurn('duplicate-session', 2, duplicate.answered, duplicate.operationId);
  harness.store.claimTutorResponse(first);
  expect(() => harness.store.claimTutorResponse(first)).toThrowError(conflict);
  expect(() =>
    harness.store.claimTutorResponse(
      responseTurn('duplicate-session', 3, duplicate.answered, duplicate.operationId),
    ),
  ).toThrowError(conflict);
  expect(() =>
    harness.store.claimTutorResponse(
      responseTurn('duplicate-session', 2, duplicate.answered, 'op-other-duplicate'),
    ),
  ).toThrowError(conflict);
  expect(harness.store.committedTurn(first)).toBeUndefined();

  const manual = saveAnsweredQuestion({
    sessionId: 'manual-recovery-session',
    tutorRequest: null,
  });
  const manualTurn = responseTurn(
    'manual-recovery-session',
    2,
    manual.answered,
    manual.operationId,
  );
  harness.store.claimTutorResponse(manualTurn);
  expect(harness.store.getStudyStep(manual.answered.id)).toEqual(manual.answered);
  expect(harness.store.transcript('manual-recovery-session').activeStep).toEqual(manual.answered);
  const manualFinished = harness.store.saveStudyStep(
    {
      ...manual.answered,
      revision: 3,
      phase: 'completed',
      outcome: 'partial',
      syncId: 9,
    },
    'op-confirm-manual-recovery-session',
    undefined,
    JSON.stringify(['confirm', manual.answered.id, 2, null, 'partial']),
  );
  expect(manualFinished.message.step.phase).toBe('completed');
  expect(harness.store.transcript('manual-recovery-session').activeStep).toBeUndefined();
  const manualCard = harness.store.transcript('manual-recovery-session').messages.at(-1);
  expect(manualCard).toMatchObject({
    role: 'study',
    step: { phase: 'completed', outcome: 'partial', syncId: 9 },
  });
  if (manualCard?.role !== 'study') throw new Error('expected study card');
  expect(manualCard.step).not.toHaveProperty('tutorRequest');
});

test('fork keeps readable effect text when the assistant output was blank', () => {
  const session = 'blank-assistant-session';
  const step = studyStep({ id: 'blank-assistant-step', sessionId: session });
  harness.store.saveStudyStep(step, 'op-blank-start', undefined, 'blank-start');
  const effect: TutorPresentEffect = {
    kind: 'present',
    stepId: step.id,
    revision: 1,
    mode: 'hint',
    text: 'Look at which queue drains first.',
    assisted: false,
  };
  harness.store.commit({
    chat: chatTurn(session, 2, {
      create: false,
      tutor: { intent: 'conversation', stepId: step.id, revision: 1 },
    }),
    learnerText: 'Can I get a hint?',
    assistantText: '',
    stopped: false,
    tutor: { effect },
  });
  expect(harness.store.transcript(session).messages.at(-1)).toMatchObject({
    role: 'assistant',
    text: '',
    tutor: effect,
  });
  const branch = harness.store.fork({ sessionId: session, messageId: 'assistant-2' });
  const copied = harness.store.transcript(branch.id).messages.at(-1);
  expect(copied).toMatchObject({
    role: 'assistant',
    text: 'Look at which queue drains first.',
  });
  expect(copied).not.toHaveProperty('tutor');
});
