// New file (not derived from Paseo): window-local exercise drafts, selections, action routing and
// notices above the daemon exercise RPC. Committed step/session projections stay in StudyController.

import {
  EXERCISE_ANSWER_MAX_LENGTH,
  EXERCISE_REASON_MAX_LENGTH,
  EXERCISE_SCAFFOLD_ANSWER_MAX_LENGTH,
  learningAnswer,
  type ExerciseAction,
  type ExerciseActivity,
  type ExerciseItem,
  type ExerciseMove,
  type ExerciseResult,
  type ExerciseStage,
  type StudyStep,
} from '@ophinion/protocol/llm';
import type { ExerciseCommand, ExerciseControls } from '@ophinion/ui';
import { actionBound, makeObservable, observable, runInAction } from 'mobx';
import { learningWidgets } from './learning-widgets';
import { chatId } from './session-history';

export const EXERCISE_UNAVAILABLE_ERROR =
  'The question bank is not connected. Connect to the daemon and try again.';
export const EXERCISE_BUSY_REASON = 'Wait for the current exercise action to finish.';
export const EXERCISE_NOTICE_TITLE = 'Exercise notice';
export const EXERCISE_CLARIFICATION_TITLE = 'Clarification';
export const EXERCISE_FAILED_MESSAGE =
  'The exercise action could not be confirmed. Check the connection and try again.';
export const EXERCISE_CHANGED_MESSAGE =
  'This exercise changed or is no longer available. Refresh and try again.';
export const EXERCISE_CONNECTION_LOST_MESSAGE =
  'The exercise action was interrupted. Reconnect and check the exercise before trying again.';
export const EXERCISE_HINT_IN_TEST_MESSAGE = 'Hints and answers are unavailable during a test.';
export const EXERCISE_ANSWER_REQUIRED_MESSAGE = 'Enter an answer before submitting.';
export const EXERCISE_SELECTION_REQUIRED_MESSAGE = 'Complete your selection before submitting.';

const ANSWER_STAGES: ReadonlySet<ExerciseStage> = new Set(['answer', 'reasoning', 'scaffold']);
const FINISHED_STAGES: ReadonlySet<ExerciseStage> = new Set(['finished', 'cancelled']);

export interface ExerciseNotice {
  readonly title: string;
  readonly message: string;
}

export interface ExerciseAnswerState {
  readonly structured: boolean;
  readonly required: boolean;
  readonly label?: string;
  readonly canSubmit: boolean;
  readonly submitReason: string | null;
}

export interface ExerciseControllerOptions {
  readonly activeStep: (sessionId: string) => StudyStep | null;
  readonly send: (action: ExerciseAction) => Promise<ExerciseResult>;
  readonly unavailableReason?: () => string | null;
  readonly externalBusy?: (sessionId: string) => boolean;
  readonly makeId?: (prefix: 'operation') => string;
}

interface ExerciseBusyState {
  readonly stepId: string;
  readonly revision: number;
  readonly kind: ExerciseMove['kind'];
}

interface ExerciseFeedbackState extends ExerciseNotice {
  readonly stepId: string;
  readonly revision: number;
  readonly error: boolean;
}

function currentItem(activity: ExerciseActivity): ExerciseItem | undefined {
  if (activity.index < 0 || activity.index >= activity.items.length) return undefined;
  return activity.items[activity.index];
}

export function isActiveExerciseStep(step: StudyStep | null): step is StudyStep {
  if (step === null || step.exercise === undefined || step.readOnly === true) return false;
  if (step.phase !== 'awaiting_answer') return false;
  return !FINISHED_STAGES.has(step.exercise.stage);
}

export function exerciseStageAcceptsAnswer(stage: ExerciseStage): boolean {
  return ANSWER_STAGES.has(stage);
}

function orderingWidgetSupported(item: ExerciseItem): boolean {
  const block = item.document.blocks.find((candidate) => candidate.kind === 'ordering');
  if (block === undefined || block.kind !== 'ordering') return false;
  const reference = `${block.widget.owner}/${block.widget.name}@${block.widget.version}`;
  return learningWidgets.supported.includes(reference);
}

function supportsStructuredAnswer(item: ExerciseItem): boolean {
  if (item.format === 'answer') return false;
  if (item.format === 'ordering') return orderingWidgetSupported(item);
  return true;
}

function isStructuredAnswerStage(step: StudyStep): boolean {
  const activity = step.exercise;
  if (activity === undefined || activity.stage !== 'answer') return false;
  const item = currentItem(activity);
  return item !== undefined && supportsStructuredAnswer(item);
}

