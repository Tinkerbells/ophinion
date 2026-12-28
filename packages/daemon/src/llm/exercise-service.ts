import { randomUUID } from 'node:crypto';
import type { ExerciseModeContribution } from '@ophinion/plugin-host';
import {
  EXERCISE_ITEMS_MAX,
  type ExerciseAction,
  type ExerciseActivity,
  type ExerciseItem,
  type ExerciseMove,
  type ExercisePin,
  type ExercisePreview,
  type ExerciseRating,
  type ExerciseResult,
  type StudyStep,
} from '@ophinion/protocol/llm';
import type { WriteSql } from '../database/index.js';
import type { LearningCore, StudyReceiptSummary } from '../learning/index.js';
import type { ChatSessionCoordinator } from './chat-coordinator.js';
import { maskTestHistoryStep, redactWithdrawnStep, type ChatSessionStore } from './chat-store.js';
import { GatewayError } from './errors.js';
import type { ExerciseBank } from './exercise-bank.js';
import {
  advanceReview,
  createExerciseItem,
  moveExercise,
  startExercise,
} from './exercise-engine.js';
import type { ExerciseGenerationService } from './exercise-generation.js';
import { mapSyncRejection } from './study-service.js';
import { canonicalJson, sha256Hex } from './task-store.js';

type Start = Extract<ExerciseAction, { kind: 'start' | 'test' }>;
type Active = StudyStep & { exercise: ExerciseActivity };
interface Options {
  bank: ExerciseBank;
  generation: ExerciseGenerationService;
  store: ChatSessionStore;
  chat: ChatSessionCoordinator;
  learning: LearningCore;
  redactText(text: string): string;
  modes(): readonly ExerciseModeContribution[];
}

function refuse(message: string): never {
  throw new GatewayError({ code: 'conflict', message });
}
function pinOf({ questionId, questionRevision }: ExercisePin): ExercisePin {
  return { questionId, questionRevision };
}
function current(activity: ExerciseActivity): ExerciseItem {
  return activity.items[activity.index]!;
}
function canRate(activity: ExerciseActivity): boolean {
  return activity.kind === 'practice' ? activity.stage === 'feedback' : activity.stage === 'review';
}
function withheld(activity: ExerciseActivity): boolean {
  return (
    activity.kind === 'test' && (activity.stage === 'answer' || activity.stage === 'reasoning')
  );
}
function operation(action: ExerciseAction): string {
  return 'exercise:' + sha256Hex(canonicalJson(action));
}
function releasedSolutions(move: ExerciseMove, next: ExerciseActivity): ExerciseItem[] {
  if (move.kind === 'finishTest')
    return next.items.filter((item) => item.feedback?.reference !== undefined);
  if (move.kind === 'reveal') return [current(next)];
  if (
    move.kind === 'respond' &&
    next.stage === 'feedback' &&
    current(next).feedback?.reference !== undefined
  )
    return [current(next)];
  return [];
}

function receiptId(step: Active): string {
  // Keep the manual study receipt namespace separate, even for single-question practice.
  return `${step.id}:${step.exercise.index}`;
}
function transition(step: Active, exercise: ExerciseActivity): Active {
  return {
    ...step,
    exercise,
    revision: step.revision + 1,
    phase:
      exercise.stage === 'cancelled' || exercise.stage === 'finished'
        ? 'skipped'
        : 'awaiting_answer',
  };
}
function rated(step: Active, outcome: ExerciseRating, syncId: number): Active {
  const next = transition(step, advanceReview(step.exercise, outcome));
  return next.exercise.kind === 'test' ? next : { ...next, phase: 'completed', outcome, syncId };
}

/** Exercise commands use the same lock, card revision, sync stream and journal as manual study. */
export class ExerciseService {
  private readonly pendingRatings = new Map<string, Active>();
  private readonly active = new Map<string, { ids: string[]; blind: boolean }>();
  private readonly reserved = new Set<string>();
  constructor(private readonly deps: Options) {}

