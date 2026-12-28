// Tests for the MobX study controller above the shared daemon connection.

import { afterEach, describe, expect, test } from 'vitest';
import { LlmSettingsError, SyncRpcError } from '@ophinion/client/llm';
import {
  LEARNING_CONCEPT_DESCRIPTION_MAX_LENGTH,
  LEARNING_DEFAULT_TOPIC,
  type ConceptInput,
  type LearningConceptView,
  type LearningPlanItem,
} from '@ophinion/protocol/learning/descriptor';
import {
  LEARNING_INPUT_MAX_LENGTH,
  STUDY_STEP_ANSWER_MAX_LENGTH,
  type ChatSessionSummary,
  type LearningBlock,
  type LearningDocument,
  type StudyAction,
  type StudyOutcome,
  type StudyResult,
  type StudyStep,
} from '@ophinion/protocol/llm';
import type { WorkspaceSession } from '../shell/workspace-source';
import {
  CONCEPT_REFERENCE_TOO_LONG_ERROR,
  CONCEPT_SAVE_PENDING_CHECK_REASON,
  CONCEPT_SAVE_REFUSED_ERROR,
  CONCEPT_SAVE_UNCERTAIN_ERROR,
  CONCEPT_TITLE_REQUIRED_ERROR,
  STUDY_ANSWER_REQUIRED_NOTICE,
  STUDY_ANSWER_TOO_LONG_NOTICE,
  STUDY_ASSESSMENT_REQUIRED_NOTICE,
  STUDY_CHANGE_REFUSED_NOTICE,
  STUDY_CONFIRM_NOT_RECORDED_NOTICE,
  STUDY_CONFIRM_OFFLINE_NOTICE,
  STUDY_CONFIRM_REFUSED_NOTICE,
  STUDY_CONFIRM_UNCERTAIN_NOTICE,
  STUDY_CONFLICT_NOTICE,
  STUDY_INPUT_TOO_LONG_NOTICE,
  STUDY_LEARNING_UNAVAILABLE_MESSAGE,
  STUDY_REFRESH_FAILED_MESSAGE,
  STUDY_SELECTION_REQUIRED_NOTICE,
  STUDY_STALE_ANSWER_NOTICE,
  STUDY_STEP_UNAVAILABLE_NOTICE,
  StudyController,
  type StudyBackend,
  type StudyLearningBackend,
} from './study-controller';

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error?: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(turns = 8): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

class FakeBackend implements StudyBackend {
  identity: string | undefined = 'daemon-a';
  connected = true;
  readonly actions: StudyAction[] = [];
  readonly activeCalls: Array<{ sessionId?: string }> = [];
  actionImpl: (action: StudyAction) => Promise<StudyResult> = async () => ({});
  activeImpl: (args: { sessionId?: string }) => Promise<StudyResult> = async () => ({});

  async studyAction(action: StudyAction): Promise<StudyResult> {
    this.actions.push(action);
    return await this.actionImpl(action);
  }

  async getActiveStudyStep(args: { sessionId?: string }): Promise<StudyResult> {
    this.activeCalls.push(args);
    return await this.activeImpl(args);
  }
}

class FakeLearning implements StudyLearningBackend {
  status = 'ready';
  error: string | null = null;
  graph: readonly LearningConceptView[] = [];
  plan: readonly LearningPlanItem[] = [];
  studyPending = false;
  refreshes = 0;
  readonly creates: ConceptInput[] = [];
  refreshImpl: () => Promise<void> = async () => undefined;
  createImpl: (concept: ConceptInput) => Promise<void> = async () => undefined;

  async refresh(): Promise<void> {
    this.refreshes += 1;
    await this.refreshImpl();
  }

  async createConcept(concept: ConceptInput): Promise<void> {
    this.creates.push(concept);
    await this.createImpl(concept);
  }
}

const controllers: StudyController[] = [];

afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose();
});

function makeController(
  makeId?: (prefix: 'concept' | 'operation') => string,
  reloads?: string[],
): {
  readonly controller: StudyController;
  readonly backend: FakeBackend;
  readonly learning: FakeLearning;
  readonly summaries: ChatSessionSummary[];
} {
  const backend = new FakeBackend();
  const learning = new FakeLearning();
  const summaries: ChatSessionSummary[] = [];
  const controller = new StudyController({
    backend: () => backend,
    learning: () => learning,
    onSessionSummary: (summary) => summaries.push(summary),
    ...(reloads === undefined
      ? {}
      : { onRequestSessionReload: (sessionId: string) => reloads.push(sessionId) }),
    ...(makeId === undefined ? {} : { makeId }),
  });
  controllers.push(controller);
  return { controller, backend, learning, summaries };
}

function sessionSummary(id: string, activeStepId?: string): ChatSessionSummary {
  return {
    id,
    title: 'Study session',
    ...(activeStepId === undefined ? {} : { activeStepId }),
    createdAt: '2026-12-27T00:00:00.000Z',
    updatedAt: '2026-12-27T00:00:00.000Z',
    lastActivityAt: '2026-12-27T00:00:00.000Z',
    busy: false,
  };
}

function step(overrides: Partial<StudyStep> = {}): StudyStep {
  return {
    id: 'step-1',
    sessionId: 'session-1',
    conceptId: 'concept-1',
    conceptVersion: 'v1:1',
    title: 'Concept 1',
    topic: 'general',
    prompt: 'Explain Concept 1 from memory.',
    mode: 'recall',
    reason: 'new',
    phase: 'explaining',
    revision: 1,
    revealed: false,
    ...overrides,
  };
}

function discussingStep(overrides: Partial<StudyStep> = {}): StudyStep {
  return step({ phase: 'discussing', revision: 2, answer: 'My answer', ...overrides });
}

function learningDocument(
  blocks: LearningBlock[],
  occurrenceId = 'occurrence-1',
): LearningDocument {
  return { version: 1, occurrenceId, blocks };
}

