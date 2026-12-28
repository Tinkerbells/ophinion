import {
  CHAT_PAGE_MAX_BYTES,
  ChatSessionSummarySchema,
  ChatTranscriptEventSchema,
  ChatTranscriptSnapshotSchema,
  ChatTurnSchema,
  STUDY_STEP_ANSWER_MAX_LENGTH,
  StudyStepSchema,
  learningAnswer,
  learningDocumentText,
  type ExerciseActivity,
  type ExerciseItem,
  type ExercisePin,
  type LearningDocument,
  type StudyStep,
  type TutorPresentEffect,
} from '@ophinion/protocol/llm';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { openDaemonDatabase, type DaemonDatabase } from '../database/index.js';
import { ChatSessionStore, chatSessionsModule } from './chat-store.js';
import { maskTestHistoryStep, redactWithdrawnStep } from './study-store.js';

let db: DaemonDatabase;
let store: ChatSessionStore;
const modelId = 'local%2Fprovider/org/model';

function step(overrides: Partial<StudyStep> = {}): StudyStep {
  return {
    id: 'step-1',
    sessionId: 'session-1',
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

const exerciseDocument: LearningDocument = {
  version: 1,
  occurrenceId: 'exercise-occurrence',
  blocks: [
    { id: 'exercise-markdown', kind: 'markdown', text: 'Explain the event loop order.' },
    { id: 'exercise-answer', kind: 'answer', label: 'Your answer' },
    { id: 'exercise-submit', kind: 'submit' },
  ],
};

function exerciseItem(overrides: Partial<ExerciseItem> = {}): ExerciseItem {
  return {
    questionId: 'exercise-question',
    questionRevision: 1,
    conceptId: 'concept-1',
    conceptVersion: 'v1',
    title: 'Event loop steps',
    mode: 'recall',
    format: 'answer',
    origin: 'manual',
    repeat: false,
    document: exerciseDocument,
    reasoning: ['Why do microtasks drain first?'],
    reasons: [],
    assistance: 'none',
    ...overrides,
  };
}

function exerciseActivity(overrides: Partial<ExerciseActivity> = {}): ExerciseActivity {
  return {
    kind: 'practice',
    stage: 'answer',
    items: [exerciseItem()],
    index: 0,
    part: 0,
    ...overrides,
  };
}

function exerciseStep(
  overrides: Partial<StudyStep> = {},
  activity: Partial<ExerciseActivity> = {},
): StudyStep {
  const base = step({
    id: 'exercise-step',
    sessionId: 'exercise-session',
    title: 'Event loop steps',
    prompt: 'Practice: event loop steps',
    phase: 'awaiting_answer',
    ...overrides,
  });
  return { ...base, exercise: exerciseActivity(activity) };
}

function chatTurn(
  sessionId: string,
  index: number,
  overrides: { create?: boolean; modelId?: string } = {},
) {
  return {
    chat: {
      sessionId,
      turnId: `turn-${index}`,
      learnerMessageId: `q-${index}`,
      assistantMessageId: `a-${index}`,
      modelId: overrides.modelId ?? modelId,
      create: overrides.create ?? index === 1,
    },
    learnerText: `Question ${index}`,
    assistantText: `Answer ${index}`,
    stopped: false,
  };
}

function revisionCount(stepId: string): number {
  return db.read(
    (sql) =>
      sql.get<{ count: number }>(
        'SELECT count(*) AS count FROM chat_study_revisions WHERE step_id = ?',
        stepId,
      )?.count ?? 0,
  );
}

const choiceDocument: LearningDocument = {
  version: 1,
  occurrenceId: 'occurrence-choice',
  blocks: [
    { id: 'markdown-1', kind: 'markdown', text: 'Which term grows more slowly?' },
    {
      id: 'choice-1',
      kind: 'choice',
      label: 'Choose one',
      options: [
        { id: 'opt-linear', label: '$n$' },
        { id: 'opt-log', label: '$\\log n$' },
      ],
    },
    { id: 'submit-1', kind: 'submit' },
  ],
};

function commitDocumentQuestion(sessionId: string, stepId: string): StudyStep {
  const input = chatTurn(sessionId, 1);
  const question: StudyStep = step({
    id: stepId,
    sessionId,
    phase: 'awaiting_answer',
    prompt: 'Which term grows more slowly?',
    tutorRequest: {
      messageId: input.chat.assistantMessageId,
      callId: 'call-document',
      modelId,
      document: choiceDocument,
    },
  });
  const effect: TutorPresentEffect = {
    kind: 'present',
    stepId: question.id,
    revision: 1,
    mode: 'question',
    text: 'Which term grows more slowly?',
    question: question.prompt,
    assisted: false,
  };
  store.commit({
    chat: { ...input.chat, tutor: { intent: 'conversation' } },
    learnerText: input.learnerText,
    assistantText: input.assistantText,
    stopped: false,
    tutor: { effect, step: question },
  });
  return question;
}

beforeEach(async () => {
  db = await openDaemonDatabase({ path: ':memory:', modules: [chatSessionsModule] });
  store = new ChatSessionStore(db);
});

afterEach(() => {
  db.close();
});

test('creates a session from the first study card, keeps model optional and projects revisions at the original position', () => {
  const first = step();
  const saved = store.saveStudyStep(first, 'op-start', undefined, 'start:step-1');
  expect(ChatSessionSummarySchema.parse(saved.session)).toMatchObject({
    id: 'session-1',
    title: 'Event loop',
    activeStepId: 'step-1',
    busy: false,
  });
  expect(saved.session.modelId).toBeUndefined();
  expect(saved.message).toMatchObject({
    id: 'step-1',
    turnId: 'step-1',
    seq: 1,
    role: 'study',
    text: 'Event loop',
    step: { id: 'step-1', phase: 'explaining', revision: 1 },
  });
  const snapshot = store.transcript('session-1');
  expect(ChatTranscriptSnapshotSchema.safeParse(snapshot).success).toBe(true);
  expect(snapshot.activeStep).toEqual(first);
  expect(ChatTranscriptEventSchema.safeParse({ kind: 'study', ...saved }).success).toBe(true);

  const turn = store.commit(chatTurn('session-1', 1, { create: false }));
  expect(turn.session.modelId).toBe(modelId);
  expect(turn.messages.map(({ seq, role }) => [seq, role])).toEqual([
    [2, 'learner'],
    [3, 'assistant'],
  ]);
  expect(store.history('session-1')).toEqual([
    { role: 'user', content: 'Question 1' },
    { role: 'assistant', content: 'Answer 1' },
  ]);

  const discussed = {
    ...first,
    phase: 'discussing' as const,
    revision: 2,
    answer: 'Microtasks run before the next macrotask.',
  };
  const updated = store.saveStudyStep(discussed, 'op-answer', undefined, 'answer:2');
  expect(updated.message).toMatchObject({
    id: 'step-1',
    seq: 1,
    role: 'study',
    text: 'Event loop',
  });
  expect(updated.message.step).toMatchObject({
    phase: 'discussing',
    revision: 2,
    answer: discussed.answer,
  });
  expect(updated.session.lastActivityAt > saved.session.lastActivityAt).toBe(true);
  const transcript = store.transcript('session-1');
  expect(transcript.messages.map(({ seq, role }) => [seq, role])).toEqual([
    [1, 'study'],
    [2, 'learner'],
    [3, 'assistant'],
  ]);
  expect(transcript.messages[0]).toMatchObject({ role: 'study', step: { revision: 2 } });
  expect(transcript.activeStep).toMatchObject({ revision: 2, phase: 'discussing' });
  expect(ChatTranscriptSnapshotSchema.safeParse(transcript).success).toBe(true);
  expect(store.history('session-1')).toHaveLength(2);
  expect(
    db.read((sql) =>
      sql.all(
        `SELECT revision, phase, answer FROM chat_study_revisions
        WHERE session_id = 'session-1' AND step_id = 'step-1' ORDER BY revision`,
      ),
    ),
  ).toEqual([
    { revision: 1, phase: 'explaining', answer: null },
    { revision: 2, phase: 'discussing', answer: discussed.answer },
  ]);

  const withModel = store.saveStudyStep(
    step({ id: 'step-2', sessionId: 'session-2', title: 'Closures' }),
    'op-start-2',
    { modelId, reasoningLevel: 'high' },
  );
  expect(withModel.session).toMatchObject({ modelId, reasoningLevel: 'high' });
  expect(withModel.session.activeStepId).toBe('step-2');
  expect(store.history('session-2')).toEqual([]);
});

test('refuses stale revisions, immutable edits, oversized answers, invalid selection and read-only saves', () => {
  const first = step();
  store.saveStudyStep(first, 'op-start', undefined, 'start');

  expect(() =>
    store.saveStudyStep({ ...first, revision: 3 }, 'op-gap', undefined, 'gap'),
  ).toThrowError(expect.objectContaining({ code: 'conflict' }));
  expect(() =>
    store.saveStudyStep(
      { ...first, prompt: 'Different prompt', revision: 2 },
      'op-pin',
      undefined,
      'pin',
    ),
  ).toThrowError(expect.objectContaining({ code: 'conflict' }));
  expect(() =>
    store.saveStudyStep(
      {
        ...first,
        phase: 'discussing',
        revision: 2,
        answer: 'a'.repeat(STUDY_STEP_ANSWER_MAX_LENGTH + 1),
      },
      'op-long',
      undefined,
      'long',
    ),
  ).toThrowError(expect.objectContaining({ code: 'invalid_request' }));
  expect(store.getStudyStep('step-1')?.revision).toBe(1);
  expect(store.activeStudyStep('session-1')?.phase).toBe('explaining');

  const long = 'a'.repeat(STUDY_STEP_ANSWER_MAX_LENGTH);
  const second = {
    ...first,
    phase: 'discussing' as const,
    revision: 2,
    answer: long,
  };
  const saved = store.saveStudyStep(second, 'op-max', undefined, 'max');
  expect(saved.message.step.answer).toBe(long);
  expect(saved.message.step.answer).toHaveLength(STUDY_STEP_ANSWER_MAX_LENGTH);

  for (const selection of [
    { modelId: 'bad route' },
    { modelId, reasoningLevel: '   ' },
    { reasoningLevel: 'x'.repeat(129) },
    { modelId, extra: true },
  ]) {
    expect(() =>
      store.saveStudyStep(
        step({ id: 'step-bad', sessionId: 'session-bad' }),
        'op-bad',
        selection as never,
      ),
    ).toThrowError(expect.objectContaining({ code: 'invalid_request' }));
  }
  expect(() =>
    store.saveStudyStep(step({ id: 'step-ro', sessionId: 'session-ro', readOnly: true }), 'op-ro'),
  ).toThrowError(expect.objectContaining({ code: 'invalid_request' }));
  expect(store.getStudyStep('step-bad')).toBeUndefined();
  expect(store.get('session-bad')).toBeUndefined();
  expect(() => store.saveStudyStep(step(), '')).toThrowError(
    expect.objectContaining({ code: 'invalid_request' }),
  );
  expect(() => store.getStudyStep('')).toThrowError(
    expect.objectContaining({ code: 'invalid_request' }),
  );
  expect(store.activeStudyStep('missing-session')).toBeUndefined();
  expect(store.getStudyStep('missing-step')).toBeUndefined();
});

test('enforces a single active claim, terminal steps, skip topics and session deletion cascades', () => {
  const first = step();
  store.saveStudyStep(first, 'op-a', undefined, 'a');
  expect(() => store.saveStudyStep(step({ id: 'step-b' }), 'op-b', undefined, 'b')).toThrowError(
    expect.objectContaining({ code: 'conflict' }),
  );
  expect(store.getStudyStep('step-b')).toBeUndefined();

  store.saveStudyStep(
    { ...first, phase: 'discussing', revision: 2, answer: 'Because of the queue.' },
    'op-answer',
    undefined,
    'answer',
  );
  const completed: StudyStep = {
    ...first,
    phase: 'completed',
    revision: 3,
    answer: 'Because of the queue.',
    outcome: 'correct',
    syncId: 5,
  };
  const done = store.saveStudyStep(completed, 'op-confirm', undefined, 'confirm');
  expect(done.session.activeStepId).toBeUndefined();
  expect(ChatTranscriptEventSchema.safeParse({ kind: 'study', ...done }).success).toBe(true);
  expect(store.transcript('session-1').activeStep).toBeUndefined();
  expect(store.activeStudyStep('session-1')).toBeUndefined();
  expect(store.unresolvedStudySteps()).toEqual([]);
  expect(() =>
    store.saveStudyStep({ ...completed, revision: 4 }, 'op-after', undefined, 'after'),
  ).toThrowError(expect.objectContaining({ code: 'conflict' }));
  const beforeReplay = store.get('session-1')!.updatedAt;
  const replay = store.saveStudyStep(completed, 'op-confirm', undefined, 'confirm');
  expect(replay.message.step).toEqual(completed);
  expect(store.get('session-1')!.updatedAt).toBe(beforeReplay);

  const next = step({
    id: 'step-2',
    topic: 'browser',
    title: 'Rendering',
    prompt: 'What triggers layout?',
    phase: 'awaiting_answer',
  });
  const activeNext = store.saveStudyStep(next, 'op-next', undefined, 'next');
  expect(activeNext.session.activeStepId).toBe('step-2');
  const skipped = store.saveStudyStep(
    { ...next, phase: 'skipped', revision: 2 },
    'op-skip',
    undefined,
    'skip',
  );
  expect(skipped.session.activeStepId).toBeUndefined();
  expect(ChatTranscriptEventSchema.safeParse({ kind: 'study', ...skipped }).success).toBe(true);
  expect(store.skippedStudyTopics('session-1')).toEqual(['browser']);

  const third = step({
    id: 'step-3',
    topic: 'browser',
    title: 'Layout',
    prompt: 'What is reflow?',
    phase: 'awaiting_answer',
  });
  store.saveStudyStep(third, 'op-3', undefined, '3');
  store.saveStudyStep(
    { ...third, phase: 'skipped', revision: 2 },
    'op-skip-3',
    undefined,
    'skip-3',
  );
  expect(store.skippedStudyTopics('session-1')).toEqual(['browser']);
  const activityBefore = store.get('session-1')!.lastActivityAt;
  store.clearSkippedStudyTopics('session-1');
  expect(store.get('session-1')!.lastActivityAt).toBe(activityBefore);
  expect(store.skippedStudyTopics('session-1')).toEqual([]);

  const fourth = step({
    id: 'step-4',
    topic: 'browser',
    title: 'Paint',
    prompt: 'What is painting?',
    phase: 'awaiting_answer',
  });
  store.saveStudyStep(fourth, 'op-4', undefined, '4');
  store.saveStudyStep(
    { ...fourth, phase: 'skipped', revision: 2 },
    'op-skip-4',
    undefined,
    'skip-4',
  );
  expect(store.skippedStudyTopics('session-1')).toEqual(['browser']);

  // Another session has an independent active claim.
  store.saveStudyStep(
    step({ id: 'step-other', sessionId: 'session-2' }),
    'op-other',
    undefined,
    'o',
  );
  expect(store.getStudyStep('step-other')?.sessionId).toBe('session-2');
  expect(store.delete('session-1')).toBe(true);
  expect(store.get('session-1')).toBeUndefined();
  expect(store.getStudyStep('step-1')).toBeUndefined();
  expect(store.activeStudyStep('session-1')).toBeUndefined();
  expect(store.skippedStudyTopics('session-1')).toEqual([]);
  for (const table of [
    'chat_messages',
    'chat_turns',
    'chat_study_steps',
    'chat_study_revisions',
    'chat_study_operations',
    'chat_study_skips',
  ]) {
    expect(
      db.read((sql) =>
        sql.get<{ count: number }>(
          `SELECT count(*) AS count FROM ${table} WHERE session_id = 'session-1'`,
        ),
      ),
    ).toEqual({ count: 0 });
  }
  expect(store.getStudyStep('step-other')?.sessionId).toBe('session-2');
});

test('operation bindings are idempotent, conflict on changed content and validate unbound replays', () => {
  const first = step();
  const started = store.saveStudyStep(first, 'op-start', undefined, 'start:learn');
  expect(started.message.step).toEqual(first);
  expect(store.studyOperationBinding('session-1', 'op-start')).toBe('start:learn');
  expect(store.studyOperation('session-1', 'op-start')).toEqual(first);

  const answered = {
    ...first,
    phase: 'discussing' as const,
    revision: 2,
    answer: 'Microtasks first.',
  };
  const afterAnswer = store.saveStudyStep(answered, 'op-answer', undefined, 'answer:2');
  expect(afterAnswer.message.step).toEqual(answered);
  expect(store.studyOperation('session-1', 'op-answer')).toEqual(answered);
  const activity = store.get('session-1')!.lastActivityAt;
  const revisions = revisionCount('step-1');
  const replayedStart = store.saveStudyStep(first, 'op-start', undefined, 'start:learn');
  expect(replayedStart.message.step).toEqual(answered);
  expect(replayedStart.session.lastActivityAt).toBe(activity);
  expect(revisionCount('step-1')).toBe(revisions);
  expect(store.studyOperation('session-1', 'op-start')).toEqual(answered);
  expect(store.studyOperationBinding('session-1', 'missing-op')).toBeUndefined();

  expect(() => store.saveStudyStep(first, 'op-start', undefined, 'different-binding')).toThrowError(
    expect.objectContaining({ code: 'conflict' }),
  );
  expect(() =>
    store.saveStudyStep({ ...first, id: 'step-2' }, 'op-start', undefined, 'start:learn'),
  ).toThrowError(expect.objectContaining({ code: 'conflict' }));

  const unchanged = store.saveStudyStep(answered, 'op-noop', undefined, 'noop');
  expect(unchanged.message.step).toEqual(answered);
  expect(store.get('session-1')!.lastActivityAt).toBe(activity);
  expect(revisionCount('step-1')).toBe(revisions);
  expect(store.studyOperationBinding('session-1', 'op-noop')).toBe('noop');
  expect(() => store.saveStudyStep(answered, 'op-noop-2')).toThrowError(
    expect.objectContaining({ code: 'conflict' }),
  );

  // Unbound operations compare the recorded revision snapshot so changed payloads conflict.
  const legacy = step({ id: 'step-legacy', sessionId: 'session-legacy' });
  const savedLegacy = store.saveStudyStep(legacy, 'op-legacy');
  expect(store.studyOperationBinding('session-legacy', 'op-legacy')).toBeUndefined();
  expect(store.saveStudyStep(legacy, 'op-legacy').message.step).toEqual(savedLegacy.message.step);
  expect(() => store.saveStudyStep({ ...legacy, title: 'Changed' }, 'op-legacy')).toThrowError(
    expect.objectContaining({ code: 'conflict' }),
  );
});

test('active lookup uses most recent session activity and paged transcripts include early active steps', () => {
  const earlier = step({ id: 'step-1', sessionId: 'session-1', topic: 'a' });
  const later = step({
    id: 'step-2',
    sessionId: 'session-2',
    topic: 'b',
    title: 'Second',
    prompt: 'Second prompt',
  });
  store.saveStudyStep(earlier, 'op-1', undefined, '1');
  store.saveStudyStep(later, 'op-2', undefined, '2');
  expect(store.activeStudyStep()?.id).toBe('step-2');
  expect(store.activeStudyStep('session-1')?.id).toBe('step-1');
  expect(store.activeStudyStep('session-2')?.id).toBe('step-2');
  expect(store.unresolvedStudySteps().map(({ id }) => id)).toEqual(['step-2', 'step-1']);
  store.saveStudyStep(
    { ...earlier, phase: 'discussing', revision: 2, answer: 'an answer' },
    'op-1b',
    undefined,
    '1b',
  );
  expect(store.activeStudyStep()?.id).toBe('step-1');
  expect(store.unresolvedStudySteps().map(({ id }) => id)).toEqual(['step-1', 'step-2']);

  // Keep the active card at seq 1 while several chat turns push it beyond the tail page.
  for (let index = 1; index <= 3; index++) {
    store.commit(chatTurn('session-1', index, { create: false }));
  }
  const tail = store.transcript('session-1', { direction: 'tail', limit: 5 });
  expect(tail.messages.map(({ seq }) => seq)).toEqual([3, 4, 5, 6, 7]);
  expect(tail.messages.some(({ role }) => role === 'study')).toBe(false);
  expect(tail.activeStep?.id).toBe('step-1');
  expect(tail.hasOlder).toBe(true);
  expect(ChatTranscriptSnapshotSchema.safeParse(tail).success).toBe(true);
  const older = store.transcript('session-1', {
    direction: 'before',
    cursor: tail.messages[0]!.seq,
  });
  expect(older.messages.map(({ seq, role }) => [seq, role])).toEqual([
    [1, 'study'],
    [2, 'learner'],
  ]);
  expect(older.messages[0]).toMatchObject({
    role: 'study',
    step: { id: 'step-1', revision: 2, phase: 'discussing' },
  });
  expect(older.activeStep?.id).toBe('step-1');
  expect(older.hasOlder).toBe(false);
  expect(ChatTranscriptSnapshotSchema.safeParse(older).success).toBe(true);
  expect(store.history('session-1')).toEqual([
    { role: 'user', content: 'Question 1' },
    { role: 'assistant', content: 'Answer 1' },
    { role: 'user', content: 'Question 2' },
    { role: 'assistant', content: 'Answer 2' },
    { role: 'user', content: 'Question 3' },
    { role: 'assistant', content: 'Answer 3' },
  ]);
});

test('transcript paging stays bounded with many interleaved study cards', () => {
  for (let index = 1; index <= 12; index++) {
    const id = `step-${index}`;
    store.saveStudyStep(
      step({
        id,
        sessionId: 'many',
        title: `Card ${index}`,
        prompt: `Prompt ${index}`,
        phase: index % 2 === 0 ? 'awaiting_answer' : 'explaining',
      }),
      `op-start-${index}`,
      undefined,
      `start-${index}`,
    );
    store.saveStudyStep(
      step({
        id,
        sessionId: 'many',
        title: `Card ${index}`,
        prompt: `Prompt ${index}`,
        phase: 'skipped',
        revision: 2,
      }),
      `op-skip-${index}`,
      undefined,
      `skip-${index}`,
    );
  }
  let page = store.transcript('many', { direction: 'tail', limit: 5 });
  const seen: number[] = [];
  for (;;) {
    expect(page.messages.length).toBeLessThanOrEqual(5);
    expect(ChatTranscriptSnapshotSchema.safeParse(page).success).toBe(true);
    seen.unshift(...page.messages.map(({ seq }) => seq));
    if (!page.hasOlder) break;
    page = store.transcript('many', {
      direction: 'before',
      cursor: page.messages[0]!.seq,
      limit: 5,
    });
  }
  expect(seen).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
  expect(store.activeStudyStep('many')).toBeUndefined();
});

test('fork freezes study prefixes with fresh ids, keeps the source active and blocks source confirmation', () => {
  const source = step();
  store.saveStudyStep(source, 'op-start', undefined, 'start');
  store.commit(chatTurn('session-1', 1, { create: false }));
  const branch = store.fork({ sessionId: 'session-1', messageId: 'step-1' });
  expect(branch).toMatchObject({ title: 'Branch of Event loop' });
  expect(branch.activeStepId).toBeUndefined();
  const branchTranscript = store.transcript(branch.id);
  expect(branchTranscript.activeStep).toBeUndefined();
  const copied = branchTranscript.messages[0];
  expect(copied).toMatchObject({
    role: 'study',
    seq: 1,
    text: 'Event loop',
    step: { sessionId: branch.id, phase: 'explaining', revision: 1, readOnly: true },
  });
  if (copied?.role !== 'study') throw new Error('expected study copy');
  expect(copied.id).not.toBe(source.id);
  expect(copied.turnId).toBe(copied.id);
  expect(copied.step.id).toBe(copied.id);
  expect(store.getStudyStep(copied.step.id)).toEqual(copied.step);
  expect(store.getStudyStep(source.id)).toEqual(source);
  expect(store.activeStudyStep()).toEqual(source);
  expect(store.unresolvedStudySteps()).toEqual([source]);
  expect(ChatTranscriptSnapshotSchema.safeParse(branchTranscript).success).toBe(true);

  const secondFork = store.fork({ sessionId: 'session-1', messageId: 'step-1' });
  const secondCopy = store.transcript(secondFork.id).messages[0];
  if (secondCopy?.role !== 'study') throw new Error('expected study copy');
  expect(new Set([source.id, copied.step.id, secondCopy.step.id]).size).toBe(3);
  expect(store.getStudyStep(secondCopy.step.id)?.readOnly).toBe(true);

  const answered = {
    ...source,
    phase: 'discussing' as const,
    revision: 2,
    answer: 'Because microtasks drain first.',
  };
  store.saveStudyStep(answered, 'op-answer', undefined, 'answer');
  const frozen = store.getStudyStep(copied.step.id)!;
  expect(frozen).toMatchObject({ phase: 'explaining', revision: 1, readOnly: true });
  expect(store.transcript(branch.id).messages[0]).toMatchObject({
    role: 'study',
    step: { revision: 1, readOnly: true },
  });
  expect(() =>
    store.saveStudyStep({ ...frozen, revision: 2 }, 'op-branch', undefined, 'branch'),
  ).toThrowError(expect.objectContaining({ code: 'conflict' }));
  expect(() =>
    store.reconcileStudyStep({
      ...frozen,
      phase: 'completed',
      revision: 2,
      answer: 'x',
      outcome: 'correct',
      syncId: 1,
    }),
  ).toThrowError(expect.objectContaining({ code: 'conflict' }));
  expect(() => store.saveStudyStep(answered, 'op-cross', undefined, 'cross')).not.toThrow();
  expect(() =>
    store.saveStudyStep(
      step({
        ...answered,
        id: source.id,
        sessionId: branch.id,
        revision: 1,
        phase: 'explaining',
        answer: undefined,
      }),
      'op-steal',
      undefined,
      'steal',
    ),
  ).toThrowError(expect.objectContaining({ code: 'conflict' }));
  expect(() =>
    store.saveStudyStep(
      step({ id: source.id, sessionId: 'new-dup' }),
      'op-dup-session',
      undefined,
      'dup-session',
    ),
  ).toThrowError(expect.objectContaining({ code: 'conflict' }));
  expect(store.get('new-dup')).toBeUndefined();

  const fresh = store.saveStudyStep(
    step({ id: 'branch-new', sessionId: branch.id, title: 'Fresh', prompt: 'Fresh prompt' }),
    'op-fresh',
    undefined,
    'fresh',
  );
  expect(fresh.session.activeStepId).toBe('branch-new');
  expect(store.activeStudyStep('session-1')?.id).toBe('step-1');

  expect(store.delete('session-1')).toBe(true);
  expect(store.getStudyStep('branch-new')).toBeDefined();
  expect(store.getStudyStep(copied.step.id)).toMatchObject({ readOnly: true });
  expect(store.transcript(branch.id).messages).toMatchObject([
    { role: 'study', id: copied.step.id, step: { readOnly: true } },
    { role: 'study', id: 'branch-new', step: { id: 'branch-new' } },
  ]);
});

test('reconcile projects confirmation without appending, repairs missing receipts and stays idempotent', () => {
  const first = step();
  store.saveStudyStep(first, 'op-start', undefined, 'start');
  store.commit(chatTurn('session-1', 1, { create: false }));
  const answered = {
    ...first,
    phase: 'discussing' as const,
    revision: 2,
    answer: 'An answer',
    revealed: false,
  };
  store.saveStudyStep(answered, 'op-answer', undefined, 'answer');
  const completed: StudyStep = {
    ...answered,
    phase: 'completed',
    revision: 3,
    outcome: 'partial',
    syncId: 42,
  };
  const before = store.transcript('session-1');
  const reconciled = store.reconcileStudyStep(completed);
  expect(reconciled.session.activeStepId).toBeUndefined();
  expect(reconciled.message).toMatchObject({
    id: 'step-1',
    seq: 1,
    role: 'study',
    step: { phase: 'completed', revision: 3, outcome: 'partial', syncId: 42 },
  });
  expect(ChatTranscriptEventSchema.safeParse({ kind: 'study', ...reconciled }).success).toBe(true);
  const after = store.transcript('session-1');
  expect(after.messages).toHaveLength(before.messages.length);
  expect(after.messages.map(({ seq }) => seq)).toEqual(before.messages.map(({ seq }) => seq));
  expect(after.activeStep).toBeUndefined();
  expect(revisionCount('step-1')).toBe(3);
  const activity = store.get('session-1')!.lastActivityAt;

  const replay = store.reconcileStudyStep(completed);
  expect(replay.message.step).toEqual(completed);
  expect(revisionCount('step-1')).toBe(3);
  expect(store.get('session-1')!.lastActivityAt).toBe(activity);

  expect(() => store.reconcileStudyStep({ ...completed, outcome: 'correct' })).toThrowError(
    expect.objectContaining({ code: 'conflict' }),
  );
  expect(() => store.reconcileStudyStep({ ...completed, syncId: 43 })).toThrowError(
    expect.objectContaining({ code: 'conflict' }),
  );

  const missing = {
    ...step({
      id: 'step-missing',
      sessionId: 'session-missing',
      phase: 'completed',
      outcome: 'correct',
    }),
    answer: 'answer',
  };
  expect(() => store.reconcileStudyStep(missing)).toThrowError(
    expect.objectContaining({ code: 'not_found' }),
  );

  // A completed step saved without a receipt link can be repaired in place with the same revision.
  const repairSource = step({ id: 'step-repair', sessionId: 'session-repair' });
  store.saveStudyStep(repairSource, 'op-r1', undefined, 'r1');
  store.saveStudyStep(
    { ...repairSource, phase: 'discussing', revision: 2, answer: 'Repair answer' },
    'op-r2',
    undefined,
    'r2',
  );
  const unlinked: StudyStep = {
    ...repairSource,
    phase: 'completed',
    revision: 3,
    answer: 'Repair answer',
    outcome: 'correct',
  };
  store.saveStudyStep(unlinked, 'op-r3', undefined, 'r3');
  expect(store.getStudyStep('step-repair')?.syncId).toBeUndefined();
  const repaired = store.reconcileStudyStep({ ...unlinked, syncId: 9 });
  expect(repaired.message.step).toMatchObject({ revision: 3, syncId: 9, outcome: 'correct' });
  expect(revisionCount('step-repair')).toBe(3);
  expect(store.reconcileStudyStep({ ...unlinked, syncId: 9 }).message.step).toEqual(
    repaired.message.step,
  );
  expect(
    db.read((sql) =>
      sql.get(
        `SELECT sync_id AS syncId FROM chat_study_revisions
        WHERE session_id = 'session-repair' AND step_id = 'step-repair' AND revision = 3`,
      ),
    ),
  ).toEqual({ syncId: 9 });

  const stale = step({ id: 'step-stale', sessionId: 'session-stale' });
  store.saveStudyStep(stale, 'op-s1', undefined, 's1');
  expect(() =>
    store.reconcileStudyStep({
      ...stale,
      phase: 'completed',
      revision: 3,
      answer: 'answer',
      outcome: 'correct',
    }),
  ).toThrowError(expect.objectContaining({ code: 'conflict' }));
  expect(() => store.reconcileStudyStep(stale)).toThrowError(
    expect.objectContaining({ code: 'invalid_request' }),
  );
});

test('persists tutorRequest on revisions, rejects mutation and malformed stored metadata', () => {
  const first = step({
    id: 'step-tutor-request',
    sessionId: 'session-tutor-request',
    prompt: 'What drains before the next macrotask?',
    phase: 'awaiting_answer',
    tutorRequest: {
      messageId: 'assistant-1',
      callId: 'call-1',
      modelId,
    },
  });
  const saved = store.saveStudyStep(first, 'op-tutor-start');
  expect(saved.message.step.tutorRequest).toEqual(first.tutorRequest);
  expect(store.getStudyStep(first.id)?.tutorRequest).toEqual(first.tutorRequest);
  expect(store.activeStudyStep(first.sessionId)?.tutorRequest).toEqual(first.tutorRequest);
  expect(store.transcript(first.sessionId).messages[0]).toMatchObject({
    role: 'study',
    step: { tutorRequest: first.tutorRequest, prompt: first.prompt },
  });
  expect(store.saveStudyStep(first, 'op-tutor-start').message.step.tutorRequest).toEqual(
    first.tutorRequest,
  );

  const answered = {
    ...first,
    phase: 'discussing' as const,
    revision: 2,
    answer: 'Microtasks.',
  };
  store.saveStudyStep(answered, 'op-tutor-answer');
  expect(store.getStudyStep(first.id)).toEqual(answered);
  expect(store.studyOperation(first.sessionId, 'op-tutor-answer')).toEqual(answered);
  const answeredCard = store.transcript(first.sessionId).messages[0];
  if (answeredCard?.role !== 'study') throw new Error('expected study card');
  expect(answeredCard.step.tutorRequest).toEqual(first.tutorRequest);

  expect(() =>
    store.saveStudyStep(
      {
        ...answered,
        revision: 3,
        tutorRequest: { messageId: 'assistant-2', callId: 'call-2', modelId },
      },
      'op-tutor-mutate',
    ),
  ).toThrowError(expect.objectContaining({ code: 'conflict' }));
  const dropped = { ...answered, revision: 3 };
  delete dropped.tutorRequest;
  expect(() => store.saveStudyStep(dropped, 'op-tutor-drop')).toThrowError(
    expect.objectContaining({ code: 'conflict' }),
  );
  expect(() =>
    store.saveStudyStep(
      step({
        id: 'step-bad-request',
        sessionId: 'session-bad-request',
        tutorRequest: { messageId: 'assistant-1', callId: ' ', modelId },
      }),
      'op-bad-request',
    ),
  ).toThrowError(expect.objectContaining({ code: 'invalid_request' }));

  // A replay compares the revision snapshot, including tutorRequest provenance.
  db.write((sql) =>
    sql.run(
      `UPDATE chat_study_revisions SET tutor_request = NULL
      WHERE session_id = ? AND step_id = ? AND revision = 2`,
      first.sessionId,
      first.id,
    ),
  );
  expect(() => store.saveStudyStep(answered, 'op-tutor-answer')).toThrowError(
    expect.objectContaining({ code: 'conflict' }),
  );

  db.write((sql) =>
    sql.run(
      `UPDATE chat_study_steps SET tutor_request = '{bad json'
      WHERE session_id = ? AND id = ?`,
      first.sessionId,
      first.id,
    ),
  );
  const malformed = expect.objectContaining({
    code: 'internal',
    message: 'Saved chat data is unreadable.',
  });
  expect(() => store.getStudyStep(first.id)).toThrowError(malformed);
  expect(() => store.transcript(first.sessionId)).toThrowError(malformed);
});

test('persists tutor documents and selection snapshots, rejects selection mutation and strips live ids on fork', () => {
  const question = commitDocumentQuestion('session-document', 'step-document');
  expect(store.getStudyStep(question.id)?.tutorRequest?.document).toEqual(choiceDocument);
  expect(revisionCount(question.id)).toBe(1);

  const derived = learningAnswer(choiceDocument, ['opt-log']);
  expect(derived).toBe('2. $\\log n$');
  const answered: StudyStep = {
    ...question,
    phase: 'discussing',
    revision: 2,
    answer: derived,
    selection: ['opt-log'],
  };
  const binding = JSON.stringify(['answer', question.id, 1, derived, null, null, ['opt-log']]);
  store.saveStudyStep(answered, 'op-selection', undefined, binding);
  expect(store.getStudyStep(question.id)).toEqual(answered);
  expect(store.studyOperationBinding('session-document', 'op-selection')).toBe(binding);
  const cards = store
    .transcript('session-document')
    .messages.filter((message) => message.role === 'study');
  expect(cards[0]).toMatchObject({
    role: 'study',
    step: { selection: ['opt-log'], answer: derived, tutorRequest: question.tutorRequest },
  });
  expect(
    db.read((sql) =>
      sql.get(
        `SELECT selection FROM chat_study_revisions
        WHERE session_id = 'session-document' AND step_id = ? AND revision = 2`,
        question.id,
      ),
    ),
  ).toEqual({ selection: JSON.stringify(['opt-log']) });
  expect(store.saveStudyStep(answered, 'op-selection', undefined, binding).message.step).toEqual(
    answered,
  );

  const revealed: StudyStep = {
    ...answered,
    revision: 3,
    revealed: true,
    reference: 'Lower-order terms dominate.',
  };
  store.saveStudyStep(revealed, 'op-selection-reveal', undefined, 'reveal');
  expect(store.getStudyStep(question.id)).toMatchObject({
    selection: ['opt-log'],
    answer: derived,
    tutorRequest: question.tutorRequest,
  });
  expect(
    db.read((sql) =>
      sql.get(
        `SELECT selection FROM chat_study_revisions
        WHERE session_id = 'session-document' AND step_id = ? AND revision = 3`,
        question.id,
      ),
    ),
  ).toEqual({ selection: JSON.stringify(['opt-log']) });

  const changed: StudyStep = {
    ...revealed,
    revision: 4,
    answer: learningAnswer(choiceDocument, ['opt-linear']),
    selection: ['opt-linear'],
  };
  const conflict = expect.objectContaining({ code: 'conflict' });
  expect(() => store.saveStudyStep(changed, 'op-selection-change')).toThrowError(conflict);
  const dropped: StudyStep = { ...revealed, revision: 4 };
  delete dropped.selection;
  expect(() => store.saveStudyStep(dropped, 'op-selection-drop')).toThrowError(conflict);
  expect(() =>
    store.saveStudyStep({ ...revealed, revision: 4 }, 'op-selection-again', undefined, binding),
  ).toThrowError(conflict);
  expect(store.getStudyStep(question.id)).toEqual(revealed);

  const branch = store.fork({ sessionId: 'session-document', messageId: question.id });
  const frozenCard = store
    .transcript(branch.id)
    .messages.find((message) => message.role === 'study');
  expect(ChatTranscriptSnapshotSchema.safeParse(store.transcript(branch.id)).success).toBe(true);
  if (frozenCard?.role !== 'study') throw new Error('expected frozen study copy');
  expect(frozenCard.step).toMatchObject({
    readOnly: true,
    prompt: learningDocumentText(choiceDocument),
    answer: derived,
    tutorRequest: {
      messageId: question.tutorRequest?.messageId,
      callId: 'call-document',
      modelId,
    },
  });
  expect(frozenCard.step).not.toHaveProperty('selection');
  expect(frozenCard.step.tutorRequest).not.toHaveProperty('document');
  expect(JSON.stringify(frozenCard.step)).not.toContain('occurrence-choice');
  expect(JSON.stringify(frozenCard.step)).not.toContain('opt-log');
  expect(
    db.read((sql) =>
      sql.get(
        'SELECT selection FROM chat_study_revisions WHERE session_id = ? AND step_id = ?',
        branch.id,
        frozenCard.step.id,
      ),
    ),
  ).toEqual({ selection: null });

  // Public study writes cannot introduce a document without its committed tutor question.
  expect(() =>
    store.saveStudyStep(
      step({
        id: 'step-forged-document',
        sessionId: 'session-forged-document',
        phase: 'awaiting_answer',
        tutorRequest: {
          messageId: 'a-1',
          callId: 'call-1',
          modelId,
          document: choiceDocument,
        },
      }),
      'op-forged-document',
    ),
  ).toThrowError(expect.objectContaining({ code: 'invalid_request' }));
  expect(store.getStudyStep('step-forged-document')).toBeUndefined();

  db.write((sql) =>
    sql.run(
      `UPDATE chat_study_steps SET selection = '{bad json'
      WHERE session_id = 'session-document' AND id = ?`,
      question.id,
    ),
  );
  const malformed = expect.objectContaining({
    code: 'internal',
    message: 'Saved chat data is unreadable.',
  });
  expect(() => store.getStudyStep(question.id)).toThrowError(malformed);
  expect(() => store.transcript('session-document')).toThrowError(malformed);
});

test('required model turns reject missing model ids and malformed study rows fail closed', () => {
  expect(
    ChatTurnSchema.safeParse({ ...chatTurn('missing-model', 1).chat, modelId: undefined }).success,
  ).toBe(false);
  store.saveStudyStep(step(), 'op-start', undefined, 'start');
  const transcript = store.transcript('session-1');
  expect(transcript.messages[0]).toMatchObject({ role: 'study' });
  db.write((sql) =>
    sql.run(
      `UPDATE chat_study_steps SET phase = 'discussing', revision = 2, answer = NULL
      WHERE session_id = 'session-1' AND id = 'step-1'`,
    ),
  );
  const malformed = expect.objectContaining({
    code: 'internal',
    message: 'Saved chat data is unreadable.',
  });
  expect(() => store.getStudyStep('step-1')).toThrowError(malformed);
  expect(() => store.transcript('session-1')).toThrowError(malformed);
  expect(() => store.activeStudyStep('session-1')).toThrowError(malformed);
  expect(store.list().sessions.map(({ id }) => id)).toEqual(['session-1']);
});

test('persists evolving exercise activity revisions, cards and replay snapshots without skip topics', () => {
  const first = exerciseStep();
  const saved = store.saveStudyStep(first, 'op-ex-start', undefined, 'ex:start');
  expect(saved.message).toEqual({
    id: first.id,
    turnId: first.id,
    seq: 1,
    role: 'study',
    step: first,
    text: first.title,
    createdAt: saved.message.createdAt,
  });
  expect(store.getStudyStep(first.id)).toEqual(first);
  expect(store.activeStudyStep(first.sessionId)).toEqual(first);
  expect(store.activeExercises()).toEqual([first]);
  expect(store.transcript(first.sessionId)).toMatchObject({
    messages: [{ role: 'study', step: first }],
    activeStep: first,
  });
  expect(ChatTranscriptSnapshotSchema.safeParse(store.transcript(first.sessionId)).success).toBe(
    true,
  );
  expect(
    db.read((sql) =>
      sql.get(
        `SELECT exercise FROM chat_study_steps WHERE session_id = ? AND id = ?`,
        first.sessionId,
        first.id,
      ),
    ),
  ).toEqual({ exercise: JSON.stringify(first.exercise) });

  const item = first.exercise!.items[0]!;
  const evolved: StudyStep = {
    ...first,
    revision: 2,
    exercise: {
      ...first.exercise!,
      stage: 'feedback',
      items: [
        {
          ...item,
          answer: 'Microtasks first.',
          reasons: ['Because microtasks drain before the next macrotask.'],
          assistance: 'hint',
          feedback: {
            verdict: 'pending',
            reference: 'Microtasks first.',
            detail: 'The stack unwinds before queue work.',
          },
        },
      ],
    },
  };
  const updated = store.saveStudyStep(evolved, 'op-ex-answer', undefined, 'ex:answer');
  expect(updated.message).toMatchObject({
    id: first.id,
    seq: 1,
    role: 'study',
    text: first.title,
    step: evolved,
  });
  expect(store.getStudyStep(first.id)).toEqual(evolved);
  expect(store.transcript(first.sessionId).activeStep).toEqual(evolved);
  expect(
    db.read((sql) =>
      sql.all(
        `SELECT revision, exercise FROM chat_study_revisions
        WHERE session_id = ? AND step_id = ? ORDER BY revision`,
        first.sessionId,
        first.id,
      ),
    ),
  ).toEqual([
    { revision: 1, exercise: JSON.stringify(first.exercise) },
    { revision: 2, exercise: JSON.stringify(evolved.exercise) },
  ]);

  expect(store.saveStudyStep(first, 'op-ex-start', undefined, 'ex:start').message.step).toEqual(
    evolved,
  );
  expect(() =>
    store.saveStudyStep(first, 'op-ex-start', undefined, 'different-binding'),
  ).toThrowError(expect.objectContaining({ code: 'conflict' }));

  const changedItem: StudyStep = {
    ...evolved,
    revision: 3,
    exercise: {
      ...evolved.exercise!,
      items: [{ ...evolved.exercise!.items[0]!, questionRevision: 2 }],
    },
  };
  expect(() => store.saveStudyStep(changedItem, 'op-ex-pin', undefined, 'ex:pin')).toThrowError(
    expect.objectContaining({ code: 'conflict' }),
  );
  const dropped: StudyStep = { ...evolved, revision: 3 };
  delete dropped.exercise;
  expect(() => store.saveStudyStep(dropped, 'op-ex-drop', undefined, 'ex:drop')).toThrowError(
    expect.objectContaining({ code: 'conflict' }),
  );
  expect(store.getStudyStep(first.id)).toEqual(evolved);

  const cancelled: StudyStep = {
    ...evolved,
    phase: 'skipped',
    revision: 3,
    exercise: { ...evolved.exercise!, stage: 'cancelled' },
  };
  const skipped = store.saveStudyStep(cancelled, 'op-ex-cancel', undefined, 'ex:cancel');
  expect(skipped.message.step).toEqual(cancelled);
  expect(store.skippedStudyTopics(first.sessionId)).toEqual([]);
  expect(store.activeExercises()).toEqual([]);
  expect(store.activeStudyStep(first.sessionId)).toBeUndefined();
});

test('unbound exercise operation replay compares the stored revision snapshot', () => {
  const first = exerciseStep({ id: 'unbound-ex', sessionId: 'unbound-ex-session' });
  store.saveStudyStep(first, 'op-unbound');
  expect(store.saveStudyStep(first, 'op-unbound').message.step).toEqual(first);
  const changed: StudyStep = {
    ...first,
    exercise: { ...first.exercise!, stage: 'feedback' },
  };
  expect(() => store.saveStudyStep(changed, 'op-unbound')).toThrowError(
    expect.objectContaining({ code: 'conflict' }),
  );
});

test('activeExercises lists only unfinished exercise steps', () => {
  const one = exerciseStep({ id: 'ex-one', sessionId: 'ex-one-session', topic: 'a' });
  const two = exerciseStep({ id: 'ex-two', sessionId: 'ex-two-session', topic: 'b' });
  const classic = step({ id: 'classic', sessionId: 'classic-session', topic: 'c' });
  store.saveStudyStep(one, 'op-one', undefined, '1');
  store.saveStudyStep(two, 'op-two', undefined, '2');
  store.saveStudyStep(classic, 'op-classic', undefined, '3');
  expect(store.activeExercises().map(({ id }) => id)).toEqual(['ex-two', 'ex-one']);

  const finished: StudyStep = {
    ...two,
    phase: 'completed',
    revision: 2,
    answer: 'Done.',
    outcome: 'correct',
    exercise: { ...two.exercise!, stage: 'finished' },
  };
  store.saveStudyStep(finished, 'op-two-done', undefined, '2-done');
  expect(store.activeExercises().map(({ id }) => id)).toEqual(['ex-one']);
  expect(store.skippedStudyTopics(two.sessionId)).toEqual([]);
});

test('blocks non-tutor and tutor chat turns while an exercise is active and excludes exercise history', () => {
  const session = 'gated-exercise';
  const firstTurn = chatTurn(session, 1);
  store.commit(firstTurn);
  const active = exerciseStep(
    {
      id: 'gated-step',
      sessionId: session,
      title: 'Gated card',
      prompt: 'Practice: gated',
    },
    {
      items: [
        exerciseItem({
          answer: 'secret-answer',
          reasons: ['secret-reason'],
          feedback: { verdict: 'correct', reference: 'secret-reference' },
        }),
      ],
    },
  );
  store.saveStudyStep(active, 'op-gate', undefined, 'gate');
  expect(store.history(session)).toEqual([
    { role: 'user', content: 'Question 1' },
    { role: 'assistant', content: 'Answer 1' },
  ]);
  expect(JSON.stringify(store.history(session))).not.toContain('secret-answer');
  expect(JSON.stringify(store.history(session))).not.toContain('Gated card');

  const next = chatTurn(session, 2, { create: false });
  expect(() => store.assertTurnAvailable(next.chat)).toThrowError(
    expect.objectContaining({ code: 'conflict' }),
  );
  expect(() => store.commit(next)).toThrowError(expect.objectContaining({ code: 'conflict' }));
  const tutorTurn = { ...next.chat, tutor: { intent: 'conversation' as const } };
  expect(() => store.assertTurnAvailable(tutorTurn as never)).toThrowError(
    expect.objectContaining({ code: 'conflict' }),
  );

  const cancelled: StudyStep = {
    ...active,
    phase: 'skipped',
    revision: 2,
    exercise: { ...active.exercise!, stage: 'cancelled' },
  };
  store.saveStudyStep(cancelled, 'op-gate-cancel', undefined, 'gate-cancel');
  expect(() => store.assertTurnAvailable(next.chat)).not.toThrow();
  expect(JSON.stringify(store.history(session))).not.toContain('secret-answer');
});

test('forks exercise steps as frozen inert readable cards without activity or answers', () => {
  const session = 'fork-ex-session';
  const active = exerciseStep(
    { id: 'fork-ex-step', sessionId: session },
    {
      help: 'help-secret',
      scaffoldAnswer: 'scaffold-secret',
      items: [
        exerciseItem({
          answer: 'learner-secret',
          reasons: ['reason-secret'],
          feedback: { verdict: 'correct', reference: 'SECRET_SOLUTION' },
          assistance: 'revealed',
        }),
      ],
    },
  );
  const saved = store.saveStudyStep(active, 'op-fork-ex', undefined, 'fork-ex');
  const branch = store.fork({ sessionId: session, messageId: 'fork-ex-step' });
  const card = store.transcript(branch.id).messages[0];
  if (card?.role !== 'study') throw new Error('expected frozen study copy');
  expect(card.step.exercise).toBeUndefined();
  expect(card.step).toMatchObject({
    readOnly: true,
    prompt: learningDocumentText(exerciseDocument),
  });
  expect(card.step.selection).toBeUndefined();
  expect(JSON.stringify(card.step)).not.toContain('learner-secret');
  expect(JSON.stringify(card.step)).not.toContain('SECRET_SOLUTION');
  expect(JSON.stringify(card.step)).not.toContain('reason-secret');
  expect(JSON.stringify(card.step)).not.toContain('help-secret');
  expect(store.getStudyStep(active.id)).toEqual(saved.message.step);
  expect(ChatTranscriptSnapshotSchema.safeParse(store.transcript(branch.id)).success).toBe(true);
});

test('redacts withdrawn sourced exercise items and keeps other items visible', () => {
  const pin: ExercisePin = { questionId: 'sourced-1', questionRevision: 2 };
  const visiblePin: ExercisePin = { questionId: 'sourced-2', questionRevision: 1 };
  const sourcedDocument: LearningDocument = {
    version: 1,
    occurrenceId: 'sourced-occurrence',
    blocks: [
      { id: 'sourced-markdown', kind: 'markdown', text: 'Sourced secret prompt' },
      { id: 'sourced-answer', kind: 'answer', label: 'Your answer' },
      { id: 'sourced-submit', kind: 'submit' },
    ],
  };
  const visibleDocument: LearningDocument = {
    version: 1,
    occurrenceId: 'visible-occurrence',
    blocks: [
      { id: 'visible-markdown', kind: 'markdown', text: 'Visible prompt' },
      { id: 'visible-answer', kind: 'answer', label: 'Your answer' },
      { id: 'visible-submit', kind: 'submit' },
    ],
  };
  const sourced = exerciseItem({
    ...pin,
    title: 'Sourced title',
    origin: 'sourced',
    source: 'Textbook p. 1',
    document: sourcedDocument,
    answer: 'source answer',
    reasons: ['source reasoning'],
    feedback: { verdict: 'correct', reference: 'source reference', detail: 'source detail' },
    rating: 'correct',
    dismissed: false,
    assistance: 'revealed',
  });
  const visible = exerciseItem({
    ...visiblePin,
    title: 'Visible title',
    origin: 'sourced',
    source: 'Textbook p. 2',
    document: visibleDocument,
    answer: 'visible answer',
    reasons: ['visible reasoning'],
    feedback: { verdict: 'incorrect', reference: 'visible reference' },
  });
  const manual = exerciseItem({
    questionId: 'manual-1',
    questionRevision: 1,
    title: 'Manual title',
    origin: 'manual',
    document: visibleDocument,
  });
  const sourceStep = exerciseStep(
    {
      id: 'redact-step',
      sessionId: 'redact-session',
      phase: 'completed',
      outcome: 'correct',
      answer: 'confirmed answer',
      revealed: true,
    },
    {
      stage: 'finished',
      items: [sourced, visible, manual],
      help: 'source help',
      scaffoldAnswer: 'source scaffold',
      notice: 'notice',
    },
  );
  const seen: ExercisePin[] = [];
  const redacted = redactWithdrawnStep(sourceStep, (candidate) => {
    seen.push(candidate);
    return (
      candidate.questionId === pin.questionId && candidate.questionRevision === pin.questionRevision
    );
  });
  expect(seen).toEqual([pin, visiblePin]);
  expect(redactWithdrawnStep(sourceStep, () => false)).toBe(sourceStep);

  expect(redacted).not.toBe(sourceStep);
  expect(sourceStep.exercise?.items[0]).toEqual(sourced);
  expect(sourceStep.answer).toBe('confirmed answer');
  expect(redacted.answer).toBeUndefined();
  expect(redacted.selection).toBeUndefined();
  expect(redacted.reference).toBeUndefined();
  expect(redacted.outcome).toBe('correct');
  expect(redacted.exercise!.items).toHaveLength(3);
  expect(redacted.exercise!.items[1]).toEqual(visible);
  expect(redacted.exercise!.items[2]).toEqual(manual);
  expect(redacted.exercise!.help).toBeUndefined();
  expect(redacted.exercise!.scaffoldAnswer).toBeUndefined();
  expect(redacted.exercise!.notice).toBe('notice');
  const hidden = redacted.exercise!.items[0]!;
  expect(hidden).toMatchObject({
    ...pin,
    title: 'Source withdrawn',
    origin: 'sourced',
    rating: 'correct',
    dismissed: false,
    assistance: 'revealed',
    reasoning: [],
    reasons: [],
  });
  expect(hidden.source).toBeUndefined();
  expect(hidden.answer).toBeUndefined();
  expect(hidden.selection).toBeUndefined();
  expect(hidden.feedback).toBeUndefined();
  expect(hidden.document.blocks).toHaveLength(1);
  expect(hidden.document.blocks[0]).toMatchObject({ kind: 'markdown', text: 'Source withdrawn' });
  expect(JSON.stringify(redacted)).not.toContain('Sourced secret prompt');
  expect(JSON.stringify(redacted)).not.toContain('source answer');
  expect(JSON.stringify(redacted)).not.toContain('source reference');
  expect(StudyStepSchema.safeParse(redacted).success).toBe(true);

  // Another visible current item keeps its help while the withdrawn item stays hidden.
  const mixedStep = { ...sourceStep, exercise: { ...sourceStep.exercise!, index: 1 } };
  const mixed = redactWithdrawnStep(
    mixedStep,
    (candidate) => candidate.questionId === pin.questionId,
  );
  expect(mixed.exercise!.help).toBe('source help');
  expect(mixed.exercise!.scaffoldAnswer).toBeUndefined();
  expect(mixed.exercise!.items[0]?.title).toBe('Source withdrawn');
  expect(mixed.exercise!.items[1]).toEqual(visible);
});

test('transcript applies source withdrawal outside the database transaction to messages and activeStep', () => {
  const pin: ExercisePin = { questionId: 'callback-1', questionRevision: 1 };
  const active = exerciseStep(
    {
      id: 'callback-step',
      sessionId: 'callback-session',
      title: 'Callback card',
      prompt: 'Practice: callback',
    },
    {
      items: [
        exerciseItem({
          ...pin,
          title: 'Hidden source',
          origin: 'sourced',
          source: 'Textbook',
          document: exerciseDocument,
          answer: 'hidden answer',
          feedback: { verdict: 'correct', reference: 'hidden reference' },
        }),
      ],
    },
  );
  store.saveStudyStep(active, 'op-callback', undefined, 'callback');
  let writes = 0;
  const redactingStore = new ChatSessionStore(db, undefined, (candidate) => {
    // Would throw if the callback ran inside the transcript read transaction.
    db.write(() => {
      writes += 1;
    });
    return (
      candidate.questionId === pin.questionId && candidate.questionRevision === pin.questionRevision
    );
  });
  const transcript = redactingStore.transcript('callback-session');
  const card = transcript.messages[0];
  if (card?.role !== 'study') throw new Error('expected redacted study card');
  expect(writes).toBe(1);
  expect(card.step.exercise?.items[0]).toMatchObject({
    title: 'Source withdrawn',
    document: { blocks: [{ kind: 'markdown', text: 'Source withdrawn' }] },
  });
  expect(card.step.exercise?.items[0]?.answer).toBeUndefined();
  expect(card.step.exercise?.items[0]?.feedback).toBeUndefined();
  expect(transcript.activeStep).toEqual(card.step);
  expect(ChatTranscriptSnapshotSchema.safeParse(transcript).success).toBe(true);
  expect(store.transcript('callback-session').messages[0]).toMatchObject({
    role: 'study',
    step: { exercise: { items: [{ title: 'Hidden source', answer: 'hidden answer' }] } },
  });
});

test('reconcile repairs exercise receipts and rejects changed exercise snapshots', () => {
  const completed: StudyStep = {
    ...exerciseStep({
      id: 'reconcile-ex',
      sessionId: 'reconcile-ex-session',
      phase: 'completed',
      outcome: 'correct',
      answer: 'final answer',
    }),
    exercise: {
      ...exerciseStep().exercise!,
      stage: 'finished',
    },
  };
  store.saveStudyStep(completed, 'op-reconcile-ex', undefined, 'reconcile-ex');
  const repaired = store.reconcileStudyStep({ ...completed, syncId: 7 });
  expect(repaired.message.step).toMatchObject({
    id: completed.id,
    phase: 'completed',
    outcome: 'correct',
    syncId: 7,
  });
  expect(repaired.message.step.exercise).toEqual(completed.exercise);
  expect(store.reconcileStudyStep({ ...completed, syncId: 7 }).message.step).toEqual(
    repaired.message.step,
  );
  expect(() =>
    store.reconcileStudyStep({
      ...repaired.message.step,
      exercise: {
        ...repaired.message.step.exercise!,
        items: [{ ...repaired.message.step.exercise!.items[0]!, reasons: ['changed'] }],
      },
    }),
  ).toThrowError(expect.objectContaining({ code: 'conflict' }));
});

test('transcript pages stay byte bounded with large exercise cards and an active duplicate', () => {
  const bigText = '\u0001'.repeat(4000);
  const baseDocument: LearningDocument = {
    version: 1,
    occurrenceId: 'big-doc',
    blocks: [
      { id: 'big-markdown', kind: 'markdown', text: bigText },
      { id: 'big-answer', kind: 'answer', label: 'Your answer' },
      { id: 'big-submit', kind: 'submit' },
    ],
  };
  for (let index = 1; index <= 10; index++) {
    const document: LearningDocument = {
      version: 1,
      occurrenceId: `big-doc-${index}`,
      blocks: baseDocument.blocks.map((block) => ({ ...block, id: `${block.id}-${index}` })),
    };
    const saved = exerciseStep(
      {
        id: `big-ex-${index}`,
        sessionId: 'big-ex-session',
        title: `Big ${index}`,
        prompt: `Practice ${index}`,
      },
      {
        items: [
          exerciseItem({
            questionId: `big-question-${index}`,
            title: `Big ${index}`,
            document,
          }),
        ],
      },
    );
    store.saveStudyStep(saved, `op-big-${index}`, undefined, `big-${index}`);
    if (index < 10) {
      store.saveStudyStep(
        {
          ...saved,
          phase: 'skipped',
          revision: 2,
          exercise: { ...saved.exercise!, stage: 'cancelled' },
        },
        `op-big-skip-${index}`,
        undefined,
        `big-skip-${index}`,
      );
    }
  }
  let page = store.transcript('big-ex-session', { direction: 'tail', limit: 2 });
  const seen: number[] = [];
  for (;;) {
    expect(ChatTranscriptSnapshotSchema.safeParse(page).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(CHAT_PAGE_MAX_BYTES - 4096);
    expect(page.messages.length).toBeLessThanOrEqual(2);
    seen.unshift(...page.messages.map(({ seq }) => seq));
    if (!page.hasOlder) break;
    page = store.transcript('big-ex-session', {
      direction: 'before',
      cursor: page.messages[0]!.seq,
      limit: 2,
    });
  }
  expect(seen).toEqual(Array.from({ length: 10 }, (_, index) => index + 1));
});

test('forks sourced exercise steps without prompt projection or answers', () => {
  const session = 'fork-sourced-session';
  const sourcedDocument: LearningDocument = {
    version: 1,
    occurrenceId: 'fork-sourced-occurrence',
    blocks: [
      { id: 'fork-sourced-markdown', kind: 'markdown', text: 'sourced secret document' },
      { id: 'fork-sourced-answer', kind: 'answer', label: 'Your answer' },
      { id: 'fork-sourced-submit', kind: 'submit' },
    ],
  };
  const active = exerciseStep(
    {
      id: 'fork-sourced-step',
      sessionId: session,
      title: 'Sourced card',
      prompt: 'Practice: sourced',
    },
    {
      items: [
        exerciseItem({
          questionId: 'fork-sourced-question',
          origin: 'sourced',
          source: 'Textbook',
          document: sourcedDocument,
          answer: 'sourced answer',
          reasons: ['sourced reason'],
          feedback: { verdict: 'correct', reference: 'sourced reference' },
        }),
      ],
    },
  );
  store.saveStudyStep(active, 'op-fork-sourced', undefined, 'fork-sourced');
  const branch = store.fork({ sessionId: session, messageId: 'fork-sourced-step' });
  const card = store.transcript(branch.id).messages[0];
  if (card?.role !== 'study') throw new Error('expected frozen study copy');
  expect(card.step.exercise).toBeUndefined();
  expect(card.step.answer).toBeUndefined();
  expect(card.step.reference).toBeUndefined();
  expect(card.step.prompt).toBe('Practice: sourced');
  const serialized = JSON.stringify(card.step);
  expect(serialized).not.toContain('sourced secret document');
  expect(serialized).not.toContain('sourced answer');
  expect(serialized).not.toContain('sourced reference');
  expect(ChatTranscriptSnapshotSchema.safeParse(store.transcript(branch.id)).success).toBe(true);
});

test('masks earlier exercise history for withheld test pins while leaving the active test intact', () => {
  const pin: ExercisePin = { questionId: 'repeated-1', questionRevision: 1 };
  const earlier = exerciseStep(
    {
      id: 'earlier-practice',
      sessionId: 'mask-session',
      phase: 'completed',
      outcome: 'correct',
      answer: 'practice answer',
      revealed: true,
    },
    {
      stage: 'finished',
      items: [
        exerciseItem({
          ...pin,
          answer: 'practice answer',
          reasons: ['practice reason'],
          feedback: { verdict: 'correct', reference: 'practice reference' },
          rating: 'correct',
          assistance: 'scaffold',
        }),
      ],
      help: 'practice help',
      scaffoldAnswer: 'practice scaffold',
      notice: 'practice notice',
    },
  );
  store.saveStudyStep(earlier, 'op-mask-earlier', undefined, 'earlier');
  const activeTest = exerciseStep(
    { id: 'active-test', sessionId: 'mask-session', phase: 'awaiting_answer' },
    {
      kind: 'test',
      stage: 'answer',
      items: [
        exerciseItem({
          ...pin,
          answer: 'test answer',
          reasons: ['test reason'],
        }),
      ],
      notice: 'test notice',
    },
  );
  store.saveStudyStep(activeTest, 'op-mask-test', undefined, 'test');

  const masked = maskTestHistoryStep(
    earlier,
    (candidate) => candidate.questionId === pin.questionId,
  );
  expect(masked.answer).toBeUndefined();
  expect(masked.selection).toBeUndefined();
  expect(masked.reference).toBeUndefined();
  expect(masked.outcome).toBe('correct');
  expect(masked.phase).toBe('completed');
  expect(masked.exercise!.stage).toBe('finished');
  expect(masked.exercise!.help).toBeUndefined();
  expect(masked.exercise!.scaffoldAnswer).toBeUndefined();
  expect(masked.exercise!.notice).toBeUndefined();
  expect(masked.exercise!.items[0]).toMatchObject({
    reasons: [],
    assistance: 'scaffold',
  });
  expect(masked.exercise!.items[0]?.answer).toBeUndefined();
  expect(masked.exercise!.items[0]?.selection).toBeUndefined();
  expect(masked.exercise!.items[0]?.feedback).toBeUndefined();
  expect(masked.exercise!.items[0]?.rating).toBeUndefined();
  expect(StudyStepSchema.safeParse(masked).success).toBe(true);
  expect(maskTestHistoryStep(activeTest, () => true)).toBe(activeTest);

  const reviewTest = exerciseStep(
    { id: 'review-test', sessionId: 'review-session', phase: 'awaiting_answer' },
    {
      kind: 'test',
      stage: 'review',
      items: [
        exerciseItem({
          ...pin,
          answer: 'review answer',
          reasons: ['review reason'],
          feedback: { verdict: 'correct', reference: 'review reference' },
          rating: 'correct',
        }),
      ],
    },
  );
  const maskedReview = maskTestHistoryStep(
    reviewTest,
    (candidate) => candidate.questionId === pin.questionId,
  );
  expect(maskedReview.exercise!.items[0]).toMatchObject({ reasons: [] });
  expect(maskedReview.exercise!.items[0]?.answer).toBeUndefined();
  expect(maskedReview.exercise!.items[0]?.feedback).toBeUndefined();
  expect(maskedReview.exercise!.items[0]?.rating).toBeUndefined();
  expect(StudyStepSchema.safeParse(maskedReview).success).toBe(true);

  let writes = 0;
  const maskingStore = new ChatSessionStore(db, undefined, undefined, (candidate) => {
    // Would throw if the callback ran inside the transcript read transaction.
    db.write(() => {
      writes += 1;
    });
    return (
      candidate.questionId === pin.questionId && candidate.questionRevision === pin.questionRevision
    );
  });
  const transcript = maskingStore.transcript('mask-session');
  const earlierCard = transcript.messages.find(
    (message) => message.role === 'study' && message.step.id === 'earlier-practice',
  );
  const testCard = transcript.messages.find(
    (message) => message.role === 'study' && message.step.id === 'active-test',
  );
  if (earlierCard?.role !== 'study' || testCard?.role !== 'study')
    throw new Error('expected exercise cards');
  expect(writes).toBe(1);
  expect(earlierCard.step.answer).toBeUndefined();
  expect(earlierCard.step.exercise!.items[0]?.answer).toBeUndefined();
  expect(earlierCard.step.exercise!.items[0]?.feedback).toBeUndefined();
  expect(earlierCard.step.exercise!.items[0]?.rating).toBeUndefined();
  expect(testCard.step).toEqual(activeTest);
  expect(transcript.activeStep).toEqual(activeTest);
  expect(ChatTranscriptSnapshotSchema.safeParse(transcript).success).toBe(true);
});

test('forks completed exercise steps into a legal answer-free frozen shape', () => {
  const session = 'fork-credit-session';
  const completed: StudyStep = {
    ...exerciseStep(
      {
        id: 'fork-credit-step',
        sessionId: session,
        phase: 'completed',
        outcome: 'correct',
        answer: 'private answer',
      },
      { stage: 'finished' },
    ),
    syncId: 11,
  };
  store.saveStudyStep(completed, 'op-fork-credit', undefined, 'fork-credit');
  const branch = store.fork({ sessionId: session, messageId: 'fork-credit-step' });
  const transcript = store.transcript(branch.id);
  const card = transcript.messages[0];
  if (card?.role !== 'study') throw new Error('expected frozen study copy');
  expect(card.step).toMatchObject({
    readOnly: true,
    phase: 'skipped',
    prompt: learningDocumentText(exerciseDocument),
  });
  expect(card.step.exercise).toBeUndefined();
  expect(card.step.answer).toBeUndefined();
  expect(card.step.reference).toBeUndefined();
  expect(card.step.outcome).toBeUndefined();
  expect(card.step.syncId).toBeUndefined();
  expect(ChatTranscriptSnapshotSchema.safeParse(transcript).success).toBe(true);
  expect(store.skippedStudyTopics(branch.id)).toEqual([]);
  expect(store.getStudyStep(completed.id)).toEqual(completed);
});

test('rejects an exercise step whose serialized activity exceeds the transcript page bound', () => {
  const hugeMarkdown = '\u0001'.repeat(4000);
  const hugeLabel = '\u0001'.repeat(1000);
  const hugeText = '\u0001'.repeat(2048);
  const items = Array.from({ length: 8 }, (_, index) =>
    exerciseItem({
      questionId: `huge-question-${index}`,
      document: {
        version: 1,
        occurrenceId: `huge-occurrence-${index}`,
        blocks: [
          { id: `huge-markdown-${index}`, kind: 'markdown', text: hugeMarkdown },
          { id: `huge-answer-${index}`, kind: 'answer', label: hugeLabel },
          { id: `huge-submit-${index}`, kind: 'submit' },
        ],
      },
      answer: hugeText,
      reasons: [hugeText, hugeText, hugeText],
      feedback: { verdict: 'correct', reference: hugeText, detail: hugeText },
      rating: 'correct',
    }),
  );
  const oversized = exerciseStep(
    {
      id: 'huge-exercise',
      sessionId: 'huge-exercise-session',
      phase: 'completed',
      outcome: 'correct',
      answer: 'huge answer',
    },
    { stage: 'finished', items },
  );
  expect(() => store.saveStudyStep(oversized, 'op-huge-exercise', undefined, 'huge')).toThrowError(
    expect.objectContaining({ code: 'invalid_request' }),
  );
  expect(store.getStudyStep('huge-exercise')).toBeUndefined();
});

test('saveStudyStep invokes onSave inside the same write transaction', () => {
  const first = exerciseStep({ id: 'on-save-ex', sessionId: 'on-save-session' });
  let sawStep = false;
  const saved = store.saveStudyStep(first, 'op-on-save', undefined, 'on-save', (sql) => {
    sawStep = sql.get('SELECT 1 FROM chat_study_steps WHERE id = ?', first.id) !== undefined;
  });
  expect(sawStep).toBe(true);
  expect(store.getStudyStep(first.id)).toEqual(saved.message.step);

  const failing = exerciseStep({ id: 'on-save-fail', sessionId: 'on-save-fail-session' });
  expect(() =>
    store.saveStudyStep(failing, 'op-on-save-fail', undefined, 'on-save-fail', () => {
      throw new Error('exposure failed');
    }),
  ).toThrowError(expect.objectContaining({ code: 'internal' }));
  expect(store.getStudyStep(failing.id)).toBeUndefined();
  expect(store.get('on-save-fail-session')).toBeUndefined();
});

test('allows strict append-only practice transfer and rejects invalid growth or changes', () => {
  const scaffoldItem = exerciseItem({ assistance: 'scaffold' });
  const left = exerciseStep(
    { id: 'transfer-left', sessionId: 'transfer-session' },
    { stage: 'scaffold', items: [scaffoldItem], index: 0, help: 'Trace the steps.' },
  );
  store.saveStudyStep(left, 'op-transfer-left', undefined, 'transfer-left');
  const nextItem = exerciseItem({
    questionId: 'transfer-new',
    title: 'Transfer event loop',
    reasoning: ['Where does the new callback queue?'],
  });
  const transferred = {
    ...left,
    revision: 2,
    exercise: {
      ...left.exercise!,
      stage: 'answer' as const,
      items: [scaffoldItem, nextItem],
      index: 1,
      part: 0,
    },
  };
  store.saveStudyStep(transferred, 'op-transfer-append', undefined, 'transfer-append');
  expect(store.getStudyStep(left.id)).toEqual(transferred);
  expect(
    store.saveStudyStep(transferred, 'op-transfer-append', undefined, 'transfer-append').message
      .step,
  ).toEqual(transferred);
  expect(ChatTranscriptSnapshotSchema.safeParse(store.transcript('transfer-session')).success).toBe(
    true,
  );

  // Same-length progress on the transferred item remains valid.
  const progressed = {
    ...transferred,
    revision: 3,
    exercise: {
      ...transferred.exercise,
      stage: 'feedback' as const,
      items: [
        scaffoldItem,
        {
          ...nextItem,
          answer: 'It waits in the macrotask queue.',
          reasons: ['Microtasks drain before macrotasks.'],
          feedback: { verdict: 'pending' as const },
        },
      ],
    },
  };
  store.saveStudyStep(progressed, 'op-transfer-progress', undefined, 'transfer-progress');
  expect(store.getStudyStep(left.id)).toEqual(progressed);

  // Transfer after feedback is also allowed; the earlier item stays untouched.
  const feedbackItem = exerciseItem({
    questionId: 'feedback-old',
    answer: 'Old answer',
    reasons: ['Old reason'],
    feedback: { verdict: 'correct', reference: 'Old reference' },
    assistance: 'hint',
  });
  const feedbackLeft = exerciseStep(
    { id: 'transfer-feedback', sessionId: 'transfer-feedback-session' },
    { stage: 'feedback', items: [feedbackItem], index: 0 },
  );
  store.saveStudyStep(feedbackLeft, 'op-feedback-left', undefined, 'feedback-left');
  const feedbackTransfer = {
    ...feedbackLeft,
    revision: 2,
    exercise: {
      ...feedbackLeft.exercise!,
      stage: 'answer' as const,
      items: [feedbackItem, exerciseItem({ questionId: 'feedback-new', title: 'Fresh transfer' })],
      index: 1,
      part: 0,
    },
  };
  store.saveStudyStep(feedbackTransfer, 'op-feedback-transfer', undefined, 'feedback-transfer');
  expect(store.getStudyStep(feedbackLeft.id)).toEqual(feedbackTransfer);

  let operation = 0;
  const conflict = (candidate: StudyStep) => {
    operation += 1;
    expect(() =>
      store.saveStudyStep(
        candidate,
        `op-transfer-reject-${operation}`,
        undefined,
        `transfer-reject-${operation}`,
      ),
    ).toThrowError(expect.objectContaining({ code: 'conflict' }));
  };
  const withActivity = (base: StudyStep, activity: Partial<ExerciseActivity>): StudyStep => ({
    ...base,
    revision: 2,
    exercise: { ...base.exercise!, ...activity },
  });
  const invalidNewItem = (overrides: Partial<ExerciseItem>): StudyStep =>
    withActivity(left, {
      stage: 'answer',
      items: [scaffoldItem, { ...nextItem, ...overrides }],
      index: 1,
      part: 0,
    });
  conflict(invalidNewItem({ questionId: scaffoldItem.questionId, questionRevision: 2 }));
  conflict(invalidNewItem({ conceptId: 'concept-2' }));
  conflict(invalidNewItem({ conceptVersion: 'v2' }));
  conflict(invalidNewItem({ mode: 'explain' }));
  conflict(
    withActivity(left, {
      stage: 'answer',
      items: [scaffoldItem, nextItem],
      index: 0,
      part: 0,
    }),
  );
  conflict(
    withActivity(left, {
      stage: 'answer',
      items: [scaffoldItem, nextItem],
      index: 1,
      part: 1,
    }),
  );
  conflict(
    withActivity(left, {
      stage: 'scaffold',
      items: [scaffoldItem, nextItem],
      index: 1,
      part: 0,
    }),
  );
  conflict(
    withActivity(left, {
      stage: 'answer',
      items: [scaffoldItem, nextItem, exerciseItem({ questionId: 'transfer-third' })],
      index: 2,
      part: 0,
    }),
  );
  conflict(
    withActivity(left, {
      stage: 'answer',
      items: [{ ...scaffoldItem, answer: 'Changed earlier item.' }, nextItem],
      index: 1,
      part: 0,
    }),
  );
  conflict(
    withActivity(left, {
      stage: 'answer',
      items: [nextItem],
      index: 0,
      part: 0,
    }),
  );
  conflict(
    withActivity(left, {
      stage: 'answer',
      items: [scaffoldItem],
      index: 0,
      part: 0,
    }),
  );

  const testItem = exerciseItem({ questionId: 'test-old', assistance: 'none' });
  const testLeft = exerciseStep(
    { id: 'transfer-test', sessionId: 'transfer-test-session' },
    { kind: 'test', stage: 'scaffold', items: [testItem], index: 0 },
  );
  store.saveStudyStep(testLeft, 'op-test-left', undefined, 'test-left');
  conflict(
    withActivity(testLeft, {
      stage: 'answer',
      items: [testItem, exerciseItem({ questionId: 'test-new', assistance: 'none' })],
      index: 1,
      part: 0,
    }),
  );
  const workedLeft = exerciseStep(
    { id: 'transfer-worked', sessionId: 'transfer-worked-session' },
    { stage: 'worked', items: [exerciseItem({ assistance: 'scaffold' })], index: 0 },
  );
  store.saveStudyStep(workedLeft, 'op-worked-left', undefined, 'worked-left');
  conflict(
    withActivity(workedLeft, {
      stage: 'answer',
      items: [...workedLeft.exercise!.items, nextItem],
      index: 1,
      part: 0,
    }),
  );
});