  recover(): void {
    for (const step of this.deps.store.activeExercises()) {
      if (!step.exercise) continue;
      this.track(step.sessionId, step.exercise);
      this.reconcile(step as Active);
    }
  }
  private track(sessionId: string, activity: ExerciseActivity): void {
    // Tests have immutable membership. Practice can only append a distinct transfer item.
    const entry = this.active.get(sessionId) ?? { ids: [], blind: false };
    entry.blind = withheld(activity);
    for (let i = entry.ids.length; i < activity.items.length; i++) {
      const id = activity.items[i]!.questionId;
      entry.ids.push(id);
      this.reserved.add(id);
    }
    this.active.set(sessionId, entry);
  }
  forget(sessionId: string): void {
    const entry = this.active.get(sessionId);
    if (!entry) return;
    for (const id of entry.ids) this.reserved.delete(id);
    this.active.delete(sessionId);
  }
  pending(sessionId: string): boolean {
    return this.pendingRatings.has(sessionId);
  }
  protected(pin: ExercisePin): boolean {
    if (!this.reserved.has(pin.questionId)) return false;
    for (const entry of this.active.values())
      if (entry.blind && entry.ids.includes(pin.questionId)) return true;
    return false;
  }
  project(step: StudyStep): StudyStep {
    const permitted = redactWithdrawnStep(step, (pin) => this.deps.bank.isWithdrawn(pin));
    return maskTestHistoryStep(permitted, (pin) => this.protected(pin));
  }
  reconcilePending(): void {
    for (const step of this.pendingRatings.values()) {
      if (!this.deps.chat.isStudyLocked(step.sessionId)) this.reconcile(step);
    }
  }
  private reconcile(step: Active): void {
    if (!canRate(step.exercise)) return;
    const receipt = this.deps.learning.studyReceipt(receiptId(step));
    if (!receipt || receipt.revision !== step.revision) return;
    this.commitRating(step, receipt, `recover:${step.id}:${step.revision}`);
  }
  private commitRating(
    step: Active,
    receipt: StudyReceiptSummary,
    operationId: string,
  ): ExerciseResult {
    const action: ExerciseMove = {
      kind: 'rate',
      stepId: step.id,
      sessionId: step.sessionId,
      revision: receipt.revision,
      outcome: receipt.outcome,
      operationId,
    };
    this.pendingRatings.set(step.sessionId, step);
    const next = rated(step, receipt.outcome, receipt.syncId);
    this.updateMode(step.exercise, next.exercise);
    const result = this.save(next, action);
    this.pendingRatings.delete(step.sessionId);
    return result;
  }

  private save(
    step: Active,
    action: ExerciseAction,
    onSave?: (sql: WriteSql) => void,
  ): ExerciseResult {
    const { store, chat } = this.deps;
    this.checkReviewItem(step);
    const saved = store.saveStudyStep(
      step,
      action.operationId,
      undefined,
      operation(action),
      onSave,
    );
    if (step.phase === 'awaiting_answer') this.track(step.sessionId, step.exercise);
    else this.forget(step.sessionId);
    const result = this.project(saved.message.step);
    chat.publishStudy({ ...saved, message: { ...saved.message, step: result } });
    return { session: saved.session, step: result };
  }
  private replay(action: Start | ExerciseMove): ExerciseResult | undefined {
    const { store } = this.deps;
    const step = store.studyOperation(action.sessionId, action.operationId);
    if (!step) return undefined;
    if (
      !step.exercise ||
      store.studyOperationBinding(action.sessionId, action.operationId) !== operation(action)
    )
      refuse('This operation was used for a different exercise.');
    return { step: this.project(step), session: store.get(step.sessionId) };
  }
  async exerciseAction(action: ExerciseAction): Promise<ExerciseResult> {
    const { bank, generation, chat } = this.deps;
    const { sessionId } = action;
    switch (action.kind) {
      case 'list':
        return {
          ...bank.list(action.conceptId, action.before, sessionId),
          job: generation.latest(sessionId),
        };
      case 'inspect':
        if (this.reserved.has(action.pin.questionId))
          refuse('Finish or cancel the current exercise before inspecting its solution.');
        return { preview: bank.inspect(action.pin, sessionId) };
      case 'save':
        return { questions: [bank.save(action.operationId, action.draft, action.pin, sessionId)] };
      case 'approve':
        return { questions: [bank.approve(action.pin, sessionId)] };
      case 'retire':
        for (const [id, entry] of this.active) {
          if (entry.ids.includes(action.pin.questionId) && chat.isStudyLocked(id))
            refuse('Wait for the current exercise action to finish.');
        }
        return { questions: [bank.retire(action.pin, sessionId)] };
      case 'generate':
        if (this.active.has(sessionId))
          refuse('Finish the exercise before generating new questions.');
        return generation.action(action);
      case 'job':
      case 'cancelJob':
        return generation.action(action);
      default:
        return chat.withStudyLock(sessionId, () => {
          const pending = this.pendingRatings.get(sessionId);
          if (pending) this.reconcile(pending);
          const replay = this.replay(action);
          if (replay) return replay;
          if (action.kind === 'start' || action.kind === 'test') return this.start(action);
          const move =
            action.kind === 'respond'
              ? { ...action, answer: this.deps.redactText(action.answer) }
              : action;
          return this.move(move, action);
        });
    }
  }