function choiceDocument(): LearningDocument {
  return learningDocument([
    { id: 'block-prompt', kind: 'markdown', text: 'Which term grows more slowly?' },
    {
      id: 'block-choice',
      kind: 'choice',
      label: 'Choose one',
      options: [
        { id: 'opt-linear', label: 'n' },
        { id: 'opt-log', label: 'log n' },
      ],
    },
    { id: 'block-submit', kind: 'submit' },
  ]);
}

function inputDocument(): LearningDocument {
  return learningDocument([
    {
      id: 'block-input',
      kind: 'input',
      label: 'Short answer',
    },
    { id: 'block-submit', kind: 'submit' },
  ]);
}

function orderingDocument(): LearningDocument {
  return learningDocument(
    [
      {
        id: 'block-ordering',
        kind: 'ordering',
        label: 'Order the steps',
        options: [
          { id: 'opt-a', label: 'First' },
          { id: 'opt-b', label: 'Second' },
        ],
        widget: { owner: 'ai-tutor', name: 'Ordering', version: 1 },
      },
      { id: 'block-submit', kind: 'submit' },
    ],
    'occurrence-ordering',
  );
}

function documentStep(document: LearningDocument, overrides: Partial<StudyStep> = {}): StudyStep {
  return step({
    phase: 'awaiting_answer',
    revision: 1,
    tutorRequest: {
      messageId: 'message-1',
      callId: 'call-1',
      modelId: 'main/alpha',
      document,
    },
    ...overrides,
  });
}

function concept(id: string, overrides: Partial<LearningConceptView> = {}): LearningConceptView {
  return {
    id,
    title: `Concept ${id}`,
    topic: 'general',
    prerequisites: [],
    mastery: 'unseen',
    masterySource: null,
    stage: 0,
    intervalDays: 0,
    dueAt: null,
    needsReexplanation: false,
    attemptCount: 0,
    lastAttemptAt: null,
    lastOutcome: null,
    unlocked: true,
    unmetPrerequisites: [],
    ...overrides,
  };
}

function planItem(conceptId: string, position = 1): LearningPlanItem {
  return {
    position,
    conceptId,
    title: `Concept ${conceptId}`,
    topic: 'general',
    reason: 'new',
    mastery: 'unseen',
    dueAt: null,
    unmetPrerequisites: [],
  };
}

function showSteps(
  controller: StudyController,
  activeStep: StudyStep,
  messages: readonly StudyStep[] = [activeStep],
): void {
  const unfinished = activeStep.phase !== 'completed' && activeStep.phase !== 'skipped';
  const session: WorkspaceSession = {
    id: activeStep.sessionId,
    title: 'Study session',
    messages: messages.map((entry) => ({
      id: entry.id,
      role: 'study',
      text: entry.title,
      step: entry,
    })),
    ...(unfinished ? { activeStep } : {}),
  };
  controller.applySnapshot(activeStep.sessionId, session);
}

