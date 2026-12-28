// New file (not derived from Paseo): shell exercise wiring tests for drafts, Ask, navigation,
// stale clicks, privacy masking and committed step adoption.

import { describe, expect, test, vi } from 'vitest';
import { LlmSettingsError } from '@ophinion/client/llm';
import {
  learningAnswer,
  type ChatSessionSummary,
  type ExerciseAction,
  type ExerciseActivity,
  type ExerciseFormat,
  type ExerciseItem,
  type ExerciseResult,
  type LearningDocument,
  type StudyAction,
  type StudyResult,
  type StudyStep,
} from '@ophinion/protocol/llm';
import type { LearningConceptView, LearningPlanItem } from '@ophinion/protocol/learning/descriptor';
import type { ShellMessage, ShellSessionSummary } from '@ophinion/ui';
import {
  EXERCISE_ANSWER_REQUIRED_MESSAGE,
  EXERCISE_CLARIFICATION_TITLE,
  EXERCISE_SELECTION_REQUIRED_MESSAGE,
  EXERCISE_UNAVAILABLE_ERROR,
  exerciseClarification,
} from './exercise-controller.js';
import { learningWidgets } from './learning-widgets';
import { ShellModel } from './model.js';
import {
  type WorkspaceReply,
  type WorkspaceSession,
  type WorkspaceSource,
} from './workspace-source.js';
import type { StudyLearningBackend } from '../llm/study-controller';

vi.mock('@ophinion/ui', async () => ({
  ...(await import('../../../../packages/ui/src/components/ui/shell/registry')),
  ...(await import('../../../../packages/ui/src/components/ui/shell/safe-reason')),
  ...(await import('../../../../packages/ui/src/components/ui/shell/composer-attachment-uri')),
  ...(await import('../../../../packages/ui/src/components/ui/shell/slash-commands')),
  ...(await import('../../../../packages/ui/src/components/ui/tutor/learning-widget-registry')),
}));

const NOW = '2026-12-29T10:00:00.000Z';

function summary(id: string, title = 'Exercise'): ChatSessionSummary {
  return {
    id,
    title,
    busy: false,
    createdAt: NOW,
    updatedAt: NOW,
    lastActivityAt: NOW,
  };
}

function documentFor(format: ExerciseFormat, occurrenceId = 'occ-1'): LearningDocument {
  if (format === 'choice') {
    return {
      version: 1,
      occurrenceId,
      blocks: [
        { id: 'prompt', kind: 'markdown', text: 'Pick one' },
        {
          id: 'response',
          kind: 'choice',
          label: 'Choose an option',
          options: [
            { id: 'opt-a', label: 'Option A' },
            { id: 'opt-b', label: 'Option B' },
          ],
        },
      ],
    };
  }
  if (format === 'multiChoice') {
    return {
      version: 1,
      occurrenceId,
      blocks: [
        { id: 'prompt', kind: 'markdown', text: 'Pick several' },
        {
          id: 'response',
          kind: 'multiChoice',
          label: 'Choose options',
          options: [
            { id: 'opt-a', label: 'Option A' },
            { id: 'opt-b', label: 'Option B' },
            { id: 'opt-c', label: 'Option C' },
          ],
        },
      ],
    };
  }
  if (format === 'ordering') {
    return {
      version: 1,
      occurrenceId,
      blocks: [
        { id: 'prompt', kind: 'markdown', text: 'Order steps' },
        {
          id: 'response',
          kind: 'ordering',
          label: 'Order the steps',
          options: [
            { id: 'opt-a', label: 'Step A' },
            { id: 'opt-b', label: 'Step B' },
          ],
          widget: { owner: 'core', name: 'ordering', version: 1 },
        },
      ],
    };
  }
  return {
    version: 1,
    occurrenceId,
    blocks: [
      { id: 'prompt', kind: 'markdown', text: 'Explain' },
      { id: 'response', kind: 'answer', label: 'Your answer' },
    ],
  };
}

function exerciseItem(overrides: Partial<ExerciseItem> = {}): ExerciseItem {
  const format = overrides.format ?? 'answer';
  return {
    questionId: 'q-1',
    questionRevision: 1,
    conceptId: 'concept-1',
    conceptVersion: 'v1',
    title: 'Scope question',
    mode: 'recall',
    format,
    origin: 'manual',
    repeat: false,
    document: overrides.document ?? documentFor(format),
    reasoning: ['Explain why.'],
    reasons: [],
    assistance: 'none',
    ...overrides,
  };
}

function exerciseActivity(overrides: Partial<ExerciseActivity> = {}): ExerciseActivity {
  const items = overrides.items ?? [exerciseItem()];
  return {
    kind: 'practice',
    stage: 'answer',
    items,
    index: 0,
    part: 0,
    ...overrides,
  };
}

function exerciseStep(overrides: Partial<StudyStep> = {}): StudyStep {
  return {
    id: 'step-ex',
    sessionId: 'session-ex',
    conceptId: 'concept-1',
    conceptVersion: 'v1',
    title: 'Scope exercise',
    topic: 'javascript',
    prompt: 'Complete the exercise.',
    mode: 'recall',
    reason: 'new',
    phase: 'awaiting_answer',
    revision: 1,
    revealed: false,
    exercise: exerciseActivity(),
    ...overrides,
  };
}