  private questions(action: Start): ExercisePreview[] {
    const { bank } = this.deps;
    let pins: ExercisePin[];
    if (action.kind === 'start' && action.pin) {
      if (!bank.canStart(action.pin, action.sessionId))
        refuse('This question is no longer available for practice.');
      if (this.reserved.has(action.pin.questionId)) refuse('This question is already in use.');
      pins = [action.pin];
    } else {
      const count = action.kind === 'test' ? action.count : 1;
      pins = bank
        .select(
          {
            count,
            conceptId: action.conceptId,
            mode: action.kind === 'start' ? action.mode : undefined,
            guided: action.kind === 'start' && action.guided,
            repeat: action.repeat === true,
          },
          this.reserved,
        )
        .map(pinOf);
      if (pins.length !== count)
        refuse(
          `Only ${pins.length} eligible questions available. Allow repeats, generate a variant or use manual recall.`,
        );
    }
    return pins.map((pin) => {
      const question = bank.get(pin, action.sessionId);
      if (!question) refuse('This question is unavailable.');
      if (question.exposed && !action.repeat)
        refuse('You have seen this question. Choose Repeat question to use it again.');
      if (action.conceptId && question.conceptId !== action.conceptId)
        refuse('Question is outside the chosen concept.');
      if (action.kind === 'start' && action.mode && action.mode !== question.mode)
        refuse('Question is outside the chosen mode.');
      return question;
    });
  }
  private item(question: ExercisePreview): ExerciseItem {
    const { learning, redactText } = this.deps;
    const concept = learning.conceptView(question.conceptId);
    const version = learning.studyConceptVersion(question.conceptId);
    if (!concept || !version) refuse('The linked concept no longer exists.');
    return createExerciseItem(question, version, redactText(concept.title), randomUUID());
  }
  private owner(activity: ExerciseActivity): string | undefined {
    const mode = current(activity).mode;
    return this.deps.modes().find((entry) => entry.mode === mode)?.owner;
  }
  private start(action: Start): ExerciseResult {
    const { sessionId } = action;
    const { store, learning, redactText, bank } = this.deps;
    if (store.activeStudyStep(sessionId)) refuse('Finish the current study step first.');
    const questions = this.questions(action);
    const items = questions.map((question) => this.item(question));
    const first = items[0]!;
    const diagnostic = first.mode === 'diagnostic';
    const reason = diagnostic
      ? 'diagnostic'
      : (learning
          .studyPlan({ reviewOnly: false, excludeTopics: [] })
          .find((item) => item.conceptId === first.conceptId)?.reason ?? 'new');
    const guided =
      action.kind === 'start' &&
      questions[0]!.draft.worked !== undefined &&
      (action.guided ?? (reason === 'new' || reason === 'relearn'));
    const exercise = startExercise(
      items,
      action.kind === 'test' ? 'test' : 'practice',
      guided,
      questions,
    );
    exercise.modeOwner = this.owner(exercise);
    const step: Active = {
      id: randomUUID(),
      sessionId,
      conceptId: first.conceptId,
      conceptVersion: first.conceptVersion,
      title: first.title,
      topic: redactText(learning.conceptView(first.conceptId)!.topic),
      prompt:
        action.kind === 'test' ? `Test: ${items.length} questions` : `Practice: ${first.title}`,
      mode: diagnostic ? 'diagnostic' : 'recall',
      reason,
      revision: 1,
      phase: 'awaiting_answer',
      revealed: false,
      exercise,
    };
    return this.save(step, action, (sql) => bank.exposeIn(sql, items.map(pinOf)));
  }
  private transfer(step: Active, move: ExerciseMove): ExerciseResult {
    const { bank } = this.deps;
    const { exercise } = step;
    if (
      exercise.kind !== 'practice' ||
      (exercise.stage !== 'feedback' && exercise.stage !== 'scaffold')
    )
      refuse('Complete the guided example first.');
    if (exercise.stage === 'scaffold' && !exercise.scaffoldAnswer?.trim())
      refuse('Complete the missing step before continuing.');
    const item = current(exercise);
    if (!bank.get(pinOf(item), step.sessionId, true))
      refuse('This question is unavailable. Dismiss it to continue.');
    const [summary] = bank.select(
      {
        conceptId: item.conceptId,
        mode: item.mode,
        count: 1,
        repeat: false,
      },
      this.reserved,
    );
    const next = summary && bank.get(pinOf(summary), step.sessionId);
    if (!next || exercise.items.length >= EXERCISE_ITEMS_MAX) {
      return this.save(
        transition(step, {
          ...exercise,
          notice:
            'No distinct transfer question is available. Finish this exercise to use manual recall or request a new variant.',
        }),
        move,
      );
    }
    const independent = this.item(next);
    const activity: ExerciseActivity = {
      kind: 'practice',
      stage: 'answer',
      index: exercise.items.length,
      part: 0,
      items: [...exercise.items, independent],
    };
    activity.modeOwner = this.owner(activity);
    return this.save(transition(step, activity), move, (sql) => bank.exposeIn(sql, [pinOf(next)]));
  }
  private completedRating(step: Active, move: ExerciseMove): ExerciseResult | undefined {
    if (move.kind !== 'rate' || move.revision >= step.revision) return undefined;
    for (const [index, item] of step.exercise.items.entries()) {
      if (item.rating !== move.outcome) continue;
      const receipt = this.deps.learning.studyReceipt(`${step.id}:${index}`);
      if (receipt?.revision === move.revision && receipt.outcome === move.outcome)
        return { step: this.project(step), session: this.deps.store.get(step.sessionId) };
    }
    return undefined;
  }
  private checkReviewItem(step: Active): void {
    if (step.exercise.stage !== 'review') return;
    const item = current(step.exercise);
    if (this.deps.bank.get(pinOf(item), step.sessionId, true)) return;
    item.feedback = {
      verdict: 'unavailable',
      detail: 'This question has changed or was withdrawn. Dismiss it to continue.',
    };
  }