describe('StudyController connection epochs and status', () => {
  test('ignores stale session, global and refresh responses after newer epochs or identity changes', async () => {
    const { controller, backend, learning, summaries } = makeController();
    controller.setConnectionIdentity('daemon-a');
    const first = deferred<StudyResult>();
    const latest = deferred<StudyResult>();
    const v1 = step({ phase: 'awaiting_answer', revision: 2 });
    const v2 = { ...v1, revision: 3 };
    backend.activeImpl = (args) => {
      if (args.sessionId === undefined) return Promise.resolve({});
      const count = backend.activeCalls.filter((call) => call.sessionId === args.sessionId).length;
      return count === 1 ? first.promise : latest.promise;
    };

    const staleSession = controller.syncSession('session-1');
    const currentSession = controller.syncSession('session-1');
    latest.resolve({ step: v2, session: sessionSummary('session-1', v2.id) });
    await currentSession;
    expect(controller.activeStepFor('session-1')?.revision).toBe(3);
    expect(summaries).toHaveLength(1);

    first.resolve({ step: v1, session: sessionSummary('session-1', v1.id) });
    await staleSession;
    expect(controller.activeStepFor('session-1')?.revision).toBe(3);
    expect(summaries).toHaveLength(1);

    const staleGlobal = deferred<StudyResult>();
    backend.activeImpl = () => staleGlobal.promise;
    controller.ensureGlobal(true);
    controller.setConnectionIdentity('daemon-b');
    backend.identity = 'daemon-b';
    staleGlobal.resolve({ step: v1, session: sessionSummary('session-1', v1.id) });
    await flush();
    expect(controller.globalActiveStep).toBeNull();
    expect(controller.globalLoaded).toBe(false);
    expect(controller.stateFor('session-1').activeStep).toBeNull();
    expect(summaries).toHaveLength(1);

    const staleRefresh = deferred<void>();
    learning.refreshImpl = () => staleRefresh.promise;
    const refreshing = controller.refreshLearning();
    expect(controller.refreshing).toBe(true);
    controller.setConnectionIdentity('daemon-c');
    staleRefresh.resolve();
    await refreshing;
    expect(controller.refreshing).toBe(false);
    expect(controller.refreshError).toBeNull();
  });

  test('preserves the answer draft on refusal and rejects invalid or changed steps locally', async () => {
    const { controller, backend, learning } = makeController();
    controller.setConnectionIdentity('daemon-a');
    const awaiting = step({ phase: 'awaiting_answer', revision: 2 });
    showSteps(controller, awaiting);
    controller.setAnswerDraft('session-1', awaiting.id, 'Draft answer');
    backend.actionImpl = async () => {
      throw new LlmSettingsError({
        code: 'invalid_request',
        message: 'refused',
        retryable: false,
      });
    };
    backend.activeImpl = async () => ({
      step: { ...awaiting, revision: 3 },
      session: sessionSummary('session-1', awaiting.id),
    });

    expect(await controller.answer('session-1', awaiting.id, 'Draft answer')).toBeNull();
    expect(backend.actions).toHaveLength(1);
    expect(backend.actions[0]).toMatchObject({
      kind: 'answer',
      stepId: awaiting.id,
      revision: 2,
      answer: 'Draft answer',
    });
    expect(controller.stateFor('session-1')).toMatchObject({
      error: STUDY_CHANGE_REFUSED_NOTICE,
      errorStepId: awaiting.id,
      pending: null,
    });
    expect(controller.answerDraftFor('session-1', awaiting.id)).toBe('Draft answer');
    expect(learning.studyPending).toBe(false);
    await flush();
    expect(controller.activeStepFor('session-1')?.revision).toBe(3);
    expect(controller.answerDraftFor('session-1', awaiting.id)).toBe('Draft answer');

    controller.setAnswerDraft('session-1', awaiting.id, '');
    expect(await controller.answer('session-1', awaiting.id, '   ')).toBeNull();
    expect(controller.stateFor('session-1').error).toBe(STUDY_ANSWER_REQUIRED_NOTICE);
    expect(
      await controller.answer(
        'session-1',
        awaiting.id,
        'x'.repeat(STUDY_STEP_ANSWER_MAX_LENGTH + 1),
      ),
    ).toBeNull();
    expect(controller.stateFor('session-1').error).toBe(STUDY_ANSWER_TOO_LONG_NOTICE);
    expect(await controller.begin('session-1', awaiting.id)).toBeNull();
    expect(controller.stateFor('session-1').error).toBe(STUDY_CONFLICT_NOTICE);
    expect(backend.actions).toHaveLength(1);

    const frozen = discussingStep({ id: 'frozen', sessionId: 'frozen-session', readOnly: true });
    showSteps(controller, frozen);
    expect(await controller.reveal('frozen-session', frozen.id)).toBeNull();
    expect(controller.stateFor('frozen-session').error).toBe(STUDY_STEP_UNAVAILABLE_NOTICE);
    expect(backend.actions).toHaveLength(1);

    const discussing = discussingStep({ sessionId: 'session-2', answer: 'Saved answer' });
    showSteps(controller, discussing);
    controller.setAnswerDraft('session-2', discussing.id, 'Edited answer');
    expect(await controller.confirm('session-2', discussing.id, 'correct')).toBeNull();
    expect(controller.stateFor('session-2').error).toBe(STUDY_STALE_ANSWER_NOTICE);
    expect(controller.answerDraftFor('session-2', discussing.id)).toBe('Edited answer');
    expect(backend.actions).toHaveLength(1);

    const updating = discussingStep({ id: 'step-3', sessionId: 'session-3' });
    showSteps(controller, updating);
    backend.actionImpl = async () => ({
      step: { ...updating, revision: updating.revision + 1, answer: 'Revised answer' },
      session: sessionSummary('session-3', updating.id),
    });
    controller.setAnswerDraft('session-3', updating.id, 'Revised answer');
    const answered = await controller.answer('session-3', updating.id, 'Revised answer');
    expect(answered?.result.step?.answer).toBe('Revised answer');
    expect(answered?.operationId).toEqual(expect.any(String));
    expect(controller.answerDraftFor('session-3', updating.id)).toBe('');
  });

  test('carries reviewModelId only when explicitly requested and reports the answer operationId', async () => {
    const { controller, backend } = makeController();
    controller.setConnectionIdentity('daemon-a');
    const awaiting = step({ phase: 'awaiting_answer', revision: 2 });
    showSteps(controller, awaiting);
    backend.actionImpl = async (action) => ({
      step:
        action.kind === 'answer'
          ? {
              ...awaiting,
              phase: 'discussing',
              revision: action.revision + 1,
              answer: action.answer,
            }
          : awaiting,
      session: sessionSummary('session-1', awaiting.id),
    });

    const manual = await controller.answer('session-1', awaiting.id, 'First answer');
    expect(manual?.operationId).toEqual(expect.any(String));
    expect(backend.actions[0]).toMatchObject({ kind: 'answer', answer: 'First answer' });
    expect('reviewModelId' in (backend.actions[0] ?? {})).toBe(false);

    const current = controller.activeStepFor('session-1');
    expect(current).not.toBeNull();
    const reviewed = await controller.answer('session-1', current!.id, 'Revised answer', {
      reviewModelId: 'main/alpha',
    });
    expect(reviewed?.operationId).toEqual(expect.any(String));
    expect(reviewed?.operationId).not.toBe(manual?.operationId);
    expect(backend.actions[1]).toMatchObject({
      kind: 'answer',
      revision: current!.revision,
      answer: 'Revised answer',
      reviewModelId: 'main/alpha',
    });
    expect(backend.actions[1]?.operationId).toBe(reviewed?.operationId);
  });
});