function reasoningPart(activity: ExerciseActivity, item: ExerciseItem): number {
  const part = Math.trunc(activity.part);
  if (!Number.isFinite(part) || part < 0) return 0;
  return item.reasoning.length === 0 ? 0 : Math.min(part, item.reasoning.length - 1);
}

function answerLimit(stage: ExerciseStage): number {
  if (stage === 'reasoning') return EXERCISE_REASON_MAX_LENGTH;
  if (stage === 'scaffold') return EXERCISE_SCAFFOLD_ANSWER_MAX_LENGTH;
  return EXERCISE_ANSWER_MAX_LENGTH;
}

function selectionLabel(item: ExerciseItem): string | undefined {
  for (const block of item.document.blocks) {
    if (block.kind === 'choice' || block.kind === 'multiChoice' || block.kind === 'ordering') {
      const label = block.label.trim();
      if (label.length > 0) return label;
    }
  }
  return undefined;
}

function sameSelection(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function failureMessage(error: unknown): string {
  if (error instanceof Error && error.message === EXERCISE_UNAVAILABLE_ERROR) {
    return EXERCISE_UNAVAILABLE_ERROR;
  }
  if (typeof error === 'object' && error !== null && 'envelope' in error) {
    const envelope = error.envelope;
    if (
      typeof envelope === 'object' &&
      envelope !== null &&
      'code' in envelope &&
      typeof envelope.code === 'string'
    ) {
      const { code } = envelope;
      if (code === 'unavailable' || code === 'unauthorized' || code === 'permission_denied') {
        return 'Connect to the daemon to continue.';
      }
      if (
        code === 'conflict' ||
        code === 'not_found' ||
        code === 'invalid_request' ||
        code === 'rejected' ||
        code === 'too_large' ||
        code === 'unsupported'
      ) {
        return EXERCISE_CHANGED_MESSAGE;
      }
    }
  }
  return EXERCISE_FAILED_MESSAGE;
}

/**
 * Local procedural clarification for Ask during an active exercise. Never includes answers,
 * hints, references or verdicts; tests receive only procedure and withheld-result guidance.
 */
export function exerciseClarification(step: StudyStep): string {
  const activity = step.exercise;
  if (activity === undefined) return '';
  const item = currentItem(activity);
  const test = activity.kind === 'test';
  const suffix = test
    ? ' Answers, hints and verdicts stay hidden until you submit the test.'
    : ' Use the card actions for a hint or reveal.';
  switch (activity.stage) {
    case 'answer': {
      const format = item?.format ?? 'answer';
      if (format === 'choice') return `Single choice: select one option, then submit.${suffix}`;
      if (format === 'multiChoice')
        return `Multiple selection: select every option that applies, then submit.${suffix}`;
      if (format === 'ordering')
        return `Ordering: arrange all steps in the required order, then submit.${suffix}`;
      return `Write your answer, then submit.${suffix}`;
    }
    case 'reasoning':
      return test
        ? `Reasoning: explain your thinking for this part in your own words, then submit.${suffix}`
        : 'Reasoning: explain this part in your own words, then submit.';
    case 'scaffold':
      return 'Scaffold: fill in the missing step in your own words, then submit. Use Show hint for help.';
    case 'worked':
      return 'Worked example: read the worked example, then continue with the scaffold when ready.';
    case 'feedback':
      return 'Feedback: review the explanation, then confirm a rating or choose another action.';
    case 'summary':
      return 'Test summary: review the answered and unanswered items, then choose Review answers or finish the test.';
    case 'review':
      return 'Review: compare your answer with the reference, then confirm a rating or dismiss the item.';
    case 'finished':
    case 'cancelled':
      return 'This exercise is finished.';
  }
}

export class ExerciseController {
  readonly drafts = observable.map<string, string>();
  readonly selections = observable.map<string, readonly string[]>(undefined, { deep: false });
  private readonly busyStates = observable.map<string, ExerciseBusyState>(undefined, {
    deep: false,
  });
  private readonly feedback = observable.map<string, ExerciseFeedbackState>(undefined, {
    deep: false,
  });
  private readonly draftRevisions = new Map<string, number>();
  private readonly tokens = new Map<string, number>();
  private readonly options: ExerciseControllerOptions;
  private disposed = false;

  constructor(options: ExerciseControllerOptions) {
    this.options = options;
    makeObservable(this, {
      clearSession: actionBound,
      clearAll: actionBound,
      setComposerDraft: actionBound,
      select: actionBound,
      showClarification: actionBound,
      noteConnectionLost: actionBound,
      dispose: actionBound,
      revive: actionBound,
    });
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  private key(
    sessionId: string,
    step: StudyStep,
    activity: ExerciseActivity,
    item: ExerciseItem,
    stage: ExerciseStage,
    part: number,
  ): string {
    const index = activity.items.indexOf(item);
    return [sessionId, step.id, item.questionId, item.questionRevision, index, stage, part].join(
      '\u0000',
    );
  }

  private keyForCurrent(
    sessionId: string,
    step: StudyStep,
  ): {
    readonly key: string;
    readonly stage: ExerciseStage;
    readonly part: number;
    readonly item: ExerciseItem;
  } | null {
    const activity = step.exercise;
    if (activity === undefined) return null;
    const item = currentItem(activity);
    if (item === undefined) return null;
    const stage = activity.stage;
    const part = stage === 'reasoning' ? reasoningPart(activity, item) : 0;
    return {
      key: this.key(sessionId, step, activity, item, stage, part),
      stage,
      part,
      item,
    };
  }

  private isCurrentStep(sessionId: string, step: StudyStep): boolean {
    const current = this.options.activeStep(sessionId);
    return (
      current !== null &&
      current.id === step.id &&
      current.revision === step.revision &&
      isActiveExerciseStep(current)
    );
  }

  isBusy(sessionId: string): boolean {
    return this.busyStates.has(sessionId);
  }

  isSubmitting(sessionId: string): boolean {
    return this.busyStates.get(sessionId)?.kind === 'respond';
  }

  widgets(): readonly string[] {
    return learningWidgets.supported;
  }

  controlsFor(sessionId: string, step: StudyStep): ExerciseControls | undefined {
    if (!isActiveExerciseStep(step) || step.exercise === undefined) return undefined;
    return {
      stepId: step.id,
      revision: step.revision,
      busy: this.isBusy(sessionId) || this.options.externalBusy?.(sessionId) === true,
      widgets: this.widgets(),
      selection: this.selectionFor(sessionId, step),
      onSelect: (ids) => this.select(sessionId, step, ids),
      onMove: (command) => {
        void this.move(sessionId, step, command);
      },
    };
  }

  draftFor(sessionId: string, step: StudyStep): string {
    if (!isActiveExerciseStep(step) || step.exercise === undefined) return '';
    const target = this.keyForCurrent(sessionId, step);
    if (target === null) return '';
    if (this.drafts.has(target.key)) return this.drafts.get(target.key) ?? '';
    if (target.stage === 'answer') return target.item.answer ?? '';
    if (target.stage === 'reasoning') return target.item.reasons[target.part] ?? '';
    if (target.stage === 'scaffold') return step.exercise.scaffoldAnswer ?? '';
    return '';
  }

  setComposerDraft(sessionId: string, step: StudyStep, text: string): void {
    if (this.disposed || !isActiveExerciseStep(step) || !this.isCurrentStep(sessionId, step)) {
      return;
    }
    const target = this.keyForCurrent(sessionId, step);
    if (target === null || !exerciseStageAcceptsAnswer(target.stage)) return;
    if (this.draftFor(sessionId, step) === text && this.drafts.has(target.key)) return;
    runInAction(() => {
      this.drafts.set(target.key, text);
      this.draftRevisions.set(target.key, (this.draftRevisions.get(target.key) ?? 0) + 1);
      this.clearFeedback(sessionId);
    });
  }

  selectionFor(sessionId: string, step: StudyStep): readonly string[] {
    const activity = step.exercise;
    if (activity === undefined) return [];
    const item = currentItem(activity);
    if (item === undefined) return [];
    const index = activity.items.indexOf(item);
    const key = [
      sessionId,
      step.id,
      item.questionId,
      item.questionRevision,
      index,
      'answer',
      0,
    ].join('\u0000');
    if (this.selections.has(key)) return this.selections.get(key) ?? [];
    return item.selection ?? [];
  }

  select(sessionId: string, step: StudyStep, ids: readonly string[]): void {
    if (this.disposed || !isActiveExerciseStep(step) || !this.isCurrentStep(sessionId, step)) {
      return;
    }
    if (!isStructuredAnswerStage(step) || this.isBusy(sessionId)) return;
    if (this.options.externalBusy?.(sessionId) === true) return;
    const target = this.keyForCurrent(sessionId, step);
    if (target === null) return;
    const key = [
      sessionId,
      step.id,
      target.item.questionId,
      target.item.questionRevision,
      step.exercise?.items.indexOf(target.item) ?? 0,
      'answer',
      0,
    ].join('\u0000');
    const next = Object.freeze([...new Set(ids)]);
    if (this.selections.has(key) && sameSelection(this.selections.get(key) ?? [], next)) return;
    runInAction(() => {
      this.selections.set(key, next);
      this.clearFeedback(sessionId);
    });
  }

  private gateReason(sessionId: string): string | null {
    if (this.disposed) return EXERCISE_UNAVAILABLE_ERROR;
    const unavailable = this.options.unavailableReason?.();
    if (unavailable !== undefined && unavailable !== null) return unavailable;
    if (this.isBusy(sessionId)) return EXERCISE_BUSY_REASON;
    if (this.options.externalBusy?.(sessionId) === true) {
      return 'Wait for the current study action to finish.';
    }
    return null;
  }

  answerIntentState(sessionId: string, step: StudyStep): ExerciseAnswerState | null {
    if (!isActiveExerciseStep(step) || step.exercise === undefined) return null;
    const target = this.keyForCurrent(sessionId, step);
    if (target === null || !exerciseStageAcceptsAnswer(target.stage)) return null;
    const gate = this.gateReason(sessionId);
    if (target.stage === 'answer' && supportsStructuredAnswer(target.item)) {
      const selection = this.selectionFor(sessionId, step);
      const complete = learningAnswer(target.item.document, selection) !== undefined;
      const label = selectionLabel(target.item);
      return {
        structured: true,
        required: true,
        ...(label === undefined ? {} : { label }),
        canSubmit: gate === null && complete,
        submitReason: gate ?? (complete ? null : EXERCISE_SELECTION_REQUIRED_MESSAGE),
      };
    }
    const draft = this.draftFor(sessionId, step);
    const limit = answerLimit(target.stage);
    const required = !(step.mode === 'diagnostic' && target.stage === 'reasoning');
    const tooLong = draft.length > limit;
    return {
      structured: false,
      required,
      canSubmit: gate === null && !tooLong && (!required || draft.trim().length > 0),
      submitReason: gate ?? (tooLong ? `Keep your answer to ${limit} characters or fewer.` : null),
    };
  }

  private nextId(prefix: 'operation'): string {
    return this.options.makeId ? this.options.makeId(prefix) : chatId(prefix);
  }

  private clearFeedback(sessionId: string): void {
    this.feedback.delete(sessionId);
  }

  private setFeedback(
    sessionId: string,
    step: StudyStep,
    feedback: ExerciseNotice,
    error: boolean,
  ): void {
    this.feedback.set(sessionId, {
      ...feedback,
      stepId: step.id,
      revision: step.revision,
      error,
    });
  }

  errorFor(sessionId: string, step: StudyStep): ExerciseNotice | null {
    const entry = this.feedback.get(sessionId);
    if (entry === undefined || !entry.error) return null;
    if (entry.stepId !== step.id || entry.revision !== step.revision) return null;
    return { title: entry.title, message: entry.message };
  }

  noticeFor(sessionId: string, step: StudyStep): ExerciseNotice | null {
    const entry = this.feedback.get(sessionId);
    if (entry === undefined || entry.error) return null;
    if (entry.stepId !== step.id || entry.revision !== step.revision) return null;
    return { title: entry.title, message: entry.message };
  }

  showClarification(sessionId: string, step: StudyStep, message: string): void {
    if (this.disposed || !isActiveExerciseStep(step)) return;
    if (message.trim().length === 0) return;
    runInAction(() => {
      this.setFeedback(
        sessionId,
        step,
        { title: EXERCISE_CLARIFICATION_TITLE, message: message.trim() },
        false,
      );
    });
  }

  private showResultNotice(sessionId: string, step: StudyStep, result: ExerciseResult): void {
    const notice = result.notice?.trim();
    if (notice === undefined || notice.length === 0) return;
    const activityNotice = result.step?.exercise?.notice?.trim();
    if (activityNotice === notice) return;
    const target = result.step ?? step;
    this.setFeedback(sessionId, target, { title: EXERCISE_NOTICE_TITLE, message: notice }, false);
  }

  private clearStepLocal(sessionId: string, stepId: string): void {
    const prefix = `${sessionId}\u0000${stepId}\u0000`;
    for (const key of Array.from(this.drafts.keys())) {
      if (key.startsWith(prefix)) this.drafts.delete(key);
    }
    for (const key of Array.from(this.selections.keys())) {
      if (key.startsWith(prefix)) this.selections.delete(key);
    }
    for (const key of Array.from(this.draftRevisions.keys())) {
      if (key.startsWith(prefix)) this.draftRevisions.delete(key);
    }
  }

  private clearReasoningDraftsFrom(sessionId: string, stepId: string, fromPart: number): void {
    const prefix = `${sessionId}\u0000${stepId}\u0000`;
    for (const key of Array.from(this.drafts.keys())) {
      if (!key.startsWith(prefix)) continue;
      const fields = key.split('\u0000');
      if (fields[5] !== 'reasoning') continue;
      if (Number(fields[6]) < fromPart) continue;
      this.drafts.delete(key);
      this.draftRevisions.delete(key);
    }
  }

  private async performAction(
    sessionId: string,
    step: StudyStep,
    action: ExerciseMove,
    onSuccess?: (result: ExerciseResult) => void,
  ): Promise<boolean> {
    if (this.disposed || this.isBusy(sessionId)) return false;
    const token = (this.tokens.get(sessionId) ?? 0) + 1;
    this.tokens.set(sessionId, token);
    runInAction(() => {
      this.busyStates.set(sessionId, {
        stepId: step.id,
        revision: step.revision,
        kind: action.kind,
      });
      this.clearFeedback(sessionId);
    });
    try {
      const result = await this.options.send(action);
      if (this.disposed || this.tokens.get(sessionId) !== token) return false;
      runInAction(() => {
        this.busyStates.delete(sessionId);
        onSuccess?.(result);
        this.showResultNotice(sessionId, step, result);
      });
      return true;
    } catch (error) {
      if (this.disposed || this.tokens.get(sessionId) !== token) return false;
      runInAction(() => {
        this.busyStates.delete(sessionId);
        this.setFeedback(
          sessionId,
          step,
          { title: 'Exercise action failed', message: failureMessage(error) },
          true,
        );
      });
      return false;
    }
  }

  async move(sessionId: string, step: StudyStep, command: ExerciseCommand): Promise<void> {
    if (!isActiveExerciseStep(step) || step.exercise === undefined) return;
    if (this.disposed || this.isBusy(sessionId)) return;
    if (!this.isCurrentStep(sessionId, step)) return;
    if (this.options.externalBusy?.(sessionId) === true) return;
    if (step.exercise.kind === 'test' && (command.kind === 'hint' || command.kind === 'reveal')) {
      runInAction(() => {
        this.setFeedback(
          sessionId,
          step,
          { title: 'Unavailable in test', message: EXERCISE_HINT_IN_TEST_MESSAGE },
          true,
        );
      });
      return;
    }
    const unavailable = this.options.unavailableReason?.();
    if (unavailable !== undefined && unavailable !== null) {
      runInAction(() => {
        this.setFeedback(
          sessionId,
          step,
          { title: 'Exercise unavailable', message: unavailable },
          true,
        );
      });
      return;
    }
    const action: ExerciseMove = {
      ...command,
      sessionId,
      operationId: this.nextId('operation'),
      stepId: step.id,
      revision: step.revision,
    };
    await this.performAction(sessionId, step, action, (result) => {
      if (command.kind === 'retry' || this.finalStepReached(step, result.step)) {
        this.clearStepLocal(sessionId, step.id);
      }
    });
  }

  private finalStepReached(step: StudyStep, nextStep: StudyStep | undefined): boolean {
    if (nextStep === undefined) return false;
    return (
      nextStep.id !== step.id ||
      nextStep.phase === 'completed' ||
      nextStep.phase === 'skipped' ||
      nextStep.exercise?.stage === 'finished' ||
      nextStep.exercise?.stage === 'cancelled'
    );
  }

  private reportSubmitRefusal(
    sessionId: string,
    step: StudyStep,
    target: { readonly key: string; readonly stage: ExerciseStage },
    state: ExerciseAnswerState,
  ): void {
    const gate = this.gateReason(sessionId);
    if (gate === EXERCISE_BUSY_REASON || gate === 'Wait for the current study action to finish.') {
      return;
    }
    if (gate !== null) {
      runInAction(() => {
        this.setFeedback(sessionId, step, { title: 'Exercise unavailable', message: gate }, true);
      });
      return;
    }
    const feedback = state.structured
      ? { title: 'Selection required', message: EXERCISE_SELECTION_REQUIRED_MESSAGE }
      : {
          title: 'Answer required',
          message:
            this.draftFor(sessionId, step).length > answerLimit(target.stage)
              ? `Keep your answer to ${answerLimit(target.stage)} characters or fewer.`
              : EXERCISE_ANSWER_REQUIRED_MESSAGE,
        };
    runInAction(() => {
      this.setFeedback(sessionId, step, feedback, true);
    });
  }

  async submit(sessionId: string, step: StudyStep): Promise<boolean> {
    if (!isActiveExerciseStep(step) || step.exercise === undefined) return false;
    if (!this.isCurrentStep(sessionId, step)) return false;
    const target = this.keyForCurrent(sessionId, step);
    if (target === null || !exerciseStageAcceptsAnswer(target.stage)) return false;
    const state = this.answerIntentState(sessionId, step);
    if (state === null) return false;
    if (!state.canSubmit) {
      this.reportSubmitRefusal(sessionId, step, target, state);
      return false;
    }
    const structured = state.structured;
    const draft = structured ? '' : this.draftFor(sessionId, step);
    const selection = structured ? [...this.selectionFor(sessionId, step)] : undefined;
    const draftRevision = this.draftRevisions.get(target.key) ?? 0;
    const selectionKey = structured ? target.key : null;
    const action: ExerciseMove = {
      sessionId,
      operationId: this.nextId('operation'),
      kind: 'respond',
      stepId: step.id,
      revision: step.revision,
      answer: draft,
      ...(selection === undefined ? {} : { selection }),
    };
    return this.performAction(sessionId, step, action, (result) => {
      const currentDraftRevision = this.draftRevisions.get(target.key) ?? 0;
      if (!structured && currentDraftRevision === draftRevision) {
        this.drafts.delete(target.key);
        this.draftRevisions.set(target.key, currentDraftRevision + 1);
      }
      if (structured && selectionKey !== null && selection !== undefined) {
        const currentSelection = this.selections.get(selectionKey) ?? [];
        if (sameSelection(currentSelection, selection)) this.selections.delete(selectionKey);
      }
      if (this.finalStepReached(step, result.step)) {
        this.clearStepLocal(sessionId, step.id);
        return;
      }
      if (result.step?.exercise?.stage === 'reasoning') {
        this.clearReasoningDraftsFrom(sessionId, step.id, result.step.exercise.part);
      }
    });
  }

  noteConnectionLost(): void {
    if (this.disposed) return;
    runInAction(() => {
      for (const [sessionId, busy] of Array.from(this.busyStates.entries())) {
        this.tokens.set(sessionId, (this.tokens.get(sessionId) ?? 0) + 1);
        this.feedback.set(sessionId, {
          title: 'Connection lost',
          message: EXERCISE_CONNECTION_LOST_MESSAGE,
          stepId: busy.stepId,
          revision: busy.revision,
          error: true,
        });
      }
      this.busyStates.clear();
    });
  }

  clearSession(sessionId: string): void {
    if (this.disposed) return;
    const prefix = `${sessionId}\u0000`;
    for (const key of Array.from(this.drafts.keys())) {
      if (key.startsWith(prefix)) this.drafts.delete(key);
    }
    for (const key of Array.from(this.selections.keys())) {
      if (key.startsWith(prefix)) this.selections.delete(key);
    }
    for (const key of Array.from(this.draftRevisions.keys())) {
      if (key.startsWith(prefix)) this.draftRevisions.delete(key);
    }
    this.busyStates.delete(sessionId);
    this.feedback.delete(sessionId);
    this.tokens.set(sessionId, (this.tokens.get(sessionId) ?? 0) + 1);
  }

  clearAll(): void {
    if (this.disposed) return;
    const sessions = new Set<string>([
      ...Array.from(this.drafts.keys()).map((key) => key.split('\u0000')[0] ?? ''),
      ...Array.from(this.selections.keys()).map((key) => key.split('\u0000')[0] ?? ''),
      ...Array.from(this.busyStates.keys()),
      ...Array.from(this.feedback.keys()),
    ]);
    for (const sessionId of sessions)
      this.tokens.set(sessionId, (this.tokens.get(sessionId) ?? 0) + 1);
    this.drafts.clear();
    this.selections.clear();
    this.draftRevisions.clear();
    this.busyStates.clear();
    this.feedback.clear();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const sessionId of Array.from(this.busyStates.keys())) {
      this.tokens.set(sessionId, (this.tokens.get(sessionId) ?? 0) + 1);
    }
    this.busyStates.clear();
  }

  revive(): void {
    if (!this.disposed) return;
    this.disposed = false;
  }
}