  private updateMode(activity: ExerciseActivity, next: ExerciseActivity): void {
    const owner = this.owner(next);
    if (activity.modeOwner && activity.modeOwner !== owner && activity.index === next.index) {
      next.notice =
        'The exercise provider is unavailable. You can continue manually or dismiss this question.';
    }
    next.modeOwner = owner;
  }

  private move(
    move: ExerciseMove,
    original: ExerciseMove,
  ): Promise<ExerciseResult> | ExerciseResult {
    const { store, bank } = this.deps;
    const saved = store.getStudyStep(move.stepId);
    if (!saved?.exercise || saved.sessionId !== move.sessionId || saved.readOnly)
      refuse('Exercise not found.');
    const step = saved as Active;
    const replay = this.completedRating(step, move);
    if (replay) return replay;
    if (step.phase !== 'awaiting_answer' || move.revision !== step.revision)
      refuse('The exercise has changed. Check the latest question.');
    const activity = step.exercise;
    const item = current(activity);
    if (move.kind === 'transfer') return this.transfer(step, move);
    if (move.kind === 'rate') return this.rate(step, move);
    if (move.kind === 'dispute') {
      if (!canRate(activity) || !item.feedback) refuse('There is no solution to dispute yet.');
      const notice = 'This question is withheld from reuse. Choose your own rating or dismiss it.';
      return this.save(transition(step, { ...activity, notice }), move, (sql) =>
        bank.disputeIn(sql, pinOf(item)),
      );
    }
    const checked = move.kind === 'finishTest' ? activity.items : [item];
    const questions = checked.map((entry) => bank.get(pinOf(entry), step.sessionId));
    const next = moveExercise(activity, move, questions);
    const released = releasedSolutions(move, next);
    for (const entry of released) {
      if (entry.repeat && bank.hasSeenSolution(pinOf(entry))) entry.assistance = 'revealed';
    }
    this.updateMode(activity, next);
    return this.save(
      transition(step, next),
      original,
      released.length ? (sql) => bank.exposeSolutionIn(sql, released.map(pinOf)) : undefined,
    );
  }
  private async rate(
    step: Active,
    move: Extract<ExerciseMove, { kind: 'rate' }>,
  ): Promise<ExerciseResult> {
    const { learning, bank } = this.deps;
    const activity = step.exercise;
    const item = current(activity);
    if (!canRate(activity) || !item.answer?.trim() || item.rating || item.dismissed)
      refuse('Only a submitted answer can be rated.');
    if (
      item.reasons.length !== item.reasoning.length ||
      item.reasons.some((reason) => !reason.trim())
    )
      refuse('Explain your answer before rating it.');
    if (
      !item.feedback ||
      !bank.get(pinOf(item), step.sessionId, true) ||
      learning.studyConceptVersion(item.conceptId) !== item.conceptVersion
    )
      refuse('This question is unavailable. Dismiss it to continue.');
    const written = item.format === 'answer' ? item.answer : undefined;
    const selfExplanation = item.reasons.length ? item.reasons.join('\n') : written;
    if (item.mode === 'recall' && !selfExplanation?.trim())
      refuse('Recall requires your own explanation.');
    const result = await learning.confirmStudyStep({
      stepId: receiptId(step),
      revision: step.revision,
      conceptVersion: item.conceptVersion,
      attempt: {
        conceptId: item.conceptId,
        sessionId: step.sessionId,
        mode: item.mode,
        outcome: move.outcome,
        selfExplanation,
        exercise: { ...pinOf(item), format: item.format, assistance: item.assistance },
      },
    });
    if (result.status === 'rejected') throw mapSyncRejection(result.error);
    return this.commitRating(
      step,
      { revision: step.revision, outcome: move.outcome, syncId: result.syncId },
      move.operationId,
    );
  }
}