describe('StudyController confirmation uncertainty', () => {
  test('blocks retry while an uncertain confirmation reconnects, then resolves from authoritative state', async () => {
    const { controller, backend, learning } = makeController();
    controller.setConnectionIdentity('daemon-a');
    const current = discussingStep({ id: 'step-u', sessionId: 'session-u' });
    showSteps(controller, current);
    const lookup = deferred<StudyResult>();
    backend.actionImpl = async () => {
      throw new SyncRpcError({ code: 'unavailable', message: 'connection lost', retryable: true });
    };
    backend.activeImpl = (args) =>
      args.sessionId === 'session-u' ? lookup.promise : Promise.resolve({});

    const pending = controller.confirm('session-u', current.id, 'correct');
    await flush();
    expect(backend.actions).toHaveLength(1);
    expect(controller.stateFor('session-u')).toMatchObject({
      pending: null,
      confirmUncertain: true,
      retryConfirmAvailable: false,
      uncertainStepId: current.id,
      uncertainOutcome: 'correct',
      error: STUDY_CONFIRM_UNCERTAIN_NOTICE,
    });

    lookup.reject(new SyncRpcError({ code: 'unavailable', message: 'offline', retryable: true }));
    await pending;
    expect(controller.stateFor('session-u')).toMatchObject({
      confirmUncertain: true,
      retryConfirmAvailable: false,
      error: STUDY_CONFIRM_OFFLINE_NOTICE,
    });
    expect(await controller.confirm('session-u', current.id, 'correct')).toBeNull();
    expect(controller.stateFor('session-u').error).toBe(STUDY_CONFIRM_UNCERTAIN_NOTICE);
    expect(backend.actions).toHaveLength(1);

    const reconnectLookup = deferred<StudyResult>();
    backend.activeImpl = (args) =>
      args.sessionId === 'session-u' ? reconnectLookup.promise : Promise.resolve({});
    controller.noteReconnected();
    await flush();
    expect(backend.actions).toHaveLength(1);
    reconnectLookup.resolve({
      step: {
        ...current,
        phase: 'completed',
        outcome: 'correct',
        syncId: 9,
        revision: current.revision + 1,
      },
      session: sessionSummary('session-u'),
    });
    await flush();
    expect(controller.stateFor('session-u')).toMatchObject({
      activeStep: null,
      confirmUncertain: false,
      retryConfirmAvailable: false,
      uncertainStepId: null,
      error: null,
      notice: { title: 'Outcome recorded' },
    });
    expect(backend.actions).toHaveLength(1);
    expect(learning.refreshes).toBe(1);
  });

  test('allows an explicit identical confirmation retry only after authoritative absence', async () => {
    const { controller, backend } = makeController();
    controller.setConnectionIdentity('daemon-a');
    const current = discussingStep({ id: 'step-r', sessionId: 'session-r', revision: 3 });
    showSteps(controller, current);
    let confirmCalls = 0;
    backend.actionImpl = async (action) => {
      confirmCalls += 1;
      if (confirmCalls === 1) {
        throw new SyncRpcError({ code: 'unavailable', message: 'lost', retryable: true });
      }
      if (action.kind === 'confirm') {
        return {
          step: {
            ...current,
            phase: 'completed',
            outcome: 'correct',
            syncId: 4,
            revision: 4,
          },
          session: sessionSummary('session-r'),
        };
      }
      throw new Error(`Unexpected study action ${action.kind}`);
    };
    backend.activeImpl = async () => ({
      step: current,
      session: sessionSummary('session-r', current.id),
    });

    expect(await controller.confirm('session-r', current.id, 'correct')).toBeNull();
    expect(backend.actions).toHaveLength(1);
    expect(controller.stateFor('session-r')).toMatchObject({
      confirmUncertain: true,
      retryConfirmAvailable: true,
      error: STUDY_CONFIRM_NOT_RECORDED_NOTICE,
    });

    expect(await controller.confirm('session-r', current.id, 'incorrect')).toBeNull();
    expect(controller.stateFor('session-r').error).toBe(STUDY_CONFIRM_REFUSED_NOTICE);
    expect(backend.actions).toHaveLength(1);

    const confirmed = await controller.confirm('session-r', current.id, 'correct');
    expect(confirmed?.step).toMatchObject({ phase: 'completed', outcome: 'correct' });
    expect(backend.actions).toHaveLength(2);
    expect(backend.actions[1]).toEqual(backend.actions[0]);
    expect(controller.stateFor('session-r')).toMatchObject({
      activeStep: null,
      confirmUncertain: false,
    });
    expect(controller.latestStepFor(current)).toMatchObject({
      phase: 'completed',
      outcome: 'correct',
    });
  });

  test('does not infer absence when the authoritative lookup returns no active step', async () => {
    const reloads: string[] = [];
    const { controller, backend } = makeController(undefined, reloads);
    controller.setConnectionIdentity('daemon-a');
    const current = discussingStep({ id: 'step-x', sessionId: 'session-x' });
    showSteps(controller, current);
    backend.actionImpl = async () => {
      throw new SyncRpcError({ code: 'unavailable', message: 'lost', retryable: true });
    };
    backend.activeImpl = async () => ({});

    expect(await controller.confirm('session-x', current.id, 'correct')).toBeNull();
    expect(backend.actions).toHaveLength(1);
    expect(reloads).toEqual(['session-x']);
    expect(controller.stateFor('session-x')).toMatchObject({
      activeStep: current,
      confirmUncertain: true,
      retryConfirmAvailable: false,
      error: STUDY_CONFIRM_UNCERTAIN_NOTICE,
    });
    expect(await controller.confirm('session-x', current.id, 'correct')).toBeNull();
    expect(backend.actions).toHaveLength(1);
  });

  test('freezes an in-flight confirmation on connection loss without resending', async () => {
    const { controller, backend, learning } = makeController();
    controller.setConnectionIdentity('daemon-a');
    const current = discussingStep({ id: 'step-l', sessionId: 'session-l' });
    showSteps(controller, current);
    const pending = deferred<StudyResult>();
    backend.actionImpl = () => pending.promise;
    const confirming = controller.confirm('session-l', current.id, 'correct');
    expect(controller.stateFor('session-l')).toMatchObject({
      pending: 'confirm',
      inFlightConfirm: { stepId: current.id, outcome: 'correct' },
    });

    backend.connected = false;
    controller.noteConnectionLost();
    expect(controller.stateFor('session-l')).toMatchObject({
      pending: null,
      inFlightConfirm: null,
      confirmUncertain: true,
      retryConfirmAvailable: false,
      uncertainStepId: current.id,
      error: STUDY_CONFIRM_OFFLINE_NOTICE,
    });
    pending.reject(new SyncRpcError({ code: 'unavailable', message: 'lost', retryable: true }));
    await confirming;
    expect(backend.actions).toHaveLength(1);
    expect(learning.studyPending).toBe(false);
    expect(controller.stateFor('session-l').confirmUncertain).toBe(true);
  });
});