class FakeLearning implements StudyLearningBackend {
  status = 'ready';
  error: string | null = null;
  graph: readonly LearningConceptView[] = [];
  plan: readonly LearningPlanItem[] = [];
  studyPending = false;
  refreshCount = 0;

  async refresh(): Promise<void> {
    this.refreshCount += 1;
  }

  async createConcept(): Promise<void> {
    // Not used in exercise shell tests.
  }
}

class ExerciseSource implements WorkspaceSource {
  historyIdentity: string | undefined = 'daemon:a';
  studyConnected = true;
  exerciseConnected = true;
  readonly studyActions: StudyAction[] = [];
  readonly exerciseActions: ExerciseAction[] = [];
  readonly activeLookups: { sessionId?: string }[] = [];
  readonly sent: { id: string; text: string }[] = [];
  readonly activeBySession = new Map<string, StudyStep>();
  readonly explicitTranscripts = new Map<string, WorkspaceSession>();
  exerciseScript: ((action: ExerciseAction) => Promise<ExerciseResult> | ExerciseResult) | null =
    null;
  activeScript: ((args: { sessionId?: string }) => Promise<StudyResult> | StudyResult) | null =
    null;
  transcriptMessages: ShellMessage[] = [];

  listSessions(): Promise<readonly ShellSessionSummary[]> {
    return Promise.resolve([]);
  }

  loadSession(id: string): Promise<WorkspaceSession> {
    const explicit = this.explicitTranscripts.get(id);
    if (explicit !== undefined) return Promise.resolve({ ...explicit, id });
    const active = this.activeBySession.get(id);
    return Promise.resolve({
      id,
      title: active?.title ?? 'Exercise',
      messages: [...this.transcriptMessages],
      ...(active === undefined ? {} : { activeStep: active }),
      hasOlder: false,
    });
  }

  subscribeSession(): () => void {
    return () => undefined;
  }

  async sendMessage(id: string, text: string): Promise<WorkspaceReply> {
    this.sent.push({ id, text });
    return { text: 'Provider reply' };
  }

  async studyAction(action: StudyAction): Promise<StudyResult> {
    this.studyActions.push(action);
    return {};
  }

  async getActiveStudyStep(args: { sessionId?: string }): Promise<StudyResult> {
    this.activeLookups.push(args);
    return (await this.activeScript?.(args)) ?? {};
  }

