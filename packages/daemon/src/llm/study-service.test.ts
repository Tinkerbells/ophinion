import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import {
  ChatTranscriptSnapshotSchema,
  learningAnswer,
  type ChatMessage,
  type ChatStudyMessage,
  type ChatTranscriptEvent,
  type ChatTurn,
  type LearningDocument,
  type LearningWidgetRef,
  type StudyAction,
  type StudyOutcome,
  type StudyResult,
  type StudyStep,
  type TaskRecord,
  type TutorEffect,
} from '@ophinion/protocol/llm';
import {
  LEARNING_SELF_EXPLANATION_MAX_LENGTH,
  type AttemptInput,
  type AttemptOutcome,
  type LearningConceptView,
  type LearningPlanItem,
} from '@ophinion/protocol/learning/descriptor';
import { openDaemonDatabase, type DaemonDatabase } from '../database/index.js';
import { SyncDomainError, SyncSequencer, type SyncTransactionCommitResult } from '../sync/index.js';
import { ChatSessionCoordinator } from './chat-coordinator.js';
import { chatSessionsModule, ChatSessionStore, ChatStoreError } from './chat-store.js';
import { createChatSync } from './chat-sync.js';
import { TaskContentService } from './task-content.js';
import { TaskStore } from './task-store.js';
import { StudyService, type StudyLearningPort, type StudyStore } from './study-service.js';

const MODEL_ID = 'local%2Fprovider/org/model';
const SESSION = 'study-session';

interface FakeConcept {
  id: string;
  title: string;
  topic: string;
  description?: string;
  version: string;
  eligible: boolean;
  planReason: 'new' | 'review' | 'relearn';
  mastery: LearningConceptView['mastery'];
  attemptCount: number;
}

function conceptView(record: FakeConcept): LearningConceptView {
  return {
    id: record.id,
    title: record.title,
    ...(record.description === undefined ? {} : { description: record.description }),
    topic: record.topic,
    prerequisites: [],
    mastery: record.mastery,
    masterySource: null,
    stage: 0,
    intervalDays: 0,
    dueAt: null,
    needsReexplanation: record.planReason === 'relearn',
    attemptCount: record.attemptCount,
    lastAttemptAt: null,
    lastOutcome: null,
    unlocked: record.eligible,
    unmetPrerequisites: [],
  };
}

function planItem(record: FakeConcept, position: number): LearningPlanItem {
  return {
    position,
    conceptId: record.id,
    title: record.title,
    topic: record.topic,
    reason: record.planReason,
    mastery: record.mastery,
    dueAt: null,
    unmetPrerequisites: [],
  };
}

class FakeLearning implements StudyLearningPort {
  readonly concepts = new Map<string, FakeConcept>();
  readonly receipts = new Map<
    string,
    { revision: number; outcome: AttemptOutcome; syncId: number }
  >();
  readonly confirmCalls: Array<{
    stepId: string;
    revision: number;
    conceptVersion: string;
    attempt: AttemptInput;
  }> = [];
  readonly planCalls: Array<{ reviewOnly: boolean; excludeTopics: string[] }> = [];
  confirmGate: Promise<void> | undefined;
  confirmOverride:
    | ((input: {
        stepId: string;
        revision: number;
        conceptVersion: string;
        attempt: AttemptInput;
      }) => SyncTransactionCommitResult | undefined)
    | undefined;
  nextSyncId = 100;

  addConcept(input: {
    id: string;
    title?: string;
    topic?: string;
    description?: string;
    eligible?: boolean;
    planReason?: 'new' | 'review' | 'relearn';
    mastery?: LearningConceptView['mastery'];
  }): FakeConcept {
    const record: FakeConcept = {
      id: input.id,
      title: input.title ?? input.id,
      topic: input.topic ?? 'general',
      ...(input.description === undefined ? {} : { description: input.description }),
      version: `v1:${input.id}`,
      eligible: input.eligible ?? true,
      planReason: input.planReason ?? 'new',
      mastery: input.mastery ?? 'unseen',
      attemptCount: 0,
    };
    this.concepts.set(record.id, record);
    return record;
  }

  conceptViews(): readonly LearningConceptView[] {
    return [...this.concepts.values()].map(conceptView);
  }

  conceptView(conceptId: string): LearningConceptView | null {
    const record = this.concepts.get(conceptId);
    return record === undefined ? null : conceptView(record);
  }

  studyConceptVersion(conceptId: string): string | undefined {
    return this.concepts.get(conceptId)?.version;
  }

  studyEligible(conceptId: string): boolean {
    const record = this.concepts.get(conceptId);
    return record !== undefined && record.eligible;
  }

  studyPlan(options: { reviewOnly: boolean; excludeTopics: string[] }): LearningPlanItem[] {
    this.planCalls.push({
      reviewOnly: options.reviewOnly,
      excludeTopics: [...options.excludeTopics],
    });
    const items: LearningPlanItem[] = [];
    for (const record of this.concepts.values()) {
      if (!record.eligible) continue;
      if (options.reviewOnly && record.planReason !== 'review') continue;
      if (options.excludeTopics.includes(record.topic)) continue;
      items.push(planItem(record, items.length + 1));
    }
    return items;
  }

  async confirmStudyStep(input: {
    stepId: string;
    revision: number;
    conceptVersion: string;
    attempt: AttemptInput;
  }): Promise<SyncTransactionCommitResult> {
    this.confirmCalls.push(input);
    if (this.confirmGate !== undefined) await this.confirmGate;
    const override = this.confirmOverride?.(input);
    if (override !== undefined) return override;
    const concept = this.concepts.get(input.attempt.conceptId);
    if (concept === undefined) {
      return {
        status: 'rejected',
        error: new SyncDomainError({
          code: 'not_found',
          message: 'Concept does not exist',
          domainCode: 'learning.concept_missing',
        }),
      };
    }
    if (concept.version !== input.conceptVersion) {
      return {
        status: 'rejected',
        error: new SyncDomainError({
          code: 'conflict',
          message: 'Study step refers to a stale concept version',
          domainCode: 'learning.concept_version_mismatch',
        }),
      };
    }
    if (input.attempt.mode === 'recall' && !this.studyEligible(input.attempt.conceptId)) {
      return {
        status: 'rejected',
        error: new SyncDomainError({
          code: 'conflict',
          message: 'Concept is not eligible without a plan entry',
          domainCode: 'learning.concept_locked',
        }),
      };
    }
    if (input.attempt.mode === 'recall' && !input.attempt.selfExplanation?.trim()) {
      return {
        status: 'rejected',
        error: new SyncDomainError({
          code: 'invalid_request',
          message: 'Recall attempts require a nonblank answer',
          domainCode: 'learning.invalid_input',
        }),
      };
    }
    const existing = this.receipts.get(input.stepId);
    if (existing !== undefined) {
      if (existing.revision === input.revision && existing.outcome === input.attempt.outcome) {
        return { status: 'accepted', syncId: existing.syncId };
      }
      return {
        status: 'rejected',
        error: new SyncDomainError({
          code: 'conflict',
          message: 'Study step was already confirmed with different content',
          domainCode: 'learning.study_step_conflict',
        }),
      };
    }
    const syncId = this.nextSyncId++;
    this.receipts.set(input.stepId, {
      revision: input.revision,
      outcome: input.attempt.outcome,
      syncId,
    });
    concept.attemptCount += 1;
    concept.mastery = input.attempt.outcome === 'correct' ? 'mastered' : 'learning';
    concept.eligible = false;
    return { status: 'accepted', syncId };
  }

  studyReceipt(
    stepId: string,
  ): { revision: number; outcome: AttemptOutcome; syncId: number } | undefined {
    return this.receipts.get(stepId);
  }
}

interface Harness {
  db: DaemonDatabase;
  store: ChatSessionStore;
  studyStore: StudyStore;
  chat: ChatSessionCoordinator;
  study: StudyService;
  learning: FakeLearning;
  sequencer: SyncSequencer;
  events: Array<{ event: unknown; transcript?: ChatTranscriptEvent }>;
  errors: unknown[];
  cleanup: () => void;
}

const dataDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dataDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeHarness(
  redactText?: (text: string) => string,
  reviewAllowed?: (modelId: string) => boolean,
  widgetsAllowed?: (modelId: string, document: LearningDocument) => boolean,
): Promise<Harness> {
  const dataDir = await mkdtemp(join(tmpdir(), 'ophinion-study-service-'));
  dataDirs.push(dataDir);
  const db = await openDaemonDatabase({ path: ':memory:', modules: [chatSessionsModule] });
  const store = new ChatSessionStore(db);
  const sequencer = new SyncSequencer();
  const taskStore = new TaskStore({ dataDir });
  const taskContent = new TaskContentService({ sequencer });
  const chat = new ChatSessionCoordinator(store, taskStore, taskContent);
  const learning = new FakeLearning();
  const events: Harness['events'] = [];
  const errors: unknown[] = [];
  chat.subscribe((event, transcript) => {
    events.push({
      event,
      ...(transcript === undefined ? {} : { transcript }),
    });
  });
  const studyStore: StudyStore = {
    get: (id) => store.get(id),
    activeStudyStep: (sessionId) => store.activeStudyStep(sessionId),
    getStudyStep: (stepId) => store.getStudyStep(stepId),
    saveStudyStep: (step, operationId, selection, binding) =>
      store.saveStudyStep(step, operationId, selection, binding),
    studyOperation: (sessionId, operationId) => store.studyOperation(sessionId, operationId),
    studyOperationBinding: (sessionId, operationId) =>
      store.studyOperationBinding(sessionId, operationId),
    skippedStudyTopics: (sessionId) => store.skippedStudyTopics(sessionId),
    clearSkippedStudyTopics: (sessionId) => store.clearSkippedStudyTopics(sessionId),
    unresolvedStudySteps: () => store.unresolvedStudySteps(),
    reconcileStudyStep: (step) => store.reconcileStudyStep(step),
  };
  const study = new StudyService({
    store: studyStore,
    learning,
    chat,
    idFactory: ((): (() => string) => {
      let id = 0;
      return () => `step-${++id}`;
    })(),
    ...(redactText === undefined ? {} : { redactText }),
    ...(reviewAllowed === undefined ? {} : { reviewAllowed }),
    ...(widgetsAllowed === undefined ? {} : { widgetsAllowed }),
    reportError: (error) => errors.push(error),
  });
  chat.setStudyReconciler(() => study.reconcileSafe());
  chat.setStudyPendingCheck((sessionId) => study.hasPendingProjection(sessionId));
  study.reconcileUnresolved();
  return {
    db,
    store,
    studyStore,
    chat,
    study,
    learning,
    sequencer,
    events,
    errors,
    cleanup: () => {
      chat.shutdown();
      db.close();
    },
  };
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let opCounter = 0;

function opId(label: string): string {
  opCounter += 1;
  return `op-${label}-${opCounter}`;
}

function startAction(
  action: 'learn' | 'next' | 'review' | 'placement',
  options: {
    sessionId?: string;
    operationId?: string;
    conceptId?: string;
    modelId?: string;
    reasoningLevel?: string;
  } = {},
): StudyAction {
  return {
    kind: 'start',
    sessionId: options.sessionId ?? SESSION,
    operationId: options.operationId ?? opId(`start-${action}`),
    action,
    ...(options.conceptId === undefined ? {} : { conceptId: options.conceptId }),
    ...(options.modelId === undefined ? {} : { modelId: options.modelId }),
    ...(options.reasoningLevel === undefined ? {} : { reasoningLevel: options.reasoningLevel }),
  };
}

function stepAction(
  kind: 'begin' | 'reveal' | 'skip',
  step: StudyStep,
  options: { operationId?: string; revision?: number } = {},
): StudyAction {
  return {
    kind,
    sessionId: step.sessionId,
    operationId: options.operationId ?? opId(kind),
    stepId: step.id,
    revision: options.revision ?? step.revision,
  } as StudyAction;
}

function answerAction(
  step: StudyStep,
  answer: string,
  options: { operationId?: string; revision?: number; reviewModelId?: string } = {},
): StudyAction {
  return {
    kind: 'answer',
    sessionId: step.sessionId,
    operationId: options.operationId ?? opId('answer'),
    stepId: step.id,
    revision: options.revision ?? step.revision,
    answer,
    ...(options.reviewModelId === undefined ? {} : { reviewModelId: options.reviewModelId }),
  };
}

function confirmAction(
  step: StudyStep,
  outcome: StudyOutcome,
  options: { operationId?: string; revision?: number } = {},
): StudyAction {
  return {
    kind: 'confirm',
    sessionId: step.sessionId,
    operationId: options.operationId ?? opId('confirm'),
    stepId: step.id,
    revision: options.revision ?? step.revision,
    outcome,
  };
}

function selectionAction(
  step: StudyStep,
  selection: string[],
  options: {
    operationId?: string;
    revision?: number;
    answer?: string;
    reviewModelId?: string;
  } = {},
): StudyAction {
  return {
    kind: 'answer',
    sessionId: step.sessionId,
    operationId: options.operationId ?? opId('selection'),
    stepId: step.id,
    revision: options.revision ?? step.revision,
    answer: options.answer ?? '',
    selection,
    ...(options.reviewModelId === undefined ? {} : { reviewModelId: options.reviewModelId }),
  };
}

const ORDERING_WIDGET: LearningWidgetRef = { owner: 'ai-tutor', name: 'Ordering', version: 1 };
const MATCHING_WIDGET: LearningWidgetRef = { owner: 'ai-tutor', name: 'Matching', version: 1 };
const CODE_TRACE_WIDGET: LearningWidgetRef = { owner: 'ai-tutor', name: 'CodeTrace', version: 1 };

function documentWith(occurrenceId: string, blocks: LearningDocument['blocks']): LearningDocument {
  return { version: 1, occurrenceId, blocks };
}

function documentStep(
  harness: Harness,
  document: LearningDocument,
  options: { sessionId?: string; conceptId?: string; prompt?: string } = {},
): StudyStep {
  const sessionId = options.sessionId ?? SESSION;
  const conceptId = options.conceptId ?? 'document-concept';
  if (!harness.learning.concepts.has(conceptId)) {
    harness.learning.addConcept({
      id: conceptId,
      title: 'Document concept',
      topic: 'topic-doc',
    });
  }
  const prompt = options.prompt ?? 'Answer the question.';
  const turnId = `turn-${document.occurrenceId}`;
  const assistantMessageId = `assistant-${document.occurrenceId}`;
  const tutorRequest = {
    messageId: assistantMessageId,
    callId: `call-${document.occurrenceId}`,
    modelId: MODEL_ID,
    document,
  };
  const prepared = harness.study.prepareTutorNewStep(sessionId, {
    conceptId,
    prompt,
    tutorRequest,
  });
  if (prepared.kind !== 'step') throw new Error('Expected a prepared document step');
  const effect: TutorEffect = {
    kind: 'present',
    stepId: prepared.step.id,
    revision: 1,
    mode: 'question',
    text: prompt,
    question: prompt,
    assisted: false,
  };
  const committed = harness.store.commit({
    chat: {
      sessionId,
      turnId,
      learnerMessageId: `learner-${document.occurrenceId}`,
      assistantMessageId,
      modelId: MODEL_ID,
      create: harness.store.get(sessionId) === undefined,
      tutor: { intent: 'conversation' },
    },
    learnerText: prompt,
    assistantText: 'Tutor response',
    stopped: false,
    tutor: { effect, step: prepared.step },
  });
  if (committed.study === undefined) throw new Error('Expected a committed document step');
  return committed.study.message.step;
}

function requireStep(result: StudyResult): StudyStep {
  expect(result.step).toBeDefined();
  return result.step as StudyStep;
}

function studyCards(messages: readonly ChatMessage[]): ChatStudyMessage[] {
  return messages.filter((message): message is ChatStudyMessage => message.role === 'study');
}

async function discussingStep(
  harness: Harness,
  answer = 'A useful explanation',
  conceptId = 'a',
): Promise<StudyStep> {
  harness.learning.addConcept({
    id: conceptId,
    title: conceptId.toUpperCase(),
    topic: 'topic-a',
    description: 'Reference explanation',
  });
  const started = requireStep(await harness.study.studyAction(startAction('learn')));
  const begun = requireStep(await harness.study.studyAction(stepAction('begin', started)));
  return requireStep(await harness.study.studyAction(answerAction(begun, answer)));
}

function terminalTask(id: string): TaskRecord {
  return {
    id,
    status: 'succeeded',
    request: {
      messages: [{ role: 'user', content: `Question ${id}` }],
      route: { reasoningLevel: 'low' },
    },
    result: {
      text: `Answer ${id}`,
      usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7, costUsd: null, costKnown: false },
    },
  } as unknown as TaskRecord;
}

function chatTurn(index: number, create: boolean): ChatTurn {
  return {
    sessionId: SESSION,
    turnId: `turn-${index}`,
    learnerMessageId: `learner-${index}`,
    assistantMessageId: `assistant-${index}`,
    modelId: MODEL_ID,
    create,
  };
}

test('recall phases, revisions, reveal and confirmation follow the study state machine', async () => {
  const harness = await makeHarness();
  try {
    harness.learning.addConcept({
      id: 'html',
      title: 'HTML parsing',
      topic: 'web',
      description: 'Browsers tokenize HTML into a DOM tree.',
    });
    const started = await harness.study.studyAction(startAction('learn'));
    const initial = requireStep(started);
    expect(initial).toMatchObject({
      mode: 'recall',
      reason: 'new',
      phase: 'explaining',
      revision: 1,
      revealed: false,
      title: 'HTML parsing',
      topic: 'web',
    });
    expect(initial.prompt).toBe('Explain HTML parsing from memory.');
    expect(initial.reference).toBeUndefined();
    expect(started.session).toMatchObject({
      id: SESSION,
      title: 'HTML parsing',
      activeStepId: initial.id,
      busy: false,
    });

    await expect(
      harness.study.studyAction(answerAction(initial, 'Premature answer')),
    ).rejects.toMatchObject({ code: 'invalid_request' });

    const begun = requireStep(await harness.study.studyAction(stepAction('begin', initial)));
    expect(begun).toMatchObject({ phase: 'awaiting_answer', revision: 2 });

    await expect(harness.study.studyAction(answerAction(begun, '   '))).rejects.toMatchObject({
      code: 'invalid_request',
    });
    expect(harness.store.getStudyStep(initial.id)?.revision).toBe(2);

    const discussed = requireStep(
      await harness.study.studyAction(answerAction(begun, 'First answer')),
    );
    expect(discussed).toMatchObject({
      phase: 'discussing',
      revision: 3,
      answer: 'First answer',
    });

    await expect(
      harness.study.studyAction(answerAction(discussed, 'Stale revision', { revision: 2 })),
    ).rejects.toMatchObject({ code: 'conflict' });

    const revised = requireStep(
      await harness.study.studyAction(answerAction(discussed, 'Revised answer')),
    );
    expect(revised).toMatchObject({
      phase: 'discussing',
      revision: 4,
      answer: 'Revised answer',
    });

    const revealed = requireStep(await harness.study.studyAction(stepAction('reveal', revised)));
    expect(revealed).toMatchObject({
      phase: 'discussing',
      revision: 5,
      revealed: true,
      reference: 'Browsers tokenize HTML into a DOM tree.',
    });
    const repeatedReveal = requireStep(
      await harness.study.studyAction(stepAction('reveal', revealed)),
    );
    expect(repeatedReveal.revision).toBe(5);
    expect(repeatedReveal.revealed).toBe(true);

    await expect(
      harness.study.studyAction(confirmAction(revealed, 'correct', { revision: 4 })),
    ).rejects.toMatchObject({ code: 'conflict' });

    const confirmed = await harness.study.studyAction(confirmAction(revealed, 'partial'));
    const completed = requireStep(confirmed);
    expect(completed).toMatchObject({
      phase: 'completed',
      revision: 6,
      outcome: 'partial',
      answer: 'Revised answer',
      revealed: true,
      reference: 'Browsers tokenize HTML into a DOM tree.',
      syncId: 100,
    });
    expect(confirmed.session?.activeStepId).toBeUndefined();
    expect(harness.learning.confirmCalls).toHaveLength(1);
    expect(harness.learning.confirmCalls[0]?.attempt).toMatchObject({
      conceptId: 'html',
      mode: 'recall',
      outcome: 'partial',
      sessionId: SESSION,
      selfExplanation: 'Revised answer',
    });

    const transcript = harness.chat.transcript(SESSION);
    expect(transcript.activeStep).toBeUndefined();
    expect(transcript.messages).toHaveLength(1);
    const [card] = studyCards(transcript.messages);
    expect(card?.step).toEqual(completed);
    expect(card?.seq).toBe(1);
    expect(harness.events.some((entry) => entry.transcript?.kind === 'study')).toBe(true);
  } finally {
    harness.cleanup();
  }
});