describe('StudyController drafts and delayed learning refresh', () => {
  test('keeps private drafts per session across same-daemon reconnect and clears them for another daemon', async () => {
    const { controller, backend } = makeController();
    controller.setConnectionIdentity('daemon-a');
    const firstStep = discussingStep({ id: 'step-a', sessionId: 'session-a' });
    const secondStep = discussingStep({ id: 'step-b', sessionId: 'session-b' });
    showSteps(controller, firstStep);
    showSteps(controller, secondStep);
    controller.setAnswerDraft('session-a', firstStep.id, 'draft a');
    controller.setAnswerDraft('session-b', secondStep.id, 'draft b');
    expect(controller.answerDraftFor('session-a', firstStep.id)).toBe('draft a');
    expect(controller.answerDraftFor('session-b', secondStep.id)).toBe('draft b');
    expect(backend.actions).toHaveLength(0);

    backend.connected = false;
    controller.noteReconnected();
    expect(controller.answerDraftFor('session-a', firstStep.id)).toBe('draft a');
    controller.setConnectionIdentity('daemon-a');
    backend.connected = true;
    controller.noteReconnected();
    await flush();
    expect(controller.answerDraftFor('session-a', firstStep.id)).toBe('draft a');
    expect(controller.answerDraftFor('session-b', secondStep.id)).toBe('draft b');

    const pending = deferred<StudyResult>();
    controller.setAnswerDraft('session-a', firstStep.id, 'answer sent');
    backend.actionImpl = () => pending.promise;
    const answering = controller.answer('session-a', firstStep.id, 'answer sent');
    await flush();
    controller.setAnswerDraft('session-a', firstStep.id, 'newer private draft');
    pending.resolve({
      step: {
        ...firstStep,
        revision: firstStep.revision + 1,
        answer: 'answer sent',
      },
      session: sessionSummary('session-a', firstStep.id),
    });
    await answering;
    expect(controller.answerDraftFor('session-a', firstStep.id)).toBe('newer private draft');
    expect(controller.activeStepFor('session-a')?.answer).toBe('answer sent');

    controller.clearSession('session-a');
    expect(controller.answerDraftFor('session-a', firstStep.id)).toBe('');
    expect(controller.answerDraftFor('session-b', secondStep.id)).toBe('draft b');

    backend.identity = 'daemon-b';
    controller.setConnectionIdentity('daemon-b');
    expect(controller.answerDraftFor('session-b', secondStep.id)).toBe('');
    expect(controller.activeStepFor('session-b')).toBeNull();
  });

  test('coalesces delayed graph and plan refresh and clears stale empty state only when the plan arrives', async () => {
    const { controller, backend, learning } = makeController();
    controller.setConnectionIdentity('daemon-a');
    const current = discussingStep({ id: 'step-d', sessionId: 'session-d' });
    showSteps(controller, current);
    controller.recordGlobalEmpty('nothing_due');
    backend.actionImpl = async () => ({ empty: 'nothing_due' });
    expect((await controller.start('empty-session', 'next'))?.empty).toBe('nothing_due');
    expect(controller.stateFor('empty-session').empty).toBe('nothing_due');

    backend.actionImpl = async () => ({
      step: {
        ...current,
        phase: 'completed',
        outcome: 'correct',
        syncId: 8,
        revision: current.revision + 1,
      },
      session: sessionSummary('session-d'),
    });
    const refresh = deferred<void>();
    learning.refreshImpl = () => refresh.promise;
    const confirmed = await controller.confirm('session-d', current.id, 'correct');
    expect(confirmed?.step?.phase).toBe('completed');
    expect(controller.stateFor('session-d').activeStep).toBeNull();
    expect(controller.latestStepFor(current).phase).toBe('completed');
    expect(learning.refreshes).toBe(1);
    expect(controller.refreshing).toBe(true);
    expect(controller.stateFor('empty-session').empty).toBe('nothing_due');
    expect(controller.globalEmpty).toBe('nothing_due');

    const inFlight = controller.refreshLearning();
    expect(learning.refreshes).toBe(1);
    learning.plan = [planItem('concept-d')];
    refresh.resolve();
    await inFlight;
    expect(controller.refreshing).toBe(false);
    expect(controller.refreshError).toBeNull();
    expect(controller.stateFor('empty-session').empty).toBeNull();
    expect(controller.globalEmpty).toBeNull();

    learning.refreshImpl = async () => {
      throw new Error('offline');
    };
    await controller.refreshLearning();
    expect(controller.refreshing).toBe(false);
    expect(controller.refreshError).toBe(STUDY_REFRESH_FAILED_MESSAGE);
    expect(controller.stateFor('session-d').activeStep).toBeNull();
    expect(controller.latestStepFor(current)).toMatchObject({
      phase: 'completed',
      outcome: 'correct',
    });
    learning.refreshImpl = async () => undefined;
    await controller.refreshLearning();
    expect(controller.refreshError).toBeNull();
  });
});