  async exerciseAction(action: ExerciseAction): Promise<ExerciseResult> {
    this.exerciseActions.push(action);
    const result = await (this.exerciseScript?.(action) ?? {});
    if (result.step !== undefined) {
      if (result.step.phase === 'completed' || result.step.phase === 'skipped') {
        this.activeBySession.delete(result.step.sessionId);
      } else {
        this.activeBySession.set(result.step.sessionId, result.step);
      }
    }
    return result;
  }
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(turns = 6): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

async function startExercise(
  source: ExerciseSource,
  model: ShellModel,
  step: StudyStep,
  kind: 'start' | 'test' = 'start',
): Promise<string> {
  const id = model.newSession();
  const sessionStep = { ...step, sessionId: id };
  source.exerciseScript = (action) =>
    action.kind === kind ? { step: sessionStep, session: summary(id, sessionStep.title) } : {};
  const action: ExerciseAction =
    kind === 'test'
      ? { sessionId: id, operationId: 'op-start', kind: 'test', count: 1 }
      : { sessionId: id, operationId: 'op-start', kind: 'start' };
  await model.exerciseAction(action);
  return id;
}

describe('ShellModel exercise wiring', () => {
  test('adopts a new exercise session and step and rejects when the source is unavailable', async () => {
    const source = new ExerciseSource();
    const learning = new FakeLearning();
    const model = new ShellModel(source);
    model.setStudyLearning(learning);
    const id = model.newSession();
    const active = exerciseStep({
      sessionId: id,
      id: 'step-home-start',
      title: 'Adaptive exercise',
    });
    source.activeBySession.set(id, active);
    source.exerciseScript = (action) =>
      action.kind === 'start' ? { step: active, session: summary(id, 'Adaptive exercise') } : {};

    const result = await model.exerciseAction({
      sessionId: id,
      operationId: 'op-1',
      kind: 'start',
      conceptId: 'concept-1',
    });
    expect(result.step?.id).toBe('step-home-start');
    expect(model.study.activeStepFor(id)?.id).toBe('step-home-start');
    expect(model.study.globalActiveStep?.id).toBe('step-home-start');
    expect(model.exerciseControlsFor(id)).toMatchObject({
      stepId: 'step-home-start',
      revision: 1,
      busy: false,
    });

    const fresh = new ShellModel({
      listSessions: () => Promise.resolve([]),
      loadSession: () => Promise.reject(new Error('no session')),
      sendMessage: () => Promise.reject(new Error('no send')),
    });
    await expect(
      fresh.exerciseAction({ sessionId: 'session-x', operationId: 'op-x', kind: 'list' }),
    ).rejects.toThrow(EXERCISE_UNAVAILABLE_ERROR);
    expect(fresh.answerIntentFor(id)).toBeNull();
    model.dispose();
    fresh.dispose();
  });

  test('home exercise start preserves the selected home model on the new session', async () => {
    const source = new ExerciseSource();
    const model = new ShellModel(source);
    model.updateModelCatalog([{ id: 'model-a', label: 'Model A', status: 'ready' }]);
    model.selectHomeModel({ modelId: 'model-a', reasoningLevel: 'high' });
    const id = 'session-bank-home';
    const active = exerciseStep({ sessionId: id, id: 'step-bank-home' });
    source.activeBySession.set(id, active);
    source.exerciseScript = (action) =>
      action.kind === 'start' ? { step: active, session: summary(id, 'Bank practice') } : {};
    await model.exerciseAction({
      sessionId: id,
      operationId: 'op-bank',
      kind: 'start',
      pin: { questionId: 'q-1', questionRevision: 1 },
    });
    expect(model.activeSessionId).toBeNull();
    expect(model.isSavedSession(id)).toBe(true);
    expect(model.study.activeStepFor(id)?.id).toBe('step-bank-home');
    expect(model.modelSelectionFor(id)).toEqual({ modelId: 'model-a' });
    expect(model.homeSelection).toEqual({});
    model.dispose();
  });

  test('structured selection submits response and clears selection at commit', async () => {
    const source = new ExerciseSource();
    const model = new ShellModel(source);
    const active = exerciseStep({
      exercise: exerciseActivity({
        stage: 'answer',
        items: [exerciseItem({ format: 'choice', document: documentFor('choice') })],
      }),
    });
    const id = await startExercise(source, model, active);
    expect(model.composerIntentFor(id)).toBe('answer');
    expect(model.answerIntentFor(id)).toMatchObject({
      stepId: 'step-ex',
      structured: true,
      canSubmit: false,
    });
    const controls = model.exerciseControlsFor(id);
    expect(controls).toBeDefined();
    controls?.onSelect(['opt-a']);
    expect(model.answerIntentFor(id)).toMatchObject({ structured: true, canSubmit: true });

    source.exerciseScript = (action) => {
      if (action.kind !== 'respond') return {};
      const next = exerciseStep({
        sessionId: id,
        id: 'step-ex',
        revision: 2,
        exercise: exerciseActivity({
          stage: 'reasoning',
          items: [
            exerciseItem({
              format: 'choice',
              document: documentFor('choice'),
              selection: ['opt-a'],
            }),
          ],
        }),
      });
      return { step: next, session: summary(id, 'Scope exercise') };
    };
    await model.sendStudyAnswer();
    expect(source.exerciseActions.at(-1)).toMatchObject({
      kind: 'respond',
      sessionId: id,
      operationId: expect.any(String),
      stepId: 'step-ex',
      revision: 1,
      answer: '',
      selection: ['opt-a'],
    });
    expect(model.study.activeStepFor(id)).toMatchObject({
      revision: 2,
      exercise: { stage: 'reasoning' },
    });
    expect(model.exercises.selections.size).toBe(0);

    // Reasoning is free text even for a choice question.
    expect(model.answerIntentFor(id)).toMatchObject({ canSubmit: false });
    expect(model.answerIntentFor(id)?.structured).not.toBe(true);
    model.dispose();
  });

  test('rejects incomplete structured selections and keeps the selection', async () => {
    const source = new ExerciseSource();
    const model = new ShellModel(source);
    const active = exerciseStep({
      exercise: exerciseActivity({
        stage: 'answer',
        items: [
          exerciseItem({
            format: 'multiChoice',
            document: documentFor('multiChoice'),
          }),
        ],
      }),
    });
    const id = await startExercise(source, model, active);
    const controls = model.exerciseControlsFor(id);
    controls?.onSelect([]);
    expect(model.answerIntentFor(id)).toMatchObject({
      structured: true,
      canSubmit: false,
      submitReason: EXERCISE_SELECTION_REQUIRED_MESSAGE,
    });
    await model.sendStudyAnswer();
    expect(source.exerciseActions).toHaveLength(1);
    expect(model.exerciseControlsFor(id)?.selection).toEqual([]);
    expect(model.exerciseErrorFor(id, model.study.activeStepFor(id)!)).toMatchObject({
      title: 'Selection required',
      message: EXERCISE_SELECTION_REQUIRED_MESSAGE,
    });
    model.dispose();
  });

  test('ordering falls back to free-text Composer when no ordering widget is installed', async () => {
    const source = new ExerciseSource();
    const model = new ShellModel(source);
    const active = exerciseStep({
      exercise: exerciseActivity({
        stage: 'answer',
        items: [
          exerciseItem({
            format: 'ordering',
            document: documentFor('ordering'),
          }),
        ],
      }),
    });
    const id = await startExercise(source, model, active);
    expect(model.answerIntentFor(id)?.structured).not.toBe(true);
    expect(model.answerIntentFor(id)).toMatchObject({ required: true, canSubmit: false });
    model.updateComposerDraft('Option B then Option A');
    expect(model.answerIntentFor(id)?.canSubmit).toBe(true);
    source.exerciseScript = (action) => {
      if (action.kind !== 'respond') return {};
      return {
        step: exerciseStep({
          sessionId: id,
          id: 'step-ex',
          revision: 2,
          exercise: exerciseActivity({
            stage: 'feedback',
            items: [
              exerciseItem({
                format: 'ordering',
                document: documentFor('ordering'),
                feedback: { verdict: 'unavailable' },
              }),
            ],
          }),
        }),
        session: summary(id),
      };
    };
    await model.sendStudyAnswer();
    expect(source.exerciseActions.at(-1)).toMatchObject({
      kind: 'respond',
      answer: 'Option B then Option A',
      stepId: 'step-ex',
      revision: 1,
    });
    expect(source.exerciseActions.at(-1)).not.toHaveProperty('selection');
    model.dispose();
  });

  test('free-text reasoning preserves drafts across Ask and rejects blank or oversized answers', async () => {
    const source = new ExerciseSource();
    const model = new ShellModel(source);
    const active = exerciseStep({
      exercise: exerciseActivity({
        stage: 'reasoning',
        items: [
          exerciseItem({
            format: 'choice',
            document: documentFor('choice'),
            reasoning: ['Why does it work?'],
          }),
        ],
      }),
    });
    const id = await startExercise(source, model, active);
    expect(model.answerIntentFor(id)).toMatchObject({
      required: true,
      canSubmit: false,
    });
    expect(model.answerIntentFor(id)?.structured).not.toBe(true);

    model.updateComposerDraft('Because the callback queues.');
    expect(model.composerDraftFor(id)).toBe('Because the callback queues.');
    expect(model.draftFor(id)).toBe('');
    expect(model.answerIntentFor(id)?.canSubmit).toBe(true);

    model.setComposerIntent(id, 'ask');
    expect(model.composerIntentFor(id)).toBe('ask');
    expect(model.composerDraftFor(id)).toBe('');
    model.updateComposerDraft('What does this ask?');
    await model.send();
    expect(source.sent).toHaveLength(0);
    expect(source.exerciseActions).toHaveLength(1);
    expect(model.draftFor(id)).toBe('');
    expect(model.composerDraftFor(id)).toBe('');
    const step = model.study.activeStepFor(id)!;
    expect(model.exerciseNoticeFor(id, step)).toMatchObject({
      title: EXERCISE_CLARIFICATION_TITLE,
      stepId: 'step-ex',
    });
    expect(model.exerciseNoticeFor(id, step)?.message).toContain(
      'Reasoning: explain this part in your own words, then submit.',
    );

    model.setComposerIntent(id, 'answer');
    expect(model.composerDraftFor(id)).toBe('Because the callback queues.');
    model.updateComposerDraft('   ');
    await model.sendStudyAnswer();
    expect(source.exerciseActions).toHaveLength(1);
    expect(model.exerciseErrorFor(id, step)?.message).toBe(EXERCISE_ANSWER_REQUIRED_MESSAGE);

    model.updateComposerDraft('x'.repeat(1025));
    await model.sendStudyAnswer();
    expect(source.exerciseActions).toHaveLength(1);
    expect(model.exerciseErrorFor(id, step)?.message).toContain('1024');

    model.updateComposerDraft('Because the callback queues.');
    source.exerciseScript = (action) => {
      if (action.kind !== 'respond') return {};
      return {
        step: exerciseStep({
          sessionId: id,
          id: 'step-ex',
          revision: 2,
          exercise: exerciseActivity({ stage: 'feedback', items: [exerciseItem()] }),
        }),
        session: summary(id, 'Scope exercise'),
      };
    };
    await model.sendStudyAnswer();
    expect(source.exerciseActions.at(-1)).toMatchObject({
      kind: 'respond',
      answer: 'Because the callback queues.',
      stepId: 'step-ex',
      revision: 1,
    });
    expect(source.exerciseActions.at(-1)).not.toHaveProperty('selection');
    model.dispose();
  });

  test('reasoning drafts stay keyed by part across revise and part changes', async () => {
    const source = new ExerciseSource();
    const model = new ShellModel(source);
    const item = exerciseItem({
      format: 'answer',
      document: documentFor('answer'),
      reasoning: ['First part', 'Second part'],
    });
    const active = exerciseStep({
      exercise: exerciseActivity({
        stage: 'reasoning',
        items: [item],
        part: 0,
      }),
    });
    const id = await startExercise(source, model, active);
    model.updateComposerDraft('first draft');
    source.exerciseScript = (action) => {
      if (action.kind === 'respond') {
        return {
          step: exerciseStep({
            sessionId: id,
            id: 'step-ex',
            revision: action.revision + 1,
            exercise: exerciseActivity({
              stage: 'reasoning',
              items: [item],
              part: 1,
            }),
          }),
          session: summary(id),
        };
      }
      if (action.kind === 'revise') {
        return {
          step: exerciseStep({
            sessionId: id,
            id: 'step-ex',
            revision: action.revision + 1,
            exercise: exerciseActivity({
              stage: 'reasoning',
              items: [item],
              part: action.part,
            }),
          }),
          session: summary(id),
        };
      }
      return {};
    };
    await model.sendStudyAnswer();
    expect(model.study.activeStepFor(id)?.exercise?.part).toBe(1);
    expect(model.composerDraftFor(id)).toBe('');
    model.updateComposerDraft('second draft');
    await model.exerciseControlsFor(id)?.onMove({ kind: 'revise', part: 0 });
    await flush();
    expect(model.study.activeStepFor(id)?.exercise?.part).toBe(0);
    await model.exerciseControlsFor(id)?.onMove({ kind: 'revise', part: 1 });
    await flush();
    expect(model.composerDraftFor(id)).toBe('second draft');
    model.dispose();
  });

  test('returning to an answered test item restores submitted answer and selection', async () => {
    const source = new ExerciseSource();
    const model = new ShellModel(source);
    const baseItems = () => [
      exerciseItem({
        questionId: 'q-answer',
        format: 'answer',
        document: documentFor('answer', 'occ-answer'),
      }),
      exerciseItem({
        questionId: 'q-choice',
        format: 'choice',
        document: documentFor('choice', 'occ-choice'),
        title: 'Choice item',
      }),
    ];
    const base = exerciseStep({
      exercise: exerciseActivity({
        kind: 'test',
        stage: 'answer',
        items: baseItems(),
        index: 0,
      }),
    });
    const id = await startExercise(source, model, base, 'test');
    let index = 0;
    let savedAnswer: string | undefined;
    let savedSelection: string[] | undefined;
    const updatedStep = (revision: number) => {
      const items = baseItems();
      if (savedAnswer !== undefined) items[0]!.answer = savedAnswer;
      if (savedSelection !== undefined) items[1]!.selection = savedSelection;
      return {
        step: exerciseStep({
          sessionId: id,
          id: 'step-ex',
          revision,
          exercise: exerciseActivity({
            kind: 'test',
            stage: 'answer',
            items,
            index,
          }),
        }),
        session: summary(id),
      };
    };
    source.exerciseScript = (action) => {
      if (action.kind === 'navigate') {
        index = action.index;
        return updatedStep(action.revision + 1);
      }
      if (action.kind !== 'respond') return {};
      if (action.selection === undefined) savedAnswer = action.answer;
      else savedSelection = action.selection;
      return updatedStep(action.revision + 1);
    };

    model.updateComposerDraft('answer one');
    await model.sendStudyAnswer();
    expect(source.exerciseActions.at(-1)).toMatchObject({
      kind: 'respond',
      answer: 'answer one',
    });
    expect(model.composerDraftFor(id)).toBe('answer one');

    await model.exerciseControlsFor(id)?.onMove({ kind: 'navigate', index: 1 });
    await flush();
    expect(model.composerDraftFor(id)).toBe('');
    model.exerciseControlsFor(id)?.onSelect(['opt-b']);
    await model.sendStudyAnswer();
    expect(source.exerciseActions.at(-1)).toMatchObject({
      kind: 'respond',
      answer: '',
      selection: ['opt-b'],
    });
    expect(model.exerciseControlsFor(id)?.selection).toEqual(['opt-b']);

    await model.exerciseControlsFor(id)?.onMove({ kind: 'navigate', index: 0 });
    await flush();
    expect(model.composerDraftFor(id)).toBe('answer one');
    expect(model.answerIntentFor(id)?.structured).not.toBe(true);
    await model.exerciseControlsFor(id)?.onMove({ kind: 'navigate', index: 1 });
    await flush();
    expect(model.exerciseControlsFor(id)?.selection).toEqual(['opt-b']);
    expect(model.answerIntentFor(id)).toMatchObject({ structured: true, canSubmit: true });
    model.dispose();
  });

  test('test navigation preserves per-item drafts and selections without auto-submitting', async () => {
    const source = new ExerciseSource();
    const model = new ShellModel(source);
    const first = exerciseItem({
      questionId: 'q-1',
      format: 'choice',
      document: documentFor('choice', 'occ-1'),
    });
    const second = exerciseItem({
      questionId: 'q-2',
      format: 'answer',
      document: documentFor('answer', 'occ-2'),
      title: 'Second',
    });
    const base = exerciseStep({
      exercise: exerciseActivity({
        kind: 'test',
        stage: 'answer',
        items: [first, second],
        index: 0,
      }),
    });
    const id = await startExercise(source, model, base, 'test');
    source.exerciseScript = (action) => {
      if (action.kind !== 'navigate') return {};
      return {
        step: {
          ...base,
          sessionId: id,
          revision: action.revision + 1,
          exercise: { ...base.exercise!, index: action.index },
        },
        session: summary(id),
      };
    };
    const controls = model.exerciseControlsFor(id);
    controls?.onSelect(['opt-a']);
    expect(model.exerciseControlsFor(id)?.selection).toEqual(['opt-a']);

    await model.exerciseControlsFor(id)?.onMove({ kind: 'navigate', index: 1 });
    await flush();
    expect(source.exerciseActions.at(-1)).toMatchObject({
      kind: 'navigate',
      index: 1,
      sessionId: id,
      stepId: 'step-ex',
      revision: 1,
    });
    expect(model.study.activeStepFor(id)?.exercise?.index).toBe(1);
    expect(model.exerciseControlsFor(id)?.selection).toEqual([]);
    model.updateComposerDraft('draft for second');
    expect(model.composerDraftFor(id)).toBe('draft for second');

    await model.exerciseControlsFor(id)?.onMove({ kind: 'navigate', index: 0 });
    await flush();
    expect(model.study.activeStepFor(id)?.exercise?.index).toBe(0);
    expect(model.exerciseControlsFor(id)?.selection).toEqual(['opt-a']);

    await model.exerciseControlsFor(id)?.onMove({ kind: 'navigate', index: 1 });
    await flush();
    expect(model.composerDraftFor(id)).toBe('draft for second');
    expect(source.exerciseActions.filter((action) => action.kind === 'respond')).toHaveLength(0);
    model.dispose();
  });

  test('test Ask shows only procedural clarification and keeps selection and answers hidden', async () => {
    const source = new ExerciseSource();
    const model = new ShellModel(source);
    const active = exerciseStep({
      exercise: exerciseActivity({
        kind: 'test',
        stage: 'answer',
        items: [exerciseItem({ format: 'choice', document: documentFor('choice') })],
      }),
    });
    const id = await startExercise(source, model, active, 'test');
    model.exerciseControlsFor(id)?.onSelect(['opt-b']);
    model.setComposerIntent(id, 'ask');
    model.updateComposerDraft('Give me a hint about the answer');
    await model.send();
    expect(source.sent).toHaveLength(0);
    expect(source.exerciseActions).toHaveLength(1);
    expect(model.exerciseControlsFor(id)?.selection).toEqual(['opt-b']);
    const step = model.study.activeStepFor(id)!;
    expect(model.exerciseNoticeFor(id, step)?.message).toBe(
      'Single choice: select one option, then submit. Answers, hints and verdicts stay hidden until you submit the test.',
    );

    await model.exerciseControlsFor(id)?.onMove({ kind: 'hint' });
    await model.exerciseControlsFor(id)?.onMove({ kind: 'reveal' });
    await flush();
    expect(source.exerciseActions).toHaveLength(1);
    expect(model.exerciseErrorFor(id, step)?.message).toBe(
      'Hints and answers are unavailable during a test.',
    );
    expect(exerciseClarification(step)).toBe(
      'Single choice: select one option, then submit. Answers, hints and verdicts stay hidden until you submit the test.',
    );
    model.dispose();
  });

  test('translates moves, ignores stale clicks and duplicate clicks, and reports refusals safely', async () => {
    const source = new ExerciseSource();
    const model = new ShellModel(source);
    const active = exerciseStep({
      exercise: exerciseActivity({ kind: 'practice', stage: 'worked' }),
    });
    const id = await startExercise(source, model, active);
    const stale = model.exerciseControlsFor(id);
    const pending = deferred<ExerciseResult>();
    source.exerciseScript = (action) => {
      if (action.kind === 'guide') return pending.promise;
      if (action.kind === 'rate') {
        return {
          step: exerciseStep({
            sessionId: id,
            id: 'step-ex',
            phase: 'completed',
            revision: 4,
            outcome: 'correct',
            answer: 'Result',
            exercise: exerciseActivity({
              kind: 'practice',
              stage: 'finished',
              items: [exerciseItem()],
            }),
          }),
          session: summary(id),
        };
      }
      return {};
    };
    stale?.onMove({ kind: 'guide' });
    await flush();
    expect(source.exerciseActions.at(-1)).toMatchObject({
      kind: 'guide',
      sessionId: id,
      operationId: expect.any(String),
      stepId: 'step-ex',
      revision: 1,
    });
    expect(source.exerciseActions).toHaveLength(2);
    expect(model.exerciseControlsFor(id)?.busy).toBe(true);
    stale?.onMove({ kind: 'independent' });
    await flush();
    expect(source.exerciseActions).toHaveLength(2);

    pending.resolve({
      step: exerciseStep({
        sessionId: id,
        id: 'step-ex',
        revision: 2,
        exercise: exerciseActivity({ kind: 'practice', stage: 'scaffold' }),
      }),
      session: summary(id),
    });
    await flush();
    expect(model.exerciseControlsFor(id)?.busy).toBe(false);
    expect(model.study.activeStepFor(id)?.exercise?.stage).toBe('scaffold');

    // A stale closure captured before the revision change cannot submit another move.
    stale?.onMove({ kind: 'independent' });
    await flush();
    expect(source.exerciseActions).toHaveLength(2);

    source.exerciseScript = () => {
      throw new LlmSettingsError({
        code: 'invalid_request',
        message: 'raw engine text',
        retryable: false,
      });
    };
    const controls = model.exerciseControlsFor(id);
    await controls?.onMove({ kind: 'guide' });
    await flush();
    expect(source.exerciseActions).toHaveLength(3);
    expect(model.exerciseErrorFor(id, model.study.activeStepFor(id)!)?.message).not.toContain(
      'raw engine text',
    );
    expect(model.exerciseErrorFor(id, model.study.activeStepFor(id)!)?.title).toBe(
      'Exercise action failed',
    );
    model.dispose();
  });

  test('practice rate completes the step, clears live controls and refreshes learning', async () => {
    const source = new ExerciseSource();
    const learning = new FakeLearning();
    const model = new ShellModel(source);
    model.setStudyLearning(learning);
    const active = exerciseStep({
      exercise: exerciseActivity({
        kind: 'practice',
        stage: 'feedback',
        items: [exerciseItem()],
      }),
    });
    const id = await startExercise(source, model, active);
    source.exerciseScript = (action) => {
      if (action.kind !== 'rate') return {};
      return {
        step: exerciseStep({
          sessionId: id,
          id: 'step-ex',
          phase: 'completed',
          revision: 3,
          outcome: 'correct',
          answer: 'Because it is queued.',
          exercise: exerciseActivity({
            kind: 'practice',
            stage: 'finished',
            items: [
              exerciseItem({
                rating: 'correct',
                feedback: { verdict: 'correct', detail: 'Well reasoned.' },
              }),
            ],
          }),
        }),
        session: summary(id),
      };
    };
    await model.exerciseControlsFor(id)?.onMove({ kind: 'rate', outcome: 'correct' });
    await flush();
    expect(source.exerciseActions.at(-1)).toMatchObject({
      kind: 'rate',
      outcome: 'correct',
      stepId: 'step-ex',
      revision: 1,
    });
    expect(model.study.activeStepFor(id)).toBeNull();
    expect(model.exerciseControlsFor(id)).toBeUndefined();
    expect(model.answerIntentFor(id)).toBeNull();
    expect(model.messagesFor(id).some((message) => message.step?.id === 'step-ex')).toBe(true);
    await flush();
    expect(learning.refreshCount).toBe(1);
    model.dispose();
  });

  test('scaffold and reasoning remain free text, expose client widgets and never request review', async () => {
    const source = new ExerciseSource();
    const model = new ShellModel(source);
    model.updateModelCatalog([{ id: 'model-a', label: 'Model A', status: 'ready' }]);
    const active = exerciseStep({
      exercise: exerciseActivity({
        stage: 'scaffold',
        items: [
          exerciseItem({
            format: 'choice',
            document: documentFor('choice'),
            reasoning: ['First part', 'Second part'],
          }),
        ],
      }),
    });
    model.syncStudyConnection('daemon:a', true);
    const id = await startExercise(source, model, active);
    const step = model.study.activeStepFor(id)!;
    expect(model.answerIntentFor(id)).toMatchObject({ required: true });
    expect(model.answerIntentFor(id)?.structured).not.toBe(true);
    expect(model.composerIntentFor(id)).toBe('answer');
    expect(model.exerciseControlsFor(id)?.widgets).toBe(learningWidgets.supported);
    expect(model.reviewModelIdFor(id)).toBeUndefined();
    expect(model.tutorWorkspaceDisabledReason(id)).toContain('exercise');

    source.exerciseScript = (action) => {
      if (action.kind !== 'revise') return {};
      return {
        step: {
          ...step,
          revision: step.revision + 1,
          exercise: { ...step.exercise!, stage: 'reasoning', part: action.part },
        },
        session: summary(id),
      };
    };
    await model.exerciseControlsFor(id)?.onMove({ kind: 'revise', part: 0 });
    await flush();
    expect(model.answerIntentFor(id)).toMatchObject({ required: true });
    expect(model.answerIntentFor(id)?.structured).not.toBe(true);
    expect(source.sent).toHaveLength(0);
    model.dispose();
  });

  test('masks prior exercise cards that share a test item until final submission', async () => {
    const source = new ExerciseSource();
    const model = new ShellModel(source);
    const id = model.newSession();
    const previous = exerciseStep({
      sessionId: id,
      id: 'step-prior',
      title: 'Prior practice',
      phase: 'completed',
      revision: 4,
      outcome: 'correct',
      answer: 'Prior answer',
      exercise: exerciseActivity({
        kind: 'practice',
        stage: 'finished',
        items: [
          exerciseItem({
            questionId: 'q-1',
            answer: 'Prior answer',
            feedback: { verdict: 'correct', reference: 'Reference solution' },
          }),
        ],
      }),
    });
    const other = exerciseStep({
      sessionId: id,
      id: 'step-other',
      title: 'Other practice',
      phase: 'completed',
      revision: 2,
      outcome: 'incorrect',
      exercise: exerciseActivity({
        kind: 'practice',
        stage: 'finished',
        items: [exerciseItem({ questionId: 'q-other', questionRevision: 9 })],
      }),
    });
    source.explicitTranscripts.set(id, {
      id,
      title: 'Exercise',
      messages: [
        { id: 'msg-prior', role: 'study', text: 'Prior practice', step: previous },
        { id: 'msg-chat', role: 'learner', text: 'Keep this message' },
        { id: 'msg-other', role: 'study', text: 'Other practice', step: other },
      ],
      hasOlder: false,
    });
    await model.loadSession(id);

    const activeTest = exerciseStep({
      sessionId: id,
      id: 'step-test',
      title: 'Mixed test',
      revision: 1,
      exercise: exerciseActivity({
        kind: 'test',
        stage: 'answer',
        items: [exerciseItem({ questionId: 'q-1', questionRevision: 1 })],
      }),
    });
    source.exerciseScript = (action) => {
      if (action.kind !== 'test') return {};
      return { step: activeTest, session: summary(id) };
    };
    await model.exerciseAction({
      sessionId: id,
      operationId: 'op-test',
      kind: 'test',
      count: 1,
    });
    const displayed = model.messagesFor(id);
    expect(displayed.some((message) => message.id === 'msg-prior')).toBe(false);
    expect(displayed.some((message) => message.id === 'msg-chat')).toBe(true);
    expect(displayed.some((message) => message.id === 'msg-other')).toBe(true);
    expect(displayed.some((message) => message.step?.id === 'step-test')).toBe(true);
    // Stored objects remain untouched for history and post-submission review.
    expect(previous.exercise?.items[0]?.answer).toBe('Prior answer');

    source.exerciseScript = (action) => {
      if (action.kind !== 'finishTest') return {};
      return {
        step: {
          ...activeTest,
          revision: 2,
          exercise: { ...activeTest.exercise!, stage: 'summary' },
        },
        session: summary(id),
      };
    };
    await model.exerciseControlsFor(id)?.onMove({ kind: 'finishTest', acceptGaps: true });
    await flush();
    const afterFinal = model.messagesFor(id);
    expect(afterFinal.some((message) => message.id === 'msg-prior')).toBe(true);
    model.dispose();
  });

  test('snapshot restores an active exercise step and finished snapshot removes live controls', async () => {
    const source = new ExerciseSource();
    const model = new ShellModel(source);
    const id = model.newSession();
    const active = exerciseStep({ sessionId: id, id: 'step-snapshot', revision: 3 });
    source.explicitTranscripts.set(id, {
      id,
      title: 'Exercise',
      messages: [],
      activeStep: active,
      hasOlder: false,
    });
    await model.loadSession(id);
    expect(model.study.activeStepFor(id)?.id).toBe('step-snapshot');
    expect(model.exerciseControlsFor(id)).toMatchObject({ stepId: 'step-snapshot', revision: 3 });

    const finished = exerciseStep({
      sessionId: id,
      id: 'step-snapshot',
      revision: 4,
      phase: 'skipped',
      exercise: exerciseActivity({
        kind: 'test',
        stage: 'finished',
        items: [exerciseItem()],
      }),
    });
    source.explicitTranscripts.set(id, {
      id,
      title: 'Exercise',
      messages: [{ id: 'msg-finished', role: 'study', text: 'Mixed test', step: finished }],
      hasOlder: false,
    });
    await model.loadSession(id);
    expect(model.study.activeStepFor(id)).toBeNull();
    expect(model.exerciseControlsFor(id)).toBeUndefined();
    expect(model.answerIntentFor(id)).toBeNull();
    model.dispose();
  });

  test('refused gap submission keeps local work and displays a bounded error', async () => {
    const source = new ExerciseSource();
    const model = new ShellModel(source);
    const active = exerciseStep({
      exercise: exerciseActivity({
        kind: 'test',
        stage: 'answer',
        items: [exerciseItem({ format: 'answer' })],
      }),
    });
    const id = await startExercise(source, model, active, 'test');
    model.updateComposerDraft('my prediction');
    source.exerciseScript = () => {
      throw new LlmSettingsError({
        code: 'invalid_request',
        message: 'unanswered gap warning required',
        retryable: false,
      });
    };
    await model.exerciseControlsFor(id)?.onMove({ kind: 'finishTest' });
    await flush();
    const step = model.study.activeStepFor(id)!;
    expect(step.exercise?.stage).toBe('answer');
    expect(model.composerDraftFor(id)).toBe('my prediction');
    expect(model.exerciseErrorFor(id, step)?.message).not.toContain('gap warning required');
    model.dispose();
  });

  test('syncs active exercise steps on reconnect and clears busy on connection loss', async () => {
    const source = new ExerciseSource();
    const model = new ShellModel(source);
    const active = exerciseStep({
      exercise: exerciseActivity({ kind: 'practice', stage: 'answer' }),
    });
    model.syncStudyConnection('daemon:a', true);
    const id = await startExercise(source, model, active);
    const submitted = deferred<ExerciseResult>();
    source.exerciseScript = () => submitted.promise;
    model.updateComposerDraft('answer draft');
    const sending = model.sendStudyAnswer();
    await flush();
    expect(model.exerciseBusyFor(id)).toBe(true);
    model.syncStudyConnection('daemon:a', false);
    expect(model.exerciseBusyFor(id)).toBe(false);
    expect(model.exerciseErrorFor(id, model.study.activeStepFor(id)!)?.title).toBe(
      'Connection lost',
    );
    expect(model.composerDraftFor(id)).toBe('answer draft');

    const synced = exerciseStep({
      sessionId: id,
      id: 'step-ex',
      revision: 5,
      exercise: exerciseActivity({ kind: 'practice', stage: 'feedback' }),
    });
    source.activeScript = () => ({ step: synced, session: summary(id) });
    model.syncStudyConnection('daemon:a', true);
    await flush();
    expect(source.activeLookups.some((args) => args.sessionId === id)).toBe(true);
    expect(model.study.activeStepFor(id)).toMatchObject({ revision: 5 });
    submitted.resolve({});
    await sending;
    expect(model.exerciseBusyFor(id)).toBe(false);
    model.dispose();
  });
});

describe('ExerciseController helper edge cases', () => {
  test('describes format and stage procedural clarification without leaks', () => {
    const testChoice = exerciseStep({
      exercise: exerciseActivity({
        kind: 'test',
        stage: 'answer',
        items: [exerciseItem({ format: 'choice', document: documentFor('choice') })],
      }),
    });
    expect(exerciseClarification(testChoice)).toBe(
      'Single choice: select one option, then submit. Answers, hints and verdicts stay hidden until you submit the test.',
    );
    const testOrdering = exerciseStep({
      exercise: exerciseActivity({
        kind: 'test',
        stage: 'answer',
        items: [exerciseItem({ format: 'ordering', document: documentFor('ordering') })],
      }),
    });
    expect(exerciseClarification(testOrdering)).toContain(
      'Ordering: arrange all steps in the required order, then submit.',
    );
    const scaffold = exerciseStep({
      exercise: exerciseActivity({ kind: 'practice', stage: 'scaffold' }),
    });
    expect(exerciseClarification(scaffold)).toBe(
      'Scaffold: fill in the missing step in your own words, then submit. Use Show hint for help.',
    );
    expect(learningAnswer(documentFor('choice'), ['opt-a'])).toBeDefined();
    expect(learningAnswer(documentFor('ordering'), ['opt-a'])).toBeUndefined();
  });
});