test('diagnostic placement starts awaiting assessment and confirms with or without explanation', async () => {
  const harness = await makeHarness();
  try {
    harness.learning.addConcept({
      id: 'css',
      title: 'CSS cascade',
      topic: 'web',
      description: 'The cascade resolves competing declarations.',
    });
    const started = await harness.study.studyAction(startAction('placement', { conceptId: 'css' }));
    const step = requireStep(started);
    expect(step).toMatchObject({
      mode: 'diagnostic',
      reason: 'diagnostic',
      phase: 'awaiting_assessment',
      revision: 1,
      prompt: 'Explain what you know about CSS cascade.',
      revealed: false,
    });
    await expect(harness.study.studyAction(stepAction('begin', step))).rejects.toMatchObject({
      code: 'invalid_request',
    });

    const revealed = requireStep(await harness.study.studyAction(stepAction('reveal', step)));
    expect(revealed).toMatchObject({
      phase: 'awaiting_assessment',
      revision: 2,
      revealed: true,
      reference: 'The cascade resolves competing declarations.',
    });

    const confirmed = requireStep(
      await harness.study.studyAction(confirmAction(revealed, 'correct')),
    );
    expect(confirmed).toMatchObject({
      phase: 'completed',
      outcome: 'correct',
      syncId: 100,
    });
    expect(confirmed.answer).toBeUndefined();
    expect(harness.learning.confirmCalls[0]?.attempt).toEqual({
      conceptId: 'css',
      mode: 'diagnostic',
      outcome: 'correct',
      sessionId: SESSION,
    });

    await expect(
      harness.study.studyAction(
        startAction('placement', { sessionId: 'other', conceptId: 'missing' }),
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
  } finally {
    harness.cleanup();
  }
});

test('placement selection prefers unmastered concepts and skips empty graphs without saving', async () => {
  const harness = await makeHarness();
  try {
    expect(
      await harness.study.studyAction(startAction('placement', { sessionId: 'empty' })),
    ).toEqual({ empty: 'no_concepts' });
    harness.learning.addConcept({
      id: 'z-mastered',
      title: 'A mastered',
      topic: 'a',
      mastery: 'mastered',
      eligible: false,
    });
    harness.learning.addConcept({
      id: 'b-unseen',
      title: 'B unseen',
      topic: 'a',
      eligible: true,
    });
    const chosen = requireStep(
      await harness.study.studyAction(
        startAction('placement', {
          sessionId: 'pick',
          modelId: MODEL_ID,
          reasoningLevel: 'high',
        }),
      ),
    );
    expect(chosen.conceptId).toBe('b-unseen');
    expect(harness.store.get('pick')).toMatchObject({
      modelId: MODEL_ID,
      reasoningLevel: 'high',
      activeStepId: chosen.id,
    });
    expect(harness.store.list().sessions.map((session) => session.id)).toEqual(['pick']);
  } finally {
    harness.cleanup();
  }
});

test('plan selection honors priority, review-only filtering, skip exclusions and explicit restart', async () => {
  const harness = await makeHarness();
  try {
    harness.learning.addConcept({
      id: 'relearn',
      title: 'Relearn',
      topic: 'topic-a',
      planReason: 'relearn',
    });
    harness.learning.addConcept({
      id: 'review',
      title: 'Review',
      topic: 'topic-b',
      planReason: 'review',
    });
    harness.learning.addConcept({
      id: 'new',
      title: 'New',
      topic: 'topic-a',
      planReason: 'new',
    });
    harness.learning.addConcept({
      id: 'locked',
      title: 'Locked',
      topic: 'topic-a',
      eligible: false,
      planReason: 'new',
    });

    const reviewed = requireStep(
      await harness.study.studyAction(startAction('review', { sessionId: 'review-session' })),
    );
    expect(reviewed.conceptId).toBe('review');
    expect(harness.learning.planCalls.at(-1)).toEqual({
      reviewOnly: true,
      excludeTopics: [],
    });

    const first = requireStep(await harness.study.studyAction(startAction('learn')));
    expect(first.conceptId).toBe('relearn');
    expect(first.reason).toBe('relearn');

    await harness.study.studyAction(stepAction('skip', first));
    expect(harness.store.skippedStudyTopics(SESSION)).toEqual(['topic-a']);

    const second = requireStep(await harness.study.studyAction(startAction('next')));
    expect(second.conceptId).toBe('review');
    expect(harness.learning.planCalls.at(-1)).toEqual({
      reviewOnly: false,
      excludeTopics: ['topic-a'],
    });

    await harness.study.studyAction(stepAction('skip', second));
    expect(harness.store.skippedStudyTopics(SESSION)).toEqual(['topic-a', 'topic-b']);

    expect(await harness.study.studyAction(startAction('next'))).toEqual({ empty: 'exhausted' });

    const restarted = requireStep(await harness.study.studyAction(startAction('learn')));
    expect(restarted.conceptId).toBe('relearn');
    expect(harness.store.skippedStudyTopics(SESSION)).toEqual([]);

    await expect(
      harness.study.studyAction(
        startAction('learn', { sessionId: 'locked-session', conceptId: 'locked' }),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(harness.store.get('locked-session')).toBeUndefined();
  } finally {
    harness.cleanup();
  }
});

test('review and empty plans return distinct reasons and never create a session', async () => {
  const harness = await makeHarness();
  try {
    expect(await harness.study.studyAction(startAction('learn', { sessionId: 'none' }))).toEqual({
      empty: 'no_concepts',
    });
    harness.learning.addConcept({
      id: 'new',
      title: 'New',
      topic: 'topic',
      planReason: 'new',
    });
    expect(await harness.study.studyAction(startAction('review', { sessionId: 'none' }))).toEqual({
      empty: 'no_reviews',
    });
    harness.learning.concepts.get('new')!.eligible = false;
    expect(await harness.study.studyAction(startAction('learn', { sessionId: 'none' }))).toEqual({
      empty: 'nothing_due',
    });
    expect(harness.store.list().sessions).toEqual([]);
  } finally {
    harness.cleanup();
  }
});

test('operation ids replay idempotently and reject changed request content', async () => {
  const harness = await makeHarness();
  try {
    harness.learning.addConcept({ id: 'a', title: 'A', topic: 't' });
    const op = opId('start');
    const first = await harness.study.studyAction(startAction('learn', { operationId: op }));
    const step = requireStep(first);
    const eventCount = harness.events.length;
    const replay = await harness.study.studyAction(startAction('learn', { operationId: op }));
    expect(requireStep(replay).id).toBe(step.id);
    expect(harness.events).toHaveLength(eventCount);
    expect(harness.store.transcript(SESSION).messages).toHaveLength(1);

    await expect(
      harness.study.studyAction(startAction('review', { operationId: op })),
    ).rejects.toMatchObject({ code: 'conflict' });

    const resumeOp = opId('resume');
    const resumed = await harness.study.studyAction(
      startAction('placement', { operationId: resumeOp, conceptId: 'a' }),
    );
    expect(requireStep(resumed).id).toBe(step.id);
    await expect(
      harness.study.studyAction(startAction('learn', { operationId: resumeOp })),
    ).rejects.toMatchObject({ code: 'conflict' });

    const beginOp = opId('begin');
    const begun = requireStep(
      await harness.study.studyAction(stepAction('begin', step, { operationId: beginOp })),
    );
    const begunAgain = requireStep(
      await harness.study.studyAction(stepAction('begin', step, { operationId: beginOp })),
    );
    expect(begunAgain).toEqual(begun);

    const answerOp = opId('answer');
    const answered = requireStep(
      await harness.study.studyAction(
        answerAction(begun, 'First answer', { operationId: answerOp }),
      ),
    );
    const answeredAgain = requireStep(
      await harness.study.studyAction(
        answerAction(begun, 'First answer', { operationId: answerOp }),
      ),
    );
    expect(answeredAgain).toEqual(answered);
    await expect(
      harness.study.studyAction(answerAction(begun, 'Changed answer', { operationId: answerOp })),
    ).rejects.toMatchObject({ code: 'conflict' });
  } finally {
    harness.cleanup();
  }
});

test('concurrent competing starts keep one active step and one transcript card', async () => {
  const harness = await makeHarness();
  try {
    harness.learning.addConcept({ id: 'a', title: 'A', topic: 't' });
    harness.learning.addConcept({ id: 'b', title: 'B', topic: 't', planReason: 'review' });
    const [first, second] = await Promise.all([
      harness.study.studyAction(startAction('learn')),
      harness.study.studyAction(startAction('placement', { conceptId: 'b' })),
    ]);
    expect(requireStep(first).id).toBe(requireStep(second).id);
    expect(harness.store.get(SESSION)?.activeStepId).toBe(requireStep(first).id);
    expect(harness.store.transcript(SESSION).messages).toHaveLength(1);

    const other = requireStep(
      await harness.study.studyAction(startAction('learn', { sessionId: 'other-session' })),
    );
    expect(requireStep(await harness.study.getActiveStudyStep({})).id).toBe(other.id);
    expect(requireStep(await harness.study.getActiveStudyStep({ sessionId: SESSION })).id).toBe(
      requireStep(first).id,
    );
    expect(await harness.study.getActiveStudyStep({ sessionId: 'missing-session' })).toEqual({});

    const sharedOp = opId('shared');
    const [sharedFirst, sharedSecond] = await Promise.all([
      harness.study.studyAction(
        startAction('learn', { sessionId: 'shared-session', operationId: sharedOp }),
      ),
      harness.study.studyAction(
        startAction('learn', { sessionId: 'shared-session', operationId: sharedOp }),
      ),
    ]);
    expect(requireStep(sharedFirst).id).toBe(requireStep(sharedSecond).id);
    expect(harness.store.transcript('shared-session').messages).toHaveLength(1);
  } finally {
    harness.cleanup();
  }
});

test('concurrent confirmations record one outcome and refuse the conflicting rating', async () => {
  const harness = await makeHarness();
  try {
    const step = await discussingStep(harness);
    const gate = deferred();
    harness.learning.confirmGate = gate.promise;
    const first = harness.study.studyAction(confirmAction(step, 'correct'));
    const second = harness.study.studyAction(confirmAction(step, 'incorrect'));
    await Promise.resolve();
    gate.resolve();
    const winner = requireStep(await first);
    expect(winner).toMatchObject({ phase: 'completed', outcome: 'correct', syncId: 100 });
    await expect(second).rejects.toMatchObject({
      code: 'conflict',
      domainCode: 'learning.study_step_conflict',
    });
    expect(harness.learning.confirmCalls).toHaveLength(1);
    const transcript = harness.store.transcript(SESSION);
    const cards = studyCards(transcript.messages);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.step.outcome).toBe('correct');

    harness.learning.confirmGate = undefined;
    const retry = requireStep(await harness.study.studyAction(confirmAction(step, 'correct')));
    expect(retry).toMatchObject({ phase: 'completed', outcome: 'correct', syncId: 100 });
    expect(harness.learning.confirmCalls).toHaveLength(1);
  } finally {
    harness.cleanup();
  }
});

test('changing graph state refuses submission and confirmation while preserving the answer', async () => {
  const harness = await makeHarness();
  try {
    const step = await discussingStep(harness, 'Keep this draft');
    await expect(
      harness.study.studyAction(confirmAction(step, 'correct', { revision: step.revision - 1 })),
    ).rejects.toMatchObject({ code: 'conflict' });

    harness.learning.concepts.get('a')!.eligible = false;
    await expect(harness.study.studyAction(confirmAction(step, 'correct'))).rejects.toMatchObject({
      code: 'conflict',
      domainCode: 'learning.study_step_conflict',
    });
    expect(harness.learning.confirmCalls).toHaveLength(0);
    expect(harness.store.getStudyStep(step.id)).toMatchObject({
      phase: 'discussing',
      answer: 'Keep this draft',
    });

    harness.learning.concepts.get('a')!.eligible = true;
    harness.learning.concepts.get('a')!.version = 'v2:changed';
    await expect(harness.study.studyAction(confirmAction(step, 'correct'))).rejects.toMatchObject({
      code: 'conflict',
      domainCode: 'learning.concept_version_mismatch',
    });
    await expect(
      harness.study.studyAction(answerAction(step, 'Changed draft')),
    ).rejects.toMatchObject({
      code: 'conflict',
      domainCode: 'learning.concept_version_mismatch',
    });
    expect(harness.store.getStudyStep(step.id)?.answer).toBe('Keep this draft');

    harness.learning.concepts.delete('a');
    await expect(harness.study.studyAction(confirmAction(step, 'correct'))).rejects.toMatchObject({
      code: 'conflict',
      domainCode: 'learning.concept_missing',
    });

    harness.learning.addConcept({ id: 'a', title: 'A', topic: 'topic-a' });
    const recorded = { ...step, conceptVersion: harness.learning.studyConceptVersion('a')! };
    harness.learning.confirmOverride = () => ({
      status: 'rejected',
      error: new SyncDomainError({
        code: 'conflict',
        message: 'Temporary refusal',
        domainCode: 'learning.study_step_conflict',
      }),
    });
    await expect(
      harness.study.studyAction(confirmAction(recorded, 'correct')),
    ).rejects.toMatchObject({ code: 'conflict', domainCode: 'learning.study_step_conflict' });
    expect(harness.store.getStudyStep(step.id)).toMatchObject({
      phase: 'discussing',
      answer: 'Keep this draft',
    });
    expect(harness.store.getStudyStep(step.id)?.outcome).toBeUndefined();

    harness.learning.confirmOverride = undefined;
    const confirmed = requireStep(
      await harness.study.studyAction(confirmAction(recorded, 'correct')),
    );
    expect(confirmed).toMatchObject({ phase: 'completed', outcome: 'correct' });
  } finally {
    harness.cleanup();
  }
});

test('choice and multi-selection documents derive canonical answers and bind selections once', async () => {
  const harness = await makeHarness();
  try {
    const choiceDocument = documentWith('occ-choice', [
      { id: 'm1', kind: 'markdown', text: 'Which term grows more slowly?' },
      {
        id: 'q1',
        kind: 'choice',
        label: 'Choose one',
        options: [
          { id: 'opt-a', label: '$n$' },
          { id: 'opt-b', label: '$\\log n$' },
        ],
      },
      { id: 's1', kind: 'submit' },
    ]);
    const step = documentStep(harness, choiceDocument);

    await expect(
      harness.study.studyAction(selectionAction(step, ['missing-option'])),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(harness.study.studyAction(answerAction(step, '$\\log n$'))).rejects.toMatchObject({
      code: 'invalid_request',
    });
    await expect(
      harness.study.studyAction(selectionAction(step, ['opt-b'], { answer: 'not empty' })),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(harness.store.getStudyStep(step.id)).toMatchObject({
      phase: 'awaiting_answer',
      revision: 1,
    });

    const canonical = learningAnswer(choiceDocument, ['opt-b']);
    expect(canonical).toBe('2. $\\log n$');
    const answerOp = opId('choice-answer');
    const answered = requireStep(
      await harness.study.studyAction(selectionAction(step, ['opt-b'], { operationId: answerOp })),
    );
    expect(answered).toMatchObject({
      phase: 'discussing',
      revision: 2,
      answer: canonical,
      selection: ['opt-b'],
    });
    expect(harness.store.studyOperationBinding(SESSION, answerOp)).toBe(
      JSON.stringify(['answer', step.id, 1, canonical, null, null, ['opt-b']]),
    );
    expect(
      harness.study.validateTutorResponse({
        sessionId: SESSION,
        stepId: step.id,
        revision: answered.revision,
        operationId: answerOp,
        modelId: MODEL_ID,
      }),
    ).toMatchObject({ ok: false, code: 'conflict' });

    const eventCount = harness.events.length;
    const replayed = requireStep(
      await harness.study.studyAction(selectionAction(step, ['opt-b'], { operationId: answerOp })),
    );
    expect(replayed).toEqual(answered);
    expect(harness.events).toHaveLength(eventCount);
    await expect(
      harness.study.studyAction(selectionAction(step, ['opt-a'], { operationId: answerOp })),
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(
      harness.study.studyAction(selectionAction(answered, ['opt-a'])),
    ).rejects.toMatchObject({ code: 'conflict', domainCode: 'learning.study_step_conflict' });
    await expect(harness.study.studyAction(selectionAction(step, ['opt-b']))).rejects.toMatchObject(
      { code: 'conflict' },
    );
    expect(harness.store.getStudyStep(step.id)).toMatchObject({
      revision: 2,
      answer: canonical,
      selection: ['opt-b'],
    });

    const multiDocument = documentWith('occ-multi', [
      {
        id: 'm2',
        kind: 'multiChoice',
        label: 'Choose two',
        options: [
          { id: 'a', label: 'Alpha' },
          { id: 'b', label: 'Beta' },
          { id: 'c', label: 'Gamma' },
        ],
      },
      { id: 's2', kind: 'submit' },
    ]);
    const multiStep = documentStep(harness, multiDocument, {
      sessionId: 'multi-session',
      conceptId: 'multi-concept',
    });
    const multiAnswer = requireStep(
      await harness.study.studyAction(selectionAction(multiStep, ['c', 'a'])),
    );
    expect(multiAnswer.answer).toBe('1. Alpha\n3. Gamma');
    expect(multiAnswer.answer).toBe(learningAnswer(multiDocument, ['c', 'a']));
    expect(multiAnswer.selection).toEqual(['c', 'a']);
  } finally {
    harness.cleanup();
  }
});

test('ordering and matching require available widgets, with explicit non-paid manual fallback', async () => {
  let orderingAvailable = false;
  const requested: Array<{ modelId: string; document: LearningDocument }> = [];
  const harness = await makeHarness(undefined, undefined, (modelId, document) => {
    requested.push({ modelId, document });
    return !document.blocks.some((block) => block.kind === 'ordering') || orderingAvailable;
  });
  try {
    const orderingDocument = documentWith('occ-ordering', [
      {
        id: 'o1',
        kind: 'ordering',
        label: 'Order the steps',
        options: [
          { id: 'a', label: 'Parse' },
          { id: 'b', label: 'Lex' },
          { id: 'c', label: 'Evaluate' },
        ],
        widget: ORDERING_WIDGET,
      },
      { id: 's1', kind: 'submit' },
    ]);
    const step = documentStep(harness, orderingDocument);

    await expect(
      harness.study.studyAction(selectionAction(step, ['b', 'a', 'c'])),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(
      harness.study.studyAction(
        answerAction(step, 'Lex, parse, evaluate.', {
          reviewModelId: MODEL_ID,
        }),
      ),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(requested[0]).toEqual({ modelId: MODEL_ID, document: orderingDocument });
    expect(harness.store.getStudyStep(step.id)).toMatchObject({
      phase: 'awaiting_answer',
      revision: 1,
    });

    const manual = requireStep(
      await harness.study.studyAction(answerAction(step, 'Lex, parse, evaluate.')),
    );
    expect(manual).toMatchObject({
      phase: 'discussing',
      revision: 2,
      answer: 'Lex, parse, evaluate.',
    });
    expect(manual.selection).toBeUndefined();
    expect(
      requireStep(await harness.study.studyAction(confirmAction(manual, 'correct'))),
    ).toMatchObject({ phase: 'completed', outcome: 'correct' });

    orderingAvailable = true;
    const selectionDocument = documentWith('occ-ordering-select', [
      {
        id: 'o2',
        kind: 'ordering',
        label: 'Order the steps',
        options: [
          { id: 'a', label: 'Parse' },
          { id: 'b', label: 'Lex' },
          { id: 'c', label: 'Evaluate' },
        ],
        widget: ORDERING_WIDGET,
      },
      { id: 's2', kind: 'submit' },
    ]);
    const selectionStep = documentStep(harness, selectionDocument, {
      sessionId: 'ordering-selection',
      conceptId: 'ordering-select-concept',
    });
    const selected = requireStep(
      await harness.study.studyAction(selectionAction(selectionStep, ['b', 'a', 'c'])),
    );
    expect(selected.answer).toBe(learningAnswer(selectionDocument, ['b', 'a', 'c']));
    expect(selected.selection).toEqual(['b', 'a', 'c']);

    const boundOp = opId('selection-review');
    const canonical = learningAnswer(selectionDocument, ['b', 'a', 'c'])!;
    const boundStep = documentStep(harness, selectionDocument, {
      sessionId: 'selection-review',
      conceptId: 'selection-review-concept',
    });
    harness.studyStore.saveStudyStep(
      {
        ...boundStep,
        phase: 'discussing',
        revision: 2,
        answer: canonical,
        selection: ['b', 'a', 'c'],
      },
      boundOp,
      undefined,
      JSON.stringify(['answer', boundStep.id, 1, canonical, null, MODEL_ID, ['b', 'a', 'c']]),
    );
    expect(
      harness.study.validateTutorResponse({
        sessionId: 'selection-review',
        stepId: boundStep.id,
        revision: 2,
        operationId: boundOp,
        modelId: MODEL_ID,
      }),
    ).toMatchObject({ ok: true });

    const matchingDocument = documentWith('occ-matching', [
      {
        id: 'm1',
        kind: 'matching',
        label: 'Match each term',
        options: [
          { id: 'l1', label: 'Promise' },
          { id: 'l2', label: 'Closure' },
        ],
        targets: [
          { id: 'r1', label: 'Async result' },
          { id: 'r2', label: 'Captured scope' },
        ],
        widget: MATCHING_WIDGET,
      },
      { id: 's3', kind: 'submit' },
    ]);
    const matchingStep = documentStep(harness, matchingDocument, {
      sessionId: 'matching-session',
      conceptId: 'matching-concept',
    });
    const matched = requireStep(
      await harness.study.studyAction(selectionAction(matchingStep, ['r2', 'r1'])),
    );
    expect(matched.answer).toBe(learningAnswer(matchingDocument, ['r2', 'r1']));
    expect(matched.selection).toEqual(['r2', 'r1']);
  } finally {
    harness.cleanup();
  }
});

test('manual resolution works for specialist documents when widgets are available', async () => {
  const harness = await makeHarness(
    undefined,
    () => true,
    () => true,
  );
  try {
    const orderingDocument = documentWith('occ-ordering-available', [
      {
        id: 'o1',
        kind: 'ordering',
        label: 'Order the steps',
        options: [
          { id: 'a', label: 'Parse' },
          { id: 'b', label: 'Lex' },
          { id: 'c', label: 'Evaluate' },
        ],
        widget: ORDERING_WIDGET,
      },
      { id: 's1', kind: 'submit' },
    ]);
    const paidStep = documentStep(harness, orderingDocument, {
      sessionId: 'paid-selection-session',
      conceptId: 'paid-selection-concept',
    });
    await expect(
      harness.study.studyAction(answerAction(paidStep, 'Manual text', { reviewModelId: MODEL_ID })),
    ).rejects.toMatchObject({ code: 'invalid_request' });

    const canonical = learningAnswer(orderingDocument, ['b', 'a', 'c']);
    const paidOp = opId('paid-selection');
    const paid = requireStep(
      await harness.study.studyAction(
        selectionAction(paidStep, ['b', 'a', 'c'], {
          operationId: paidOp,
          reviewModelId: MODEL_ID,
        }),
      ),
    );
    expect(paid).toMatchObject({
      phase: 'discussing',
      revision: 2,
      answer: canonical,
      selection: ['b', 'a', 'c'],
    });
    expect(harness.store.studyOperationBinding('paid-selection-session', paidOp)).toBe(
      JSON.stringify(['answer', paidStep.id, 1, canonical, null, MODEL_ID, ['b', 'a', 'c']]),
    );
    expect(
      harness.study.validateTutorResponse({
        sessionId: 'paid-selection-session',
        stepId: paidStep.id,
        revision: paid.revision,
        operationId: paidOp,
        modelId: MODEL_ID,
      }),
    ).toMatchObject({ ok: true });

    const manualStep = documentStep(
      harness,
      { ...orderingDocument, occurrenceId: 'occ-ordering-manual' },
      { sessionId: 'manual-window-session', conceptId: 'manual-window-concept' },
    );
    const manual = requireStep(
      await harness.study.studyAction(answerAction(manualStep, 'Lex, parse, evaluate.')),
    );
    expect(manual).toMatchObject({
      phase: 'discussing',
      revision: 2,
      answer: 'Lex, parse, evaluate.',
    });
    expect(manual.selection).toBeUndefined();
    expect(
      requireStep(await harness.study.studyAction(confirmAction(manual, 'correct'))),
    ).toMatchObject({ phase: 'completed', outcome: 'correct' });

    const choiceDocument = documentWith('occ-choice-only', [
      {
        id: 'q1',
        kind: 'choice',
        label: 'Choose one',
        options: [
          { id: 'x', label: 'One' },
          { id: 'y', label: 'Two' },
        ],
      },
      { id: 's2', kind: 'submit' },
    ]);
    const choiceStep = documentStep(harness, choiceDocument, {
      sessionId: 'choice-only-session',
      conceptId: 'choice-only-concept',
    });
    await expect(harness.study.studyAction(answerAction(choiceStep, 'One'))).rejects.toMatchObject({
      code: 'invalid_request',
    });

    const traceChoiceDocument = documentWith('occ-trace-choice-available', [
      {
        id: 'c1',
        kind: 'codeTrace',
        label: 'Trace the callbacks',
        text: 'Promise.resolve().then(() => log(2));',
        widget: CODE_TRACE_WIDGET,
      },
      {
        id: 'q2',
        kind: 'choice',
        label: 'Which runs first?',
        options: [
          { id: 'o1', label: 'Then callback' },
          { id: 'o2', label: 'Timeout callback' },
        ],
      },
      { id: 's3', kind: 'submit' },
    ]);
    const traceChoiceStep = documentStep(harness, traceChoiceDocument, {
      sessionId: 'trace-choice-available-session',
      conceptId: 'trace-choice-available-concept',
    });
    const traceChoice = requireStep(
      await harness.study.studyAction(answerAction(traceChoiceStep, 'Then callback')),
    );
    expect(traceChoice.answer).toBe('Then callback');

    const traceInputDocument = documentWith('occ-trace-input-available', [
      {
        id: 'c2',
        kind: 'codeTrace',
        label: 'Trace the callbacks',
        text: 'Promise.resolve().then(() => log(2));',
        widget: CODE_TRACE_WIDGET,
      },
      { id: 'i1', kind: 'input', label: 'First logged value' },
      { id: 's4', kind: 'submit' },
    ]);
    const traceInputStep = documentStep(harness, traceInputDocument, {
      sessionId: 'trace-input-available-session',
      conceptId: 'trace-input-available-concept',
    });
    await expect(
      harness.study.studyAction(answerAction(traceInputStep, 'x'.repeat(257))),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    const shortInput = requireStep(
      await harness.study.studyAction(answerAction(traceInputStep, 'x'.repeat(256))),
    );
    expect(shortInput.answer).toHaveLength(256);
  } finally {
    harness.cleanup();
  }
});

test('losing a specialist widget after reviewed selection blocks response validation but not confirmation', async () => {
  let available = true;
  const harness = await makeHarness(
    undefined,
    () => true,
    () => available,
  );
  try {
    const orderingDocument = documentWith('occ-ordering-revoked', [
      {
        id: 'o1',
        kind: 'ordering',
        label: 'Order the steps',
        options: [
          { id: 'a', label: 'Parse' },
          { id: 'b', label: 'Lex' },
          { id: 'c', label: 'Evaluate' },
        ],
        widget: ORDERING_WIDGET,
      },
      { id: 's1', kind: 'submit' },
    ]);
    const step = documentStep(harness, orderingDocument);
    const operationId = opId('revoked-selection-review');
    const answered = requireStep(
      await harness.study.studyAction(
        selectionAction(step, ['b', 'a', 'c'], {
          operationId,
          reviewModelId: MODEL_ID,
        }),
      ),
    );
    expect(
      harness.study.validateTutorResponse({
        sessionId: SESSION,
        stepId: step.id,
        revision: answered.revision,
        operationId,
        modelId: MODEL_ID,
      }),
    ).toMatchObject({ ok: true });

    available = false;
    expect(
      harness.study.validateTutorResponse({
        sessionId: SESSION,
        stepId: step.id,
        revision: answered.revision,
        operationId,
        modelId: MODEL_ID,
      }),
    ).toMatchObject({
      ok: false,
      code: 'conflict',
      domainCode: 'learning.study_step_conflict',
    });

    const confirmed = requireStep(
      await harness.study.studyAction(confirmAction(answered, 'correct')),
    );
    expect(confirmed).toMatchObject({ phase: 'completed', outcome: 'correct' });
  } finally {
    harness.cleanup();
  }
});

test('widgetsAllowed receives the document once per specialist interaction', async () => {
  const calls: Array<{ modelId: string; document: LearningDocument }> = [];
  const harness = await makeHarness(
    undefined,
    () => true,
    (modelId, document) => {
      calls.push({ modelId, document });
      return true;
    },
  );
  try {
    const specialistDocument = documentWith('occ-specialist-once', [
      {
        id: 'c1',
        kind: 'codeTrace',
        label: 'Trace the callbacks',
        text: 'Promise.resolve().then(() => log(2));',
        widget: CODE_TRACE_WIDGET,
      },
      {
        id: 'o1',
        kind: 'ordering',
        label: 'Order the steps',
        options: [
          { id: 'a', label: 'Parse' },
          { id: 'b', label: 'Lex' },
        ],
        widget: ORDERING_WIDGET,
      },
      { id: 's1', kind: 'submit' },
    ]);
    const specialistStep = documentStep(harness, specialistDocument);
    const answered = requireStep(
      await harness.study.studyAction(selectionAction(specialistStep, ['b', 'a'])),
    );
    expect(answered.selection).toEqual(['b', 'a']);
    expect(calls).toEqual([{ modelId: MODEL_ID, document: specialistDocument }]);

    const choiceDocument = documentWith('occ-basic-choice-callback', [
      {
        id: 'q1',
        kind: 'choice',
        label: 'Choose one',
        options: [
          { id: 'x', label: 'One' },
          { id: 'y', label: 'Two' },
        ],
      },
      { id: 's2', kind: 'submit' },
    ]);
    const choiceStep = documentStep(harness, choiceDocument, {
      sessionId: 'basic-choice-callback-session',
      conceptId: 'basic-choice-callback-concept',
    });
    await harness.study.studyAction(selectionAction(choiceStep, ['x']));
    expect(calls).toHaveLength(1);
  } finally {
    harness.cleanup();
  }
});

test('widget availability gates paid text with codeTrace while manual answers can continue', async () => {
  let available = false;
  const requested: LearningDocument[] = [];
  const harness = await makeHarness(
    undefined,
    () => true,
    (_modelId, document) => {
      requested.push(document);
      return available;
    },
  );
  try {
    const traceAnswerDocument = documentWith('occ-trace-answer', [
      {
        id: 'c1',
        kind: 'codeTrace',
        label: 'Trace the callbacks',
        text: 'setTimeout(() => log(1)); Promise.resolve().then(() => log(2));',
        widget: CODE_TRACE_WIDGET,
      },
      { id: 'a1', kind: 'answer', label: 'Explain the order' },
      { id: 's1', kind: 'submit' },
    ]);
    const traceStep = documentStep(harness, traceAnswerDocument);
    await expect(
      harness.study.studyAction(
        answerAction(traceStep, 'Then, microtask.', { reviewModelId: MODEL_ID }),
      ),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(requested.at(-1)).toEqual(traceAnswerDocument);
    expect(harness.store.getStudyStep(traceStep.id)).toMatchObject({
      phase: 'awaiting_answer',
      revision: 1,
    });

    const manual = requireStep(
      await harness.study.studyAction(answerAction(traceStep, 'Then, microtask.')),
    );
    expect(manual).toMatchObject({
      phase: 'discussing',
      revision: 2,
      answer: 'Then, microtask.',
    });
    expect(
      requireStep(await harness.study.studyAction(confirmAction(manual, 'correct'))),
    ).toMatchObject({ phase: 'completed', outcome: 'correct' });

    const traceInputDocument = documentWith('occ-trace-input', [
      {
        id: 'c2',
        kind: 'codeTrace',
        label: 'Trace the callbacks',
        text: 'Promise.resolve().then(() => log(2));',
        widget: CODE_TRACE_WIDGET,
      },
      { id: 'i1', kind: 'input', label: 'First logged value' },
      { id: 's2', kind: 'submit' },
    ]);
    const inputStep = documentStep(harness, traceInputDocument, {
      sessionId: 'trace-input-session',
      conceptId: 'trace-input-concept',
    });
    const saved = requireStep(await harness.study.studyAction(answerAction(inputStep, '2')));
    expect(requireStep(await harness.study.studyAction(stepAction('skip', saved)))).toMatchObject({
      phase: 'skipped',
    });

    const traceChoiceDocument = documentWith('occ-trace-choice', [
      {
        id: 'c3',
        kind: 'codeTrace',
        label: 'Trace the callbacks',
        text: 'Promise.resolve().then(() => log(2));',
        widget: CODE_TRACE_WIDGET,
      },
      {
        id: 'q1',
        kind: 'choice',
        label: 'Which runs first?',
        options: [
          { id: 'o1', label: 'Then callback' },
          { id: 'o2', label: 'Timeout callback' },
        ],
      },
      { id: 's3', kind: 'submit' },
    ]);
    const choiceStep = documentStep(harness, traceChoiceDocument, {
      sessionId: 'trace-choice-session',
      conceptId: 'trace-choice-concept',
    });
    await expect(
      harness.study.studyAction(selectionAction(choiceStep, ['o1'])),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    const fallback = requireStep(
      await harness.study.studyAction(answerAction(choiceStep, 'Then callback')),
    );
    expect(fallback.answer).toBe('Then callback');

    available = true;
    const reviewedDocument = documentWith('occ-trace-review', [
      {
        id: 'c4',
        kind: 'codeTrace',
        label: 'Trace the callbacks',
        text: 'Promise.resolve().then(() => log(2));',
        widget: CODE_TRACE_WIDGET,
      },
      { id: 'a2', kind: 'answer', label: 'Explain the order' },
      { id: 's4', kind: 'submit' },
    ]);
    const reviewedStep = documentStep(harness, reviewedDocument, {
      sessionId: 'trace-review-session',
      conceptId: 'trace-review-concept',
    });
    const reviewOp = opId('trace-review');
    const reviewed = requireStep(
      await harness.study.studyAction(
        answerAction(reviewedStep, 'Microtask first.', {
          operationId: reviewOp,
          reviewModelId: MODEL_ID,
        }),
      ),
    );
    expect(reviewed.answer).toBe('Microtask first.');
    expect(harness.store.studyOperationBinding('trace-review-session', reviewOp)).toBe(
      JSON.stringify(['answer', reviewedStep.id, 1, 'Microtask first.', null, MODEL_ID]),
    );
    expect(
      harness.study.validateTutorResponse({
        sessionId: 'trace-review-session',
        stepId: reviewedStep.id,
        revision: reviewed.revision,
        operationId: reviewOp,
        modelId: MODEL_ID,
      }),
    ).toMatchObject({ ok: true });
  } finally {
    harness.cleanup();
  }
});

test('input documents enforce the short input limit', async () => {
  const harness = await makeHarness();
  try {
    const inputDocument = documentWith('occ-input', [
      { id: 'm1', kind: 'markdown', text: 'Name the term.' },
      { id: 'i1', kind: 'input', label: 'Your answer' },
      { id: 's1', kind: 'submit' },
    ]);
    const step = documentStep(harness, inputDocument);
    await expect(
      harness.study.studyAction(answerAction(step, 'x'.repeat(257))),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(harness.store.getStudyStep(step.id)).toMatchObject({
      phase: 'awaiting_answer',
      revision: 1,
    });
    const answered = requireStep(
      await harness.study.studyAction(answerAction(step, 'x'.repeat(256))),
    );
    expect(answered.answer).toHaveLength(256);
  } finally {
    harness.cleanup();
  }
});

test('generated reveal requires a reveal block and stale reveal state grants no more', async () => {
  const harness = await makeHarness();
  try {
    const noRevealDocument = documentWith('occ-no-reveal', [
      {
        id: 'q1',
        kind: 'choice',
        label: 'Choose one',
        options: [
          { id: 'a', label: 'One' },
          { id: 'b', label: 'Two' },
        ],
      },
      { id: 's1', kind: 'submit' },
    ]);
    const step = documentStep(harness, noRevealDocument);
    await expect(harness.study.studyAction(stepAction('reveal', step))).rejects.toMatchObject({
      code: 'invalid_request',
    });
    expect(harness.store.getStudyStep(step.id)).toMatchObject({
      revealed: false,
      revision: 1,
    });

    const stale = documentStep(harness, noRevealDocument, {
      sessionId: 'stale-reveal-session',
      conceptId: 'stale-reveal-concept',
    });
    const revealedStep = harness.studyStore.saveStudyStep(
      { ...stale, revealed: true, revision: 2 },
      opId('stale-reveal'),
      undefined,
      'tutor:stale-reveal',
    ).message.step;
    await expect(
      harness.study.studyAction(stepAction('reveal', revealedStep)),
    ).rejects.toMatchObject({ code: 'invalid_request' });

    const revealDocument = documentWith('occ-reveal', [
      { id: 'r1', kind: 'reveal' },
      {
        id: 'q2',
        kind: 'choice',
        label: 'Choose one',
        options: [
          { id: 'c', label: 'One' },
          { id: 'd', label: 'Two' },
        ],
      },
      { id: 's2', kind: 'submit' },
    ]);
    harness.learning.addConcept({
      id: 'reveal-concept',
      title: 'Reveal concept',
      topic: 'topic-doc',
      description: 'The explicit reference.',
    });
    const revealStep = documentStep(harness, revealDocument, {
      sessionId: 'reveal-session',
      conceptId: 'reveal-concept',
    });
    const revealed = requireStep(await harness.study.studyAction(stepAction('reveal', revealStep)));
    expect(revealed).toMatchObject({
      revealed: true,
      revision: 2,
      reference: 'The explicit reference.',
    });
  } finally {
    harness.cleanup();
  }
});

test('legacy manual steps still reject selections and allow text answers', async () => {
  const harness = await makeHarness();
  try {
    harness.learning.addConcept({ id: 'legacy', title: 'Legacy', topic: 'legacy' });
    const started = requireStep(
      await harness.study.studyAction(startAction('learn', { conceptId: 'legacy' })),
    );
    const begun = requireStep(await harness.study.studyAction(stepAction('begin', started)));
    await expect(harness.study.studyAction(selectionAction(begun, ['a']))).rejects.toMatchObject({
      code: 'invalid_request',
    });
    const legacyOp = opId('legacy-answer');
    const discussed = requireStep(
      await harness.study.studyAction(
        answerAction(begun, 'Legacy text answer', { operationId: legacyOp }),
      ),
    );
    expect(discussed.answer).toBe('Legacy text answer');
    expect(discussed.selection).toBeUndefined();
    expect(harness.store.studyOperationBinding(SESSION, legacyOp)).toBe(
      JSON.stringify(['answer', begun.id, begun.revision, 'Legacy text answer', null]),
    );
  } finally {
    harness.cleanup();
  }
});

test('oversized answers are rejected by the schema before storing', async () => {
  const harness = await makeHarness();
  try {
    harness.learning.addConcept({ id: 'a', title: 'A', topic: 't' });
    const started = requireStep(await harness.study.studyAction(startAction('learn')));
    const begun = requireStep(await harness.study.studyAction(stepAction('begin', started)));
    await expect(
      harness.study.studyAction(
        answerAction(begun, 'x'.repeat(LEARNING_SELF_EXPLANATION_MAX_LENGTH + 1)),
      ),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(harness.store.getStudyStep(started.id)).toMatchObject({
      phase: 'awaiting_answer',
      revision: 2,
    });
  } finally {
    harness.cleanup();
  }
});

test('failed confirmation projection is reconciled once, publishes, and guards fork/delete', async () => {
  const harness = await makeHarness();
  try {
    const step = await discussingStep(harness);
    vi.spyOn(harness.studyStore, 'saveStudyStep').mockImplementationOnce(() => {
      throw new ChatStoreError('internal', 'simulated projection failure');
    });
    await expect(harness.study.studyAction(confirmAction(step, 'correct'))).rejects.toMatchObject({
      code: 'llm_unavailable',
      retryable: true,
    });
    expect(harness.store.getStudyStep(step.id)).toMatchObject({
      phase: 'discussing',
      answer: 'A useful explanation',
    });
    expect(harness.study.hasPendingProjection(SESSION)).toBe(true);
    expect(harness.errors).toHaveLength(1);

    expect(() => harness.chat.fork({ sessionId: SESSION, messageId: step.id })).toThrowError(
      expect.objectContaining({ code: 'conflict' }),
    );
    expect(() => harness.chat.delete(SESSION)).toThrowError(
      expect.objectContaining({ code: 'conflict' }),
    );
    expect(() => harness.chat.update({ sessionId: SESSION, modelId: MODEL_ID })).toThrowError(
      expect.objectContaining({ code: 'conflict' }),
    );

    const transcript = harness.chat.transcript(SESSION);
    expect(transcript.activeStep).toBeUndefined();
    expect(transcript.messages).toHaveLength(1);
    expect(studyCards(transcript.messages)[0]?.step).toMatchObject({
      phase: 'completed',
      outcome: 'correct',
      syncId: 100,
    });
    expect(harness.study.hasPendingProjection(SESSION)).toBe(false);
    const repaired: Array<Extract<ChatTranscriptEvent, { kind: 'study' }>> = [];
    for (const entry of harness.events) {
      if (entry.transcript?.kind === 'study') repaired.push(entry.transcript);
    }
    expect(repaired.at(-1)?.message.step).toMatchObject({
      phase: 'completed',
      syncId: 100,
    });
    expect(harness.learning.confirmCalls).toHaveLength(1);

    const retry = requireStep(await harness.study.studyAction(confirmAction(step, 'correct')));
    expect(retry).toMatchObject({ phase: 'completed', outcome: 'correct', syncId: 100 });
    expect(harness.learning.confirmCalls).toHaveLength(1);
    expect(() => harness.chat.fork({ sessionId: SESSION, messageId: step.id })).not.toThrow();
    expect(harness.chat.delete(SESSION)).toEqual({ sessionId: SESSION });
  } finally {
    harness.cleanup();
  }
});

test('publication failure does not reject or duplicate a durable confirmation', async () => {
  const harness = await makeHarness();
  try {
    const step = await discussingStep(harness);
    const reporter = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    harness.chat.subscribe(() => {
      throw new Error('broken subscriber');
    });
    const confirmation = confirmAction(step, 'correct');
    const confirmed = requireStep(await harness.study.studyAction(confirmation));
    expect(confirmed).toMatchObject({ phase: 'completed', outcome: 'correct', syncId: 100 });
    reporter.mockRestore();
    const transcript = harness.chat.transcript(SESSION);
    expect(transcript.messages).toHaveLength(1);
    expect(studyCards(transcript.messages)[0]?.step).toMatchObject({
      phase: 'completed',
      outcome: 'correct',
      syncId: 100,
    });
    const retry = requireStep(await harness.study.studyAction(confirmation));
    expect(retry.syncId).toBe(100);
    expect(harness.learning.confirmCalls).toHaveLength(1);
  } finally {
    harness.cleanup();
  }
});

test('transient publication failure does not permanently drop chat sync updates', async () => {
  const harness = await makeHarness();
  try {
    const step = await discussingStep(harness);
    const chatSync = createChatSync(harness.chat, harness.sequencer);
    const frames: ChatTranscriptEvent[] = [];
    let failures = 1;
    chatSync.transcript.subscribe({ sessionId: SESSION }, () => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('transient delivery failure');
      }
    });
    const unsubscribe = chatSync.transcript.subscribe({ sessionId: SESSION }, (frame) => {
      frames.push(frame.event);
    });
    const reporter = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const revealed = requireStep(await harness.study.studyAction(stepAction('reveal', step)));
    expect(failures).toBe(0);
    expect(frames).toHaveLength(0);
    const revised = requireStep(
      await harness.study.studyAction(answerAction(revealed, 'After failed delivery')),
    );
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({
      kind: 'study',
      message: { step: { answer: 'After failed delivery', revision: revised.revision } },
    });
    await harness.study.studyAction(stepAction('skip', revised));
    expect(frames).toHaveLength(2);
    expect(frames[1]).toMatchObject({ kind: 'study', message: { step: { phase: 'skipped' } } });
    reporter.mockRestore();
    unsubscribe();
    chatSync.detach();
  } finally {
    harness.cleanup();
  }
});

test('startup reconciliation repairs a receipt without appending or republishing', async () => {
  const harness = await makeHarness();
  try {
    const step = await discussingStep(harness);
    vi.spyOn(harness.studyStore, 'saveStudyStep').mockImplementationOnce(() => {
      throw new ChatStoreError('internal', 'simulated crash');
    });
    await expect(harness.study.studyAction(confirmAction(step, 'correct'))).rejects.toMatchObject({
      code: 'llm_unavailable',
    });
    const before = harness.store.transcript(SESSION);
    expect(before.messages).toHaveLength(1);
    expect(before.activeStep?.phase).toBe('discussing');

    const eventCount = harness.events.length;
    const restarted = new StudyService({
      store: harness.studyStore,
      learning: harness.learning,
      chat: {
        withStudyLock: (sessionId, task) => harness.chat.withStudyLock(sessionId, task),
        publishStudy: () => undefined,
      },
      reportError: (error) => harness.errors.push(error),
    });
    restarted.reconcileUnresolved();
    const after = harness.store.transcript(SESSION);
    expect(after.messages).toHaveLength(1);
    expect(after.activeStep).toBeUndefined();
    expect(studyCards(after.messages)[0]?.step).toMatchObject({
      phase: 'completed',
      outcome: 'correct',
      syncId: 100,
      revision: step.revision + 1,
    });
    expect(harness.events).toHaveLength(eventCount);
    expect(harness.learning.confirmCalls).toHaveLength(1);
    expect(harness.store.get(SESSION)?.activeStepId).toBeUndefined();
  } finally {
    harness.cleanup();
  }
});

test('study locking serializes transitions and blocks fork, delete, update and turn admission', async () => {
  const harness = await makeHarness();
  try {
    const step = await discussingStep(harness);
    const gate = deferred();
    harness.learning.confirmGate = gate.promise;
    const pending = harness.study.studyAction(confirmAction(step, 'correct'));
    await Promise.resolve();

    expect(() => harness.chat.fork({ sessionId: SESSION, messageId: step.id })).toThrowError(
      expect.objectContaining({ code: 'conflict' }),
    );
    expect(() => harness.chat.delete(SESSION)).toThrowError(
      expect.objectContaining({ code: 'conflict' }),
    );
    expect(() => harness.chat.update({ sessionId: SESSION, modelId: MODEL_ID })).toThrowError(
      expect.objectContaining({ code: 'conflict' }),
    );
    expect(() => harness.chat.reserve(chatTurn(1, false))).toThrowError(
      expect.objectContaining({ code: 'conflict' }),
    );

    const queued = harness.study.studyAction(answerAction(step, 'Queued revision'));
    gate.resolve();
    const confirmed = requireStep(await pending);
    expect(confirmed.phase).toBe('completed');
    await expect(queued).rejects.toMatchObject({ code: 'conflict' });
    expect(harness.learning.confirmCalls).toHaveLength(1);
  } finally {
    harness.cleanup();
  }
});

test('turn holds block study actions and read-only fork steps refuse transitions', async () => {
  const harness = await makeHarness();
  try {
    const step = await discussingStep(harness);
    harness.chat.reserve(chatTurn(1, false));
    try {
      await expect(
        harness.study.studyAction(answerAction(step, 'Updated while busy')),
      ).rejects.toMatchObject({ code: 'conflict' });
    } finally {
      harness.chat.release(SESSION);
    }

    const branch = harness.chat.fork({ sessionId: SESSION, messageId: step.id });
    const forkTranscript = harness.chat.transcript(branch.id);
    const forkStep = studyCards(forkTranscript.messages)[0]?.step;
    expect(forkStep).toMatchObject({ readOnly: true, phase: 'discussing' });
    expect(forkTranscript.activeStep).toBeUndefined();
    expect(() => harness.chat.fork({ sessionId: branch.id, messageId: step.id })).toThrowError(
      expect.objectContaining({ code: 'not_found' }),
    );
    await expect(
      harness.study.studyAction({
        kind: 'answer',
        sessionId: branch.id,
        operationId: opId('fork-answer'),
        stepId: forkStep!.id,
        revision: forkStep!.revision,
        answer: 'Cannot submit on a fork',
      } satisfies StudyAction),
    ).rejects.toMatchObject({ code: 'conflict' });
  } finally {
    harness.cleanup();
  }
});

test('paged transcripts keep activeStep beyond the latest page and study events recover gaps', async () => {
  const harness = await makeHarness();
  try {
    const step = await discussingStep(harness);
    const beforeCommit = harness.events.length;
    harness.chat.commitTerminal(terminalTask('task-1'), chatTurn(1, false));
    expect(harness.events.length).toBeGreaterThan(beforeCommit);
    const append = harness.events
      .map((entry) => entry.transcript)
      .find(
        (event): event is Extract<ChatTranscriptEvent, { kind: 'append' }> =>
          event?.kind === 'append',
      );
    expect(append?.messages.map((message) => message.role)).toEqual(['learner', 'assistant']);

    const answered = requireStep(
      await harness.study.studyAction(answerAction(step, 'Updated after chat')),
    );
    const full = harness.chat.transcript(SESSION);
    expect(full.messages.map((message) => [message.seq, message.role])).toEqual([
      [1, 'study'],
      [2, 'learner'],
      [3, 'assistant'],
    ]);
    expect(studyCards(full.messages)[0]?.step).toMatchObject({
      answer: 'Updated after chat',
      revision: answered.revision,
    });
    expect(full.activeStep?.id).toBe(step.id);
    expect(harness.store.history(SESSION).map((message) => message.content)).toEqual([
      'Question task-1',
      'Answer task-1',
    ]);

    const tail = harness.chat.transcript(SESSION, { direction: 'tail', limit: 1 });
    expect(tail.messages.map((message) => message.seq)).toEqual([3]);
    expect(tail.hasOlder).toBe(true);
    expect(tail.activeStep?.id).toBe(step.id);
    expect(ChatTranscriptSnapshotSchema.parse(tail)).toBeTruthy();

    const chatSync = createChatSync(harness.chat, harness.sequencer);
    const frames: Array<{ syncId: number; event: ChatTranscriptEvent }> = [];
    const unsubscribe = chatSync.transcript.subscribe({ sessionId: SESSION }, (frame) =>
      frames.push({ syncId: frame.syncId, event: frame.event }),
    );
    const changed = requireStep(await harness.study.studyAction(stepAction('reveal', answered)));
    expect(changed.revealed).toBe(true);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.event).toMatchObject({
      kind: 'study',
      session: { id: SESSION, activeStepId: step.id },
      message: { role: 'study', step: { revealed: true } },
    });

    const initial = await chatSync.transcript.read({ sessionId: SESSION }, undefined, {
      direction: 'tail',
      limit: 2,
    });
    expect(initial.mode).toBe('snapshot');
    if (initial.mode !== 'snapshot') throw new Error('Expected a snapshot');
    expect(initial.reason).toBe('no_cursor');
    expect(initial.startSyncId).toBe(2);
    const recovered = await chatSync.transcript.read(
      { sessionId: SESSION },
      { epoch: initial.epoch, afterSyncId: initial.headSyncId - 1 },
      undefined,
    );
    expect(recovered.mode).toBe('snapshot');
    if (recovered.mode !== 'snapshot') throw new Error('Expected a snapshot');
    expect(recovered.reason).toBe('cursor_expired');
    expect(recovered.snapshot).toMatchObject({
      activeStep: { id: step.id, revealed: true },
    });
    unsubscribe();
    chatSync.detach();
  } finally {
    harness.cleanup();
  }
});

test('submitted study answers are redacted before SQLite, operation binding and journal attempt', async () => {
  const token = 'runtime-secret-token';
  const redactText = (text: string): string => text.split(token).join('[redacted]');
  const harness = await makeHarness(redactText);
  try {
    harness.learning.addConcept({ id: 'a', title: 'A', topic: 't' });
    const started = requireStep(await harness.study.studyAction(startAction('learn')));
    const begun = requireStep(await harness.study.studyAction(stepAction('begin', started)));
    const answerOp = opId('redacted-answer');
    const answered = requireStep(
      await harness.study.studyAction(
        answerAction(begun, `contains ${token} and more`, { operationId: answerOp }),
      ),
    );
    expect(answered.answer).toBe('contains [redacted] and more');
    expect(JSON.stringify(harness.store.transcript(SESSION))).not.toContain(token);
    const binding = harness.store.studyOperationBinding(SESSION, answerOp);
    expect(binding).toBeDefined();
    expect(binding).not.toContain(token);
    const confirmed = requireStep(
      await harness.study.studyAction(confirmAction(answered, 'correct')),
    );
    expect(confirmed.phase).toBe('completed');
    expect(harness.learning.confirmCalls[0]?.attempt.selfExplanation).toBe(
      'contains [redacted] and more',
    );
    expect(JSON.stringify(harness.learning.confirmCalls)).not.toContain(token);
  } finally {
    harness.cleanup();
  }
});

test('tutor preview selects the plan leader, alternatives and diagnostics ready to answer without writing', async () => {
  const harness = await makeHarness();
  try {
    const tutorRequest = { messageId: 'assistant-1', callId: 'call-1', modelId: MODEL_ID };
    expect(harness.study.prepareTutorNewStep(SESSION, { prompt: 'Ask?', tutorRequest })).toEqual({
      kind: 'empty',
      empty: 'no_concepts',
    });
    harness.learning.addConcept({ id: 'new', title: 'New concept', topic: 'a', planReason: 'new' });
    harness.learning.addConcept({
      id: 'review',
      title: 'Review concept',
      topic: 'b',
      planReason: 'review',
      mastery: 'learning',
    });

    const leader = harness.study.prepareTutorNewStep(SESSION, {
      prompt: 'Why is the leader first?',
      tutorRequest,
    });
    expect(leader).toMatchObject({
      kind: 'step',
      step: {
        conceptId: 'new',
        mode: 'recall',
        reason: 'new',
        phase: 'awaiting_answer',
        revision: 1,
        prompt: 'Why is the leader first?',
        tutorRequest,
      },
    });
    if (leader.kind !== 'step') throw new Error('Expected step');
    expect(harness.study.revalidateTutorNewStep(leader.step)).toBe(true);

    const alternative = harness.study.prepareTutorNewStep(SESSION, {
      conceptId: 'review',
      prompt: 'Recall the review item.',
      tutorRequest,
    });
    expect(alternative).toMatchObject({
      kind: 'step',
      step: {
        conceptId: 'review',
        mode: 'recall',
        reason: 'review',
        phase: 'awaiting_answer',
        revision: 1,
      },
    });
    if (alternative.kind !== 'step') throw new Error('Expected step');
    expect(harness.study.revalidateTutorNewStep(alternative.step)).toBe(true);

    const diagnostic = harness.study.prepareTutorNewStep(SESSION, {
      conceptId: 'review',
      diagnostic: true,
      prompt: 'Explain what you know about review.',
      tutorRequest,
    });
    expect(diagnostic).toMatchObject({
      kind: 'step',
      step: {
        conceptId: 'review',
        mode: 'diagnostic',
        reason: 'diagnostic',
        phase: 'awaiting_answer',
        revision: 1,
      },
    });
    if (diagnostic.kind !== 'step') throw new Error('Expected step');
    expect(harness.study.revalidateTutorNewStep(diagnostic.step)).toBe(true);

    expect(
      harness.study.prepareTutorNewStep(SESSION, {
        conceptId: 'missing',
        prompt: 'Never substitute.',
        tutorRequest,
      }),
    ).toEqual({ kind: 'invalid', message: 'The requested concept is not eligible for study.' });
    expect(
      harness.study.prepareTutorNewStep(SESSION, {
        conceptId: 'missing',
        diagnostic: true,
        prompt: 'Never substitute.',
        tutorRequest,
      }),
    ).toEqual({ kind: 'invalid', message: 'The requested concept is not available.' });

    expect(harness.study.revalidateTutorNewStep({ ...leader.step, conceptVersion: 'stale' })).toBe(
      false,
    );
    expect(harness.study.revalidateTutorNewStep({ ...leader.step, phase: 'explaining' })).toBe(
      false,
    );
    expect(harness.study.revalidateTutorNewStep({ ...leader.step, tutorRequest: undefined })).toBe(
      false,
    );
    expect(harness.store.list().sessions).toEqual([]);
  } finally {
    harness.cleanup();
  }
});

test('tutor questions answer directly, keep the request through revisions and validate paid feedback', async () => {
  let allowed = true;
  const harness = await makeHarness(undefined, (modelId) => allowed && modelId === MODEL_ID);
  try {
    harness.learning.addConcept({
      id: 'review',
      title: 'Review concept',
      topic: 'b',
      planReason: 'review',
      mastery: 'learning',
    });
    const tutorRequest = { messageId: 'assistant-1', callId: 'call-1', modelId: MODEL_ID };
    const prepared = harness.study.prepareTutorNewStep(SESSION, {
      prompt: 'Explain the closure lifetime.',
      tutorRequest,
    });
    if (prepared.kind !== 'step') throw new Error('Expected step');
    const presented = harness.studyStore.saveStudyStep(
      prepared.step,
      opId('tutor-present'),
      undefined,
      'tutor:turn-1',
    ).message.step;

    await expect(
      harness.study.studyAction(
        answerAction(presented, 'Because the environment survives.', {
          reviewModelId: 'local%2Fprovider/other',
        }),
      ),
    ).rejects.toMatchObject({ code: 'conflict', domainCode: 'learning.study_step_conflict' });
    allowed = false;
    await expect(
      harness.study.studyAction(
        answerAction(presented, 'Because the environment survives.', {
          reviewModelId: MODEL_ID,
        }),
      ),
    ).rejects.toMatchObject({ code: 'unauthorized' });
    allowed = true;

    const answerOp = opId('paid-answer');
    const answered = requireStep(
      await harness.study.studyAction(
        answerAction(presented, 'Because the environment survives.', {
          operationId: answerOp,
          reviewModelId: MODEL_ID,
        }),
      ),
    );
    expect(answered).toMatchObject({
      phase: 'discussing',
      revision: 2,
      answer: 'Because the environment survives.',
      tutorRequest,
    });
    expect(harness.store.studyOperationBinding(SESSION, answerOp)).toBe(
      JSON.stringify([
        'answer',
        presented.id,
        1,
        'Because the environment survives.',
        null,
        MODEL_ID,
      ]),
    );
    expect(
      harness.study.validateTutorResponse({
        sessionId: SESSION,
        stepId: presented.id,
        revision: answered.revision,
        operationId: answerOp,
        modelId: MODEL_ID,
      }),
    ).toMatchObject({ ok: true, step: { id: presented.id } });
    expect(
      harness.study.validateTutorResponse({
        sessionId: SESSION,
        stepId: presented.id,
        revision: answered.revision,
        operationId: answerOp,
        modelId: 'local%2Fprovider/other',
      }),
    ).toMatchObject({ ok: false, code: 'conflict' });
    expect(
      harness.study.validateTutorResponse({
        sessionId: SESSION,
        stepId: presented.id,
        revision: answered.revision,
        operationId: opId('missing'),
        modelId: MODEL_ID,
      }),
    ).toMatchObject({ ok: false, code: 'conflict' });

    const manualSession = 'manual-session';
    const started = requireStep(
      await harness.study.studyAction(startAction('learn', { sessionId: manualSession })),
    );
    const begun = requireStep(await harness.study.studyAction(stepAction('begin', started)));
    const privateOp = opId('private-answer');
    const privateAnswer = requireStep(
      await harness.study.studyAction(
        answerAction(begun, 'A manual answer', { operationId: privateOp }),
      ),
    );
    expect(harness.store.studyOperationBinding(manualSession, privateOp)).toBe(
      JSON.stringify(['answer', begun.id, begun.revision, 'A manual answer', null]),
    );
    expect(
      harness.study.validateTutorResponse({
        sessionId: manualSession,
        stepId: begun.id,
        revision: privateAnswer.revision,
        operationId: privateOp,
        modelId: MODEL_ID,
      }),
    ).toMatchObject({ ok: false, code: 'conflict' });

    const manualReviewOp = opId('manual-review');
    const manualReviewed = requireStep(
      await harness.study.studyAction(
        answerAction(privateAnswer, 'A manual answer with review', {
          operationId: manualReviewOp,
          reviewModelId: MODEL_ID,
        }),
      ),
    );
    expect(
      harness.study.validateTutorResponse({
        sessionId: manualSession,
        stepId: begun.id,
        revision: manualReviewed.revision,
        operationId: manualReviewOp,
        modelId: MODEL_ID,
      }),
    ).toMatchObject({ ok: true, step: { id: begun.id } });

    const diagnostic = harness.study.prepareTutorNewStep('diagnostic-session', {
      conceptId: 'review',
      diagnostic: true,
      prompt: 'What is the closure lifetime?',
      tutorRequest,
    });
    if (diagnostic.kind !== 'step') throw new Error('Expected step');
    const diagnosed = harness.studyStore.saveStudyStep(
      diagnostic.step,
      opId('tutor-diagnostic'),
      undefined,
      'tutor:turn-2',
    ).message.step;
    await expect(harness.study.studyAction(answerAction(diagnosed, '   '))).rejects.toMatchObject({
      code: 'invalid_request',
    });
    const diagnosticOp = opId('diagnostic-answer');
    const diagnosticAnswered = requireStep(
      await harness.study.studyAction(
        answerAction(diagnosed, 'Until the closure is collected.', {
          operationId: diagnosticOp,
          reviewModelId: MODEL_ID,
        }),
      ),
    );
    expect(diagnosticAnswered).toMatchObject({
      mode: 'diagnostic',
      phase: 'awaiting_assessment',
      revision: 2,
      answer: 'Until the closure is collected.',
      tutorRequest,
    });
    expect(
      harness.study.validateTutorResponse({
        sessionId: 'diagnostic-session',
        stepId: diagnosed.id,
        revision: diagnosticAnswered.revision,
        operationId: diagnosticOp,
        modelId: MODEL_ID,
      }),
    ).toMatchObject({ ok: true });
    await expect(
      harness.study.studyAction(answerAction(diagnosticAnswered, '')),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    const confirmed = requireStep(
      await harness.study.studyAction(confirmAction(diagnosticAnswered, 'correct')),
    );
    expect(confirmed).toMatchObject({ phase: 'completed', outcome: 'correct', syncId: 100 });
    expect(harness.learning.confirmCalls[0]?.attempt).toEqual({
      conceptId: 'review',
      mode: 'diagnostic',
      outcome: 'correct',
      sessionId: 'diagnostic-session',
      selfExplanation: 'Until the closure is collected.',
    });
  } finally {
    harness.cleanup();
  }
});