describe('StudyController learning document responses', () => {
  test('keeps selection window-local by session, occurrence, revision and daemon', () => {
    const { controller, backend } = makeController();
    controller.setConnectionIdentity('daemon-a');
    const document = choiceDocument();
    const current = documentStep(document, { sessionId: 'session-1', id: 'step-doc' });
    showSteps(controller, current);
    expect(controller.learningSelectionFor('session-1', current)).toEqual([]);
    controller.setLearningSelection('session-1', current, ['opt-log']);
    expect(controller.learningSelectionFor('session-1', current)).toEqual(['opt-log']);
    expect(controller.learningSelectionFor('session-2', current)).toEqual([]);

    const newer = { ...current, revision: current.revision + 1 };
    showSteps(controller, newer);
    expect(controller.learningSelectionFor('session-1', newer)).toEqual([]);
    controller.setLearningSelection('session-1', newer, ['opt-linear']);
    expect(controller.learningSelectionFor('session-1', newer)).toEqual(['opt-linear']);
    controller.clearSession('session-1');
    expect(controller.learningSelectionFor('session-1', newer)).toEqual([]);

    showSteps(controller, current);
    controller.setLearningSelection('session-1', current, ['opt-log']);
    backend.identity = 'daemon-b';
    controller.setConnectionIdentity('daemon-b');
    expect(controller.learningSelectionFor('session-1', current)).toEqual([]);
  });

  test('submits an opaque selection with an empty answer and clears it on acceptance', async () => {
    const { controller, backend } = makeController();
    controller.setConnectionIdentity('daemon-a');
    const current = documentStep(choiceDocument(), { sessionId: 'session-1', id: 'step-doc' });
    showSteps(controller, current);
    backend.actionImpl = async (action) => {
      if (action.kind !== 'answer') return {};
      return {
        step: {
          ...current,
          phase: 'awaiting_assessment',
          revision: current.revision + 1,
          answer: '2. log n',
          selection: ['opt-log'],
        },
        session: sessionSummary('session-1', current.id),
      };
    };
    controller.setLearningSelection('session-1', current, ['opt-log']);
    const outcome = await controller.answer('session-1', current.id, '', {
      selection: ['opt-log'],
      reviewModelId: 'main/alpha',
    });
    expect(outcome?.result.step).toMatchObject({
      phase: 'awaiting_assessment',
      answer: '2. log n',
      selection: ['opt-log'],
    });
    expect(backend.actions.at(-1)).toMatchObject({
      kind: 'answer',
      stepId: current.id,
      revision: current.revision,
      answer: '',
      selection: ['opt-log'],
      reviewModelId: 'main/alpha',
    });
    expect(controller.learningSelectionFor('session-1', current)).toEqual([]);
  });

  test('refuses an incomplete selection without sending and preserves the draft selection', async () => {
    const { controller, backend } = makeController();
    controller.setConnectionIdentity('daemon-a');
    const current = documentStep(choiceDocument(), { sessionId: 'session-1', id: 'step-doc' });
    showSteps(controller, current);
    controller.setLearningSelection('session-1', current, ['opt-log']);
    await expect(
      controller.answer('session-1', current.id, '', { selection: ['missing'] }),
    ).resolves.toBeNull();
    expect(backend.actions).toHaveLength(0);
    expect(controller.stateFor('session-1').error).toEqual(STUDY_SELECTION_REQUIRED_NOTICE);
    expect(controller.learningSelectionFor('session-1', current)).toEqual(['opt-log']);
  });

  test('enforces the short Input limit and allows the full limit', async () => {
    const { controller, backend } = makeController();
    controller.setConnectionIdentity('daemon-a');
    const current = documentStep(inputDocument(), { sessionId: 'session-1', id: 'step-input' });
    showSteps(controller, current);
    const tooLong = 'x'.repeat(LEARNING_INPUT_MAX_LENGTH + 1);
    controller.setAnswerDraft('session-1', current.id, tooLong);
    await expect(controller.answer('session-1', current.id, tooLong)).resolves.toBeNull();
    expect(controller.stateFor('session-1').error).toEqual(STUDY_INPUT_TOO_LONG_NOTICE);
    expect(backend.actions).toHaveLength(0);

    const exact = 'y'.repeat(LEARNING_INPUT_MAX_LENGTH);
    controller.setAnswerDraft('session-1', current.id, exact);
    await expect(controller.answer('session-1', current.id, exact)).resolves.not.toBeNull();
    expect(backend.actions.at(-1)).toMatchObject({ kind: 'answer', answer: exact });
  });

  test('accepts manual fallback text for an unavailable specialist without paid review', async () => {
    const { controller, backend } = makeController();
    controller.setConnectionIdentity('daemon-a');
    const current = documentStep(orderingDocument(), {
      sessionId: 'session-1',
      id: 'step-order',
    });
    showSteps(controller, current);
    await expect(
      controller.answer('session-1', current.id, '/next', {
        manualFallback: true,
        reviewModelId: 'main/alpha',
      }),
    ).resolves.not.toBeNull();
    expect(backend.actions.at(-1)).toMatchObject({
      kind: 'answer',
      answer: '/next',
    });
    expect(backend.actions.at(-1)).not.toHaveProperty('selection');
    expect(backend.actions.at(-1)).not.toHaveProperty('reviewModelId');

    const choice = documentStep(choiceDocument(), {
      sessionId: 'session-2',
      id: 'step-choice',
    });
    showSteps(controller, choice);
    await expect(
      controller.answer('session-2', choice.id, 'free text', { manualFallback: true }),
    ).resolves.toBeNull();
    expect(controller.stateFor('session-2').error).toEqual(STUDY_SELECTION_REQUIRED_NOTICE);
  });

  test('never accepts revisions for an answered generated step', async () => {
    const { controller, backend } = makeController();
    controller.setConnectionIdentity('daemon-a');
    const answered = documentStep(choiceDocument(), {
      sessionId: 'session-1',
      id: 'step-answered',
      phase: 'awaiting_assessment',
      revision: 2,
      answer: '2. log n',
      selection: ['opt-log'],
    });
    showSteps(controller, answered);
    await expect(
      controller.answer('session-1', answered.id, '', { selection: ['opt-linear'] }),
    ).resolves.toBeNull();
    expect(backend.actions).toHaveLength(0);
    expect(controller.stateFor('session-1').error).toEqual(STUDY_CONFLICT_NOTICE);
  });

  test('keeps an uncertain selection for reconciliation and clears it once confirmed', async () => {
    const { controller, backend } = makeController();
    controller.setConnectionIdentity('daemon-a');
    const current = documentStep(choiceDocument(), { sessionId: 'session-1', id: 'step-quiet' });
    showSteps(controller, current);
    controller.setLearningSelection('session-1', current, ['opt-log']);
    backend.actionImpl = async () => {
      throw new SyncRpcError({ code: 'unavailable', message: 'lost', retryable: true });
    };
    await expect(
      controller.answer('session-1', current.id, '', { selection: ['opt-log'] }),
    ).resolves.toBeNull();
    expect(controller.stateFor('session-1').unsettledAnswer).toMatchObject({
      stepId: current.id,
      answer: '2. log n',
      occurrenceId: current.tutorRequest?.document?.occurrenceId,
    });
    expect(controller.learningSelectionFor('session-1', current)).toEqual(['opt-log']);

    const confirmed = {
      ...current,
      phase: 'awaiting_assessment' as const,
      revision: current.revision + 1,
      answer: '2. log n',
      selection: ['opt-log'],
    };
    backend.activeImpl = async () => ({
      step: confirmed,
      session: sessionSummary('session-1', current.id),
    });
    await controller.syncSession('session-1', true);
    expect(controller.stateFor('session-1').unsettledAnswer).toBeNull();
    expect(controller.learningSelectionFor('session-1', confirmed)).toEqual([]);
  });
});

describe('StudyController first concept and diagnostic placement', () => {
  test('validates the first concept, keeps one stable id across refusal and locks the form until refresh confirms it', async () => {
    const { controller, backend, learning } = makeController((prefix) =>
      prefix === 'concept' ? 'concept-stable-1' : 'operation-1',
    );
    controller.setConnectionIdentity('daemon-a');
    controller.updateFirstConceptTitle('   ');
    await controller.saveFirstConcept();
    expect(controller.firstConceptTitleError).toBe(CONCEPT_TITLE_REQUIRED_ERROR);
    expect(learning.creates).toHaveLength(0);

    controller.updateFirstConceptTitle('HTML parsing');
    controller.updateFirstConceptReference('x'.repeat(LEARNING_CONCEPT_DESCRIPTION_MAX_LENGTH + 1));
    await controller.saveFirstConcept();
    expect(controller.firstConceptReferenceError).toBe(CONCEPT_REFERENCE_TOO_LONG_ERROR);
    expect(learning.creates).toHaveLength(0);

    learning.status = 'error';
    controller.updateFirstConceptReference('Reference text');
    await controller.saveFirstConcept();
    expect(controller.firstConceptError).toBe(STUDY_LEARNING_UNAVAILABLE_MESSAGE);
    expect(learning.creates).toHaveLength(0);
    learning.status = 'ready';

    learning.createImpl = async () => {
      throw new LlmSettingsError({
        code: 'invalid_request',
        message: 'refused',
        retryable: false,
      });
    };
    controller.updateFirstConceptReference('  Reference text  ');
    await controller.saveFirstConcept();
    expect(controller.firstConceptError).toBe(CONCEPT_SAVE_REFUSED_ERROR);
    expect(controller.firstConceptSaving).toBe(false);
    expect(learning.creates).toHaveLength(1);
    expect(learning.creates[0]).toEqual({
      id: 'concept-stable-1',
      title: 'HTML parsing',
      description: 'Reference text',
      topic: LEARNING_DEFAULT_TOPIC,
    });
    expect(controller.firstConceptTitle).toBe('HTML parsing');
    expect(controller.firstConceptReference).toBe('  Reference text  ');
    expect(learning.studyPending).toBe(false);

    const createPending = deferred<void>();
    const refreshPending = deferred<void>();
    learning.createImpl = () => createPending.promise;
    learning.refreshImpl = () => refreshPending.promise;
    const saving = controller.saveFirstConcept();
    expect(controller.firstConceptSaving).toBe(true);
    expect(learning.studyPending).toBe(true);
    controller.updateFirstConceptTitle('Changed while saving');
    expect(controller.firstConceptTitle).toBe('HTML parsing');
    await controller.saveFirstConcept();
    expect(learning.creates).toHaveLength(2);
    expect(learning.creates[1]?.id).toBe('concept-stable-1');
    createPending.resolve();
    await saving;
    expect(controller.firstConceptSaving).toBe(false);
    expect(learning.studyPending).toBe(false);
    expect(controller.firstConceptTitle).toBe('HTML parsing');
    expect(controller.firstConceptSaved).toBe(true);
    expect(controller.firstConceptConfirmed).toBe(false);
    const pendingRefresh = controller.refreshLearning();
    expect(learning.refreshes).toBe(1);
    controller.updateFirstConceptReference('Edited while saved');
    expect(controller.firstConceptReference).toBe('  Reference text  ');
    await controller.saveFirstConcept();
    expect(learning.creates).toHaveLength(2);
    learning.graph = [concept('concept-stable-1')];
    refreshPending.resolve();
    await pendingRefresh;
    expect(controller.firstConceptTitle).toBe('');
    expect(controller.firstConceptReference).toBe('');
    expect(controller.firstConceptSaved).toBe(false);
    expect(controller.firstConceptConfirmed).toBe(false);
    expect(controller.firstConceptUncertain).toBe(false);
    expect(controller.firstConceptError).toBeNull();
    expect(backend.actions).toHaveLength(0);
  });

  test('reconciles an uncertain first concept through refresh and reuses its id when absent', async () => {
    let conceptIds = 0;
    const { controller, learning } = makeController((prefix) => {
      if (prefix === 'concept') {
        conceptIds += 1;
        return `concept-uncertain-${conceptIds}`;
      }
      return 'operation-1';
    });
    controller.setConnectionIdentity('daemon-a');
    controller.updateFirstConceptTitle('Uncertain concept');
    learning.createImpl = async () => {
      throw new SyncRpcError({ code: 'unavailable', message: 'lost', retryable: true });
    };
    const refresh = deferred<void>();
    learning.refreshImpl = () => refresh.promise;
    await controller.saveFirstConcept();
    expect(controller.firstConceptUncertain).toBe(true);
    expect(controller.firstConceptError).toBe(CONCEPT_SAVE_UNCERTAIN_ERROR);
    expect(learning.creates).toHaveLength(1);
    expect(learning.creates[0]?.id).toBe('concept-uncertain-1');
    const pendingRefresh = controller.refreshLearning();
    await controller.saveFirstConcept();
    expect(controller.firstConceptError).toBe(CONCEPT_SAVE_PENDING_CHECK_REASON);
    expect(learning.creates).toHaveLength(1);

    refresh.resolve();
    await pendingRefresh;
    expect(controller.firstConceptUncertain).toBe(false);
    expect(controller.firstConceptError).toBeNull();
    expect(controller.firstConceptTitle).toBe('Uncertain concept');

    const retryCreate = deferred<void>();
    learning.createImpl = () => retryCreate.promise;
    learning.refreshImpl = async () => undefined;
    const retry = controller.saveFirstConcept();
    expect(learning.creates).toHaveLength(2);
    expect(learning.creates[1]?.id).toBe('concept-uncertain-1');
    retryCreate.resolve();
    await retry;
    await flush();
    expect(conceptIds).toBe(1);
  });

  test('keeps an uncertain first concept stable when refresh finds it and does not duplicate it', async () => {
    const { controller, learning } = makeController(() => 'concept-present-1');
    controller.setConnectionIdentity('daemon-a');
    controller.updateFirstConceptTitle('Landed concept');
    learning.createImpl = async () => {
      throw new SyncRpcError({ code: 'unavailable', message: 'timeout', retryable: true });
    };
    const refresh = deferred<void>();
    learning.refreshImpl = () => refresh.promise;
    await controller.saveFirstConcept();
    expect(controller.firstConceptUncertain).toBe(true);
    const pendingRefresh = controller.refreshLearning();
    learning.graph = [concept('concept-present-1')];
    refresh.resolve();
    await pendingRefresh;
    expect(controller.firstConceptTitle).toBe('');
    expect(controller.firstConceptSaved).toBe(false);
    expect(controller.firstConceptConfirmed).toBe(false);
    expect(controller.firstConceptUncertain).toBe(false);
    expect(controller.firstConceptError).toBeNull();
    expect(learning.creates).toHaveLength(1);
  });

  test('reveals a diagnostic reference, requires an explicit assessment and preserves a changed-step draft', async () => {
    const { controller, backend, learning, summaries } = makeController();
    controller.setConnectionIdentity('daemon-a');
    controller.openPlacement('placement-session');
    expect(controller.placementOpen).toBe(true);
    controller.setPlacementBusy('css');
    expect(controller.placementBusyConceptId).toBe('css');
    controller.closePlacement();
    expect(controller.placementOpen).toBe(false);

    const diagnostic = step({
      id: 'diag-1',
      sessionId: 'placement-session',
      conceptId: 'css',
      title: 'CSS cascade',
      mode: 'diagnostic',
      reason: 'diagnostic',
      phase: 'awaiting_assessment',
      revision: 1,
    });
    const revealed = {
      ...diagnostic,
      revealed: true,
      reference: 'The cascade resolves competing declarations.',
      revision: 2,
    };
    const completed = {
      ...revealed,
      phase: 'completed' as const,
      outcome: 'correct' as const,
      syncId: 5,
      revision: 3,
    };
    backend.actionImpl = async (action) => {
      if (action.kind === 'start') {
        return {
          step: diagnostic,
          session: sessionSummary('placement-session', diagnostic.id),
        };
      }
      if (action.kind === 'reveal') {
        return { step: revealed, session: sessionSummary('placement-session', diagnostic.id) };
      }
      if (action.kind === 'confirm') {
        return { step: completed, session: sessionSummary('placement-session') };
      }
      throw new Error(`Unexpected study action ${action.kind}`);
    };

    const started = await controller.start('placement-session', 'placement', {
      conceptId: 'css',
    });
    expect(started?.step).toMatchObject({ mode: 'diagnostic', phase: 'awaiting_assessment' });
    expect(backend.actions[0]).toMatchObject({
      kind: 'start',
      action: 'placement',
      conceptId: 'css',
      sessionId: 'placement-session',
    });
    expect(summaries).toHaveLength(1);
    expect(controller.activeStepFor('placement-session')).toMatchObject({
      id: diagnostic.id,
      revealed: false,
    });

    const revealResult = await controller.reveal('placement-session', diagnostic.id);
    expect(revealResult?.step).toMatchObject({ revealed: true, reference: revealed.reference });
    expect(backend.actions[1]).toMatchObject({
      kind: 'reveal',
      stepId: diagnostic.id,
      revision: 1,
    });
    expect((await controller.reveal('placement-session', diagnostic.id))?.step?.revealed).toBe(
      true,
    );
    expect(backend.actions).toHaveLength(2);

    expect(
      await controller.confirm('placement-session', diagnostic.id, 'unknown' as StudyOutcome),
    ).toBeNull();
    expect(controller.stateFor('placement-session').error).toBe(STUDY_ASSESSMENT_REQUIRED_NOTICE);
    expect(backend.actions).toHaveLength(2);

    controller.setAnswerDraft('placement-session', diagnostic.id, 'extra note');
    expect(await controller.confirm('placement-session', diagnostic.id, 'correct')).toBeNull();
    expect(controller.stateFor('placement-session').error).toBe(STUDY_STALE_ANSWER_NOTICE);
    expect(controller.answerDraftFor('placement-session', diagnostic.id)).toBe('extra note');
    controller.setAnswerDraft('placement-session', diagnostic.id, '');

    const confirmed = await controller.confirm('placement-session', diagnostic.id, 'correct');
    expect(confirmed?.step).toMatchObject({
      phase: 'completed',
      outcome: 'correct',
      syncId: 5,
    });
    expect(backend.actions[2]).toMatchObject({
      kind: 'confirm',
      stepId: diagnostic.id,
      revision: 2,
      outcome: 'correct',
    });
    expect(backend.actions[2]).not.toHaveProperty('answer');
    expect(controller.stateFor('placement-session').activeStep).toBeNull();
    expect(controller.latestStepFor(diagnostic)).toMatchObject({
      phase: 'completed',
      outcome: 'correct',
      syncId: 5,
    });
    expect(learning.refreshes).toBe(1);

    const changed = step({
      id: 'diag-2',
      sessionId: 'placement-two',
      conceptId: 'javascript',
      title: 'JavaScript scope',
      mode: 'diagnostic',
      reason: 'diagnostic',
      phase: 'awaiting_assessment',
      revision: 1,
    });
    showSteps(controller, changed);
    controller.setAnswerDraft('placement-two', changed.id, 'my explanation');
    backend.actionImpl = async () => {
      throw new LlmSettingsError({
        code: 'not_found',
        message: 'concept removed',
        retryable: false,
        domainCode: 'learning.concept_missing',
      });
    };
    expect(await controller.answer('placement-two', changed.id, 'my explanation')).toBeNull();
    expect(controller.stateFor('placement-two')).toMatchObject({
      error: STUDY_STEP_UNAVAILABLE_NOTICE,
      errorStepId: changed.id,
    });
    expect(controller.answerDraftFor('placement-two', changed.id)).toBe('my explanation');
  });
});
