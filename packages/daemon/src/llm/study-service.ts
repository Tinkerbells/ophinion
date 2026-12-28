import { randomUUID } from 'node:crypto';
import type {
  GetActiveStudyStepArgs,
  LearningDocument,
  StudyAction,
  StudyEmptyReason,
  StudyOutcome,
  StudyResult,
  StudyStartRequest,
  StudyStep,
  ChatSessionSummary,
  ChatStudyMessage,
} from '@ophinion/protocol/llm';
import {
  GetActiveStudyStepArgsSchema,
  LEARNING_ANSWER_MAX_LENGTH,
  LEARNING_INPUT_MAX_LENGTH,
  STUDY_STEP_PROMPT_MAX_LENGTH,
  StudyActionSchema,
  learningAnswer,
} from '@ophinion/protocol/llm';
import {
  LEARNING_SELF_EXPLANATION_MAX_LENGTH,
  type AttemptInput,
  type AttemptOutcome,
  type LearningConceptView,
  type LearningPlanItem,
} from '@ophinion/protocol/learning/descriptor';
import { LEARNING_DOMAIN_CODES } from '../learning/model.js';
import { SyncDomainError, type SyncTransactionCommitResult } from '../sync/index.js';
import { GatewayError } from './errors.js';

export interface StudyStore {
  get(id: string): ChatSessionSummary | undefined;
  activeStudyStep(sessionId?: string): StudyStep | undefined;
  getStudyStep(stepId: string): StudyStep | undefined;
  saveStudyStep(
    step: StudyStep,
    operationId: string,
    selection?: { modelId?: string; reasoningLevel?: string },
    operationBinding?: string,
  ): { session: ChatSessionSummary; message: ChatStudyMessage };
  studyOperation(sessionId: string, operationId: string): StudyStep | undefined;
  studyOperationBinding(sessionId: string, operationId: string): string | undefined;
  skippedStudyTopics(sessionId: string): string[];
  clearSkippedStudyTopics(sessionId: string): void;
  unresolvedStudySteps(): StudyStep[];
  reconcileStudyStep(step: StudyStep): {
    session: ChatSessionSummary;
    message: ChatStudyMessage;
  };
}

export interface StudyLearningPort {
  conceptViews(): readonly LearningConceptView[];
  conceptView(conceptId: string): LearningConceptView | null;
  studyConceptVersion(conceptId: string): string | undefined;
  studyEligible(conceptId: string): boolean;
  studyPlan(options: { reviewOnly: boolean; excludeTopics: string[] }): LearningPlanItem[];
  confirmStudyStep(input: {
    stepId: string;
    revision: number;
    conceptVersion: string;
    attempt: AttemptInput;
  }): Promise<SyncTransactionCommitResult>;
  studyReceipt(
    stepId: string,
  ): { revision: number; outcome: AttemptOutcome; syncId: number } | undefined;
}

export interface StudyChatPort {
  withStudyLock<T>(sessionId: string, task: () => T | Promise<T>): Promise<T>;
  publishStudy(saved: { session: ChatSessionSummary; message: ChatStudyMessage }): void;
  isStudyLocked?(sessionId: string): boolean;
}

export interface StudyServiceOptions {
  store: StudyStore;
  learning: StudyLearningPort;
  chat: StudyChatPort;
  idFactory?: () => string;
  redactText?: (text: string) => string;
  reportError?: (error: unknown, context: string) => void;
  /** When present, paid answer review is denied unless this returns true for the model. */
  reviewAllowed?: (modelId: string) => boolean;
  /** Specialist widget availability for a document interaction; absent fails closed. */
  widgetsAllowed?: (modelId: string, document: LearningDocument) => boolean;
}

type DocumentInteraction =
  | { kind: 'invalid' }
  | { kind: 'none' }
  | { kind: 'text'; maxLength: number }
  | { kind: 'selection' };

function documentInteraction(document: LearningDocument): DocumentInteraction {
  let found: DocumentInteraction = { kind: 'none' };
  for (const block of document.blocks) {
    let current: DocumentInteraction;
    switch (block.kind) {
      case 'input':
        current = { kind: 'text', maxLength: LEARNING_INPUT_MAX_LENGTH };
        break;
      case 'answer':
        current = { kind: 'text', maxLength: LEARNING_ANSWER_MAX_LENGTH };
        break;
      case 'choice':
      case 'multiChoice':
        current = { kind: 'selection' };
        break;
      case 'ordering':
      case 'matching':
        current = { kind: 'selection' };
        break;
      default:
        continue;
    }
    if (found.kind !== 'none') return { kind: 'invalid' };
    found = current;
  }
  return found;
}

function documentHasSpecialistWidget(document: LearningDocument): boolean {
  return document.blocks.some(
    (block) => block.kind === 'ordering' || block.kind === 'matching' || block.kind === 'codeTrace',
  );
}

type SelectedPlan =
  | { kind: 'item'; item: LearningPlanItem }
  | { kind: 'concept'; view: LearningConceptView }
  | { kind: 'empty'; empty: StudyEmptyReason };

export type TutorStepPreparation =
  | { kind: 'step'; step: StudyStep }
  | { kind: 'empty'; empty: StudyEmptyReason }
  | { kind: 'invalid'; message: string };

export interface TutorNewStepOptions {
  conceptId?: string;
  diagnostic?: boolean;
  prompt: string;
  tutorRequest: NonNullable<StudyStep['tutorRequest']>;
}

export type TutorStepValidation =
  | { ok: true; step: StudyStep }
  | { ok: false; code: 'not_found' | 'conflict'; message: string; domainCode?: string };

function invalidRequest(message: string, domainCode?: string): GatewayError {
  return new GatewayError({
    code: 'invalid_request',
    message,
    ...(domainCode === undefined ? {} : { domainCode }),
  });
}

function conflict(message: string, domainCode?: string): GatewayError {
  return new GatewayError({
    code: 'conflict',
    message,
    ...(domainCode === undefined ? {} : { domainCode }),
  });
}

function notFound(message: string, domainCode?: string): GatewayError {
  return new GatewayError({
    code: 'not_found',
    message,
    ...(domainCode === undefined ? {} : { domainCode }),
  });
}

function syncCodeToLlmCode(code: string): GatewayError['code'] {
  switch (code) {
    case 'invalid_request':
    case 'unauthorized':
    case 'not_found':
    case 'conflict':
    case 'too_large':
    case 'unsupported':
    case 'internal':
      return code;
    case 'rejected':
      return 'conflict';
    case 'unavailable':
      return 'llm_unavailable';
    case 'timeout':
      return 'llm_timeout';
    default:
      return 'internal';
  }
}

export function mapSyncRejection(error: {
  code: string;
  message: string;
  domainCode?: string;
}): GatewayError {
  return new GatewayError({
    code: syncCodeToLlmCode(error.code),
    message: error.message,
    ...(error.domainCode === undefined ? {} : { domainCode: error.domainCode }),
  });
}

function answerBinding(
  stepId: string,
  revision: number,
  answer: string,
  reviewModelId: string | undefined,
  selection?: readonly string[],
): string {
  if (selection !== undefined) {
    return JSON.stringify([
      'answer',
      stepId,
      revision,
      answer,
      null,
      reviewModelId ?? null,
      selection,
    ]);
  }
  return JSON.stringify([
    'answer',
    stepId,
    revision,
    answer,
    null,
    ...(reviewModelId === undefined ? [] : [reviewModelId]),
  ]);
}

function operationBinding(action: StudyAction): string {
  if (action.kind === 'start') {
    return JSON.stringify([
      'start',
      action.action,
      action.conceptId ?? null,
      action.modelId ?? null,
      action.reasoningLevel ?? null,
    ]);
  }
  if (action.kind === 'answer') {
    return answerBinding(action.stepId, action.revision, action.answer, action.reviewModelId);
  }
  return JSON.stringify([
    action.kind,
    action.stepId,
    action.revision,
    null,
    action.kind === 'confirm' ? action.outcome : null,
  ]);
}

function selectionFor(
  action: StudyStartRequest,
): { modelId?: string; reasoningLevel?: string } | undefined {
  if (action.modelId === undefined && action.reasoningLevel === undefined) return undefined;
  return {
    ...(action.modelId === undefined ? {} : { modelId: action.modelId }),
    ...(action.reasoningLevel === undefined ? {} : { reasoningLevel: action.reasoningLevel }),
  };
}

function promptFor(mode: 'recall' | 'diagnostic', title: string): string {
  return mode === 'recall'
    ? `Explain ${title} from memory.`
    : `Explain what you know about ${title}.`;
}

function compareConceptOrder(left: LearningConceptView, right: LearningConceptView): number {
  if (left.topic !== right.topic) return left.topic < right.topic ? -1 : 1;
  if (left.title !== right.title) return left.title < right.title ? -1 : 1;
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

export class StudyService {
  private readonly store: StudyStore;
  private readonly learning: StudyLearningPort;
  private readonly chat: StudyChatPort;
  private readonly idFactory: () => string;
  private readonly redactText: (text: string) => string;
  private readonly reportError: (error: unknown, context: string) => void;
  private readonly reviewAllowed: ((modelId: string) => boolean) | undefined;
  private readonly widgetsAllowed:
    ((modelId: string, document: LearningDocument) => boolean) | undefined;
  private readonly pendingReconciliations = new Map<string, string>();

  constructor(options: StudyServiceOptions) {
    this.store = options.store;
    this.learning = options.learning;
    this.chat = options.chat;
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.redactText = options.redactText ?? ((text) => text);
    this.reportError =
      options.reportError ??
      ((error, context) => console.error(`[ophinion/daemon] ${context}`, error));
    this.reviewAllowed = options.reviewAllowed;
    this.widgetsAllowed = options.widgetsAllowed;
  }

  async studyAction(raw: StudyAction | unknown): Promise<StudyResult> {
    const parsed = StudyActionSchema.safeParse(raw);
    if (!parsed.success) throw invalidRequest('Invalid study action request.');
    const action: StudyAction =
      parsed.data.kind === 'answer'
        ? { ...parsed.data, answer: this.redactText(parsed.data.answer) }
        : parsed.data;
    if (action.kind === 'start') return await this.start(action);
    return await this.stepAction(action);
  }

  async getActiveStudyStep(raw: GetActiveStudyStepArgs | unknown): Promise<StudyResult> {
    const parsed = GetActiveStudyStepArgsSchema.safeParse(raw);
    if (!parsed.success) throw invalidRequest('Invalid active study step request.');
    this.reconcilePending();
    const step =
      parsed.data.sessionId === undefined
        ? this.store.activeStudyStep()
        : this.store.activeStudyStep(parsed.data.sessionId);
    return step === undefined ? {} : this.resultForStep(step);
  }

  /** One startup pass over unfinished steps whose journal receipt was already recorded. */
  reconcileUnresolved(): void {
    for (const step of this.store.unresolvedStudySteps()) {
      try {
        this.reconcileStep(step, false);
      } catch (error) {
        this.pendingReconciliations.set(step.id, step.sessionId);
        this.reportError(error, 'study:reconcile');
      }
    }
  }

  /** Retries only projections that failed during this process; repairs publish to subscribers. */
  reconcilePending(): void {
    for (const [stepId, sessionId] of [...this.pendingReconciliations]) {
      if (this.chat.isStudyLocked?.(sessionId) === true) continue;
      try {
        const step = this.store.getStudyStep(stepId);
        if (step === undefined || step.readOnly === true) {
          this.pendingReconciliations.delete(stepId);
          continue;
        }
        const receipt = this.learning.studyReceipt(stepId);
        if (receipt === undefined) continue;
        if (
          step.phase === 'completed' &&
          step.outcome === receipt.outcome &&
          step.syncId === receipt.syncId
        ) {
          this.pendingReconciliations.delete(stepId);
          continue;
        }
        this.reconcileStep(step, true);
        this.pendingReconciliations.delete(stepId);
      } catch (error) {
        this.reportError(error, 'study:reconcile');
      }
    }
  }

  reconcileSafe(): void {
    this.reconcilePending();
  }

  hasPendingProjection(sessionId: string): boolean {
    for (const pendingSessionId of this.pendingReconciliations.values()) {
      if (pendingSessionId === sessionId) return true;
    }
    return false;
  }

  private resultForStep(step: StudyStep): StudyResult {
    const session = this.store.get(step.sessionId);
    return session === undefined ? { step } : { step, session };
  }

  private replayOperation(
    sessionId: string,
    operationId: string,
    binding: string,
  ): StudyResult | undefined {
    const existing = this.store.studyOperation(sessionId, operationId);
    if (existing === undefined) return undefined;
    const storedBinding = this.store.studyOperationBinding(sessionId, operationId);
    if (storedBinding !== undefined && storedBinding !== binding) {
      throw conflict('This operation id was already used with different content.');
    }
    if (existing.phase !== 'completed' && existing.phase !== 'skipped' && !existing.readOnly) {
      this.reconcileStep(existing, true);
    }
    const latest = this.store.getStudyStep(existing.id) ?? existing;
    return this.resultForStep(latest);
  }

  private reconcileStep(step: StudyStep, publish: boolean): StudyStep {
    if (step.readOnly === true) return step;
    const receipt = this.learning.studyReceipt(step.id);
    if (receipt === undefined) return step;
    if (step.phase === 'completed') {
      if (step.outcome === receipt.outcome && step.syncId === receipt.syncId) return step;
      const saved = this.store.reconcileStudyStep({
        ...step,
        outcome: receipt.outcome,
        syncId: receipt.syncId,
      });
      if (publish) this.chat.publishStudy(saved);
      return saved.message.step;
    }
    if (step.phase === 'skipped') return step;
    const completed: StudyStep = {
      ...step,
      revision: step.revision + 1,
      phase: 'completed',
      outcome: receipt.outcome,
      syncId: receipt.syncId,
    };
    const saved = this.store.reconcileStudyStep(completed);
    if (publish) this.chat.publishStudy(saved);
    return saved.message.step;
  }

  /** Read-only authoritative selection for a tutor-created question; never writes. */
  prepareTutorNewStep(sessionId: string, options: TutorNewStepOptions): TutorStepPreparation {
    const prompt = this.redactText(options.prompt);
    if (prompt.trim().length === 0 || prompt.length > STUDY_STEP_PROMPT_MAX_LENGTH) {
      return { kind: 'invalid', message: 'A tutor question must be bounded and non-blank.' };
    }
    return options.diagnostic === true
      ? this.prepareTutorDiagnosticStep(sessionId, options, prompt)
      : this.prepareTutorRecallStep(sessionId, options, prompt);
  }

  private prepareTutorDiagnosticStep(
    sessionId: string,
    options: TutorNewStepOptions,
    prompt: string,
  ): TutorStepPreparation {
    let view: LearningConceptView;
    if (options.conceptId !== undefined) {
      const found = this.learning.conceptView(options.conceptId);
      if (found === null) {
        return { kind: 'invalid', message: 'The requested concept is not available.' };
      }
      view = found;
    } else {
      const views = [...this.learning.conceptViews()].sort(compareConceptOrder);
      if (views.length === 0) return { kind: 'empty', empty: 'no_concepts' };
      view = views.find((entry) => entry.mastery !== 'mastered') ?? views[0]!;
    }
    return this.tutorStepFromSelection(
      sessionId,
      { conceptId: view.id, title: view.title, topic: view.topic, reason: 'diagnostic' },
      'diagnostic',
      prompt,
      options.tutorRequest,
    );
  }

  private prepareTutorRecallStep(
    sessionId: string,
    options: TutorNewStepOptions,
    prompt: string,
  ): TutorStepPreparation {
    const excludeTopics = this.store.skippedStudyTopics(sessionId);
    const plan = this.learning.studyPlan({ reviewOnly: false, excludeTopics });
    let item: LearningPlanItem | undefined;
    if (options.conceptId !== undefined) {
      item = plan.find((entry) => entry.conceptId === options.conceptId);
      if (item === undefined) {
        return { kind: 'invalid', message: 'The requested concept is not eligible for study.' };
      }
    } else {
      if (plan.length === 0) {
        return { kind: 'empty', empty: this.emptyPlanReason(false, excludeTopics) };
      }
      item = plan[0]!;
    }
    return this.tutorStepFromSelection(
      sessionId,
      { conceptId: item.conceptId, title: item.title, topic: item.topic, reason: item.reason },
      'recall',
      prompt,
      options.tutorRequest,
    );
  }

  private tutorStepFromSelection(
    sessionId: string,
    item: {
      conceptId: string;
      title: string;
      topic: string;
      reason: StudyStep['reason'];
    },
    mode: StudyStep['mode'],
    prompt: string,
    tutorRequest: NonNullable<StudyStep['tutorRequest']>,
  ): TutorStepPreparation {
    const conceptVersion = this.learning.studyConceptVersion(item.conceptId);
    if (conceptVersion === undefined) {
      return { kind: 'invalid', message: 'The requested concept is not available.' };
    }
    return {
      kind: 'step',
      step: this.buildTutorStep(sessionId, item, mode, prompt, tutorRequest, conceptVersion),
    };
  }

  /** Revalidates a previously previewed tutor-created step against current authoritative state. */
  revalidateTutorNewStep(step: StudyStep): boolean {
    if (step.readOnly === true) return false;
    if (step.revision !== 1 || step.phase !== 'awaiting_answer') return false;
    if (step.tutorRequest === undefined) return false;
    const prompt = this.redactText(step.prompt);
    if (prompt.trim().length === 0 || prompt.length > STUDY_STEP_PROMPT_MAX_LENGTH) return false;
    if (this.learning.studyConceptVersion(step.conceptId) !== step.conceptVersion) return false;
    if (this.store.getStudyStep(step.id) !== undefined) return false;
    if (this.store.activeStudyStep(step.sessionId) !== undefined) return false;
    return this.tutorStepAvailable(step);
  }

  private tutorStepAvailable(step: StudyStep): boolean {
    if (step.mode === 'diagnostic') {
      if (step.reason !== 'diagnostic') return false;
      const view = this.learning.conceptView(step.conceptId);
      return (
        view !== null &&
        step.title === this.redactText(view.title) &&
        step.topic === this.redactText(view.topic)
      );
    }
    if (step.mode !== 'recall' || step.reason === 'diagnostic') return false;
    if (!this.learning.studyEligible(step.conceptId)) return false;
    const excludeTopics = this.store.skippedStudyTopics(step.sessionId);
    const item = this.learning
      .studyPlan({ reviewOnly: false, excludeTopics })
      .find((entry) => entry.conceptId === step.conceptId);
    return (
      item !== undefined &&
      item.reason === step.reason &&
      step.title === this.redactText(item.title) &&
      step.topic === this.redactText(item.topic)
    );
  }

  /** Validates a tutor answer-continuation target against the saved answer and its request. */
  validateTutorResponse(input: {
    sessionId: string;
    stepId: string;
    revision: number;
    operationId: string;
    modelId: string;
  }): TutorStepValidation {
    const validation = this.validateTutorStep(input);
    if (!validation.ok) return validation;
    const step = validation.step;
    const answer =
      step.answer !== undefined && step.answer.trim().length > 0 ? step.answer : undefined;
    const answerReady =
      (step.mode === 'recall' && step.phase === 'discussing') ||
      (step.mode === 'diagnostic' && step.phase === 'awaiting_assessment');
    if (answer === undefined || !answerReady || step.revision === 0) {
      return {
        ok: false,
        code: 'conflict',
        message: 'This study step has no submitted answer to review.',
        domainCode: LEARNING_DOMAIN_CODES.studyStepConflict,
      };
    }
    if (step.tutorRequest !== undefined && step.tutorRequest.modelId !== input.modelId) {
      return {
        ok: false,
        code: 'conflict',
        message: 'The review model does not match the requested question.',
        domainCode: LEARNING_DOMAIN_CODES.studyStepConflict,
      };
    }
    const document = step.tutorRequest?.document;
    if (document !== undefined && !this.documentWidgetsAvailable(step, document)) {
      return {
        ok: false,
        code: 'conflict',
        message: 'A required interactive widget is no longer available.',
        domainCode: LEARNING_DOMAIN_CODES.studyStepConflict,
      };
    }
    const expected = answerBinding(
      step.id,
      step.revision - 1,
      answer,
      input.modelId,
      step.selection,
    );
    if (this.store.studyOperationBinding(input.sessionId, input.operationId) !== expected) {
      return {
        ok: false,
        code: 'conflict',
        message: 'The saved answer does not match this feedback request.',
        domainCode: LEARNING_DOMAIN_CODES.studyStepConflict,
      };
    }
    return { ok: true, step };
  }

  /** Validates a tutor effect target against the active step, revision and pinned concept. */
  validateTutorStep(input: {
    sessionId: string;
    stepId: string;
    revision: number;
  }): TutorStepValidation {
    const step = this.store.getStudyStep(input.stepId);
    if (step === undefined || step.sessionId !== input.sessionId) {
      return { ok: false, code: 'not_found', message: 'Study step was not found.' };
    }
    if (step.readOnly === true || step.exercise) {
      return { ok: false, code: 'conflict', message: 'This study step is read-only.' };
    }
    if (step.revision !== input.revision) {
      return {
        ok: false,
        code: 'conflict',
        message: 'Study step revision is stale.',
        domainCode: LEARNING_DOMAIN_CODES.studyStepConflict,
      };
    }
    const active = this.store.activeStudyStep(input.sessionId);
    if (active === undefined || active.id !== step.id || active.revision !== step.revision) {
      return {
        ok: false,
        code: 'conflict',
        message: 'This study step is no longer active.',
        domainCode: LEARNING_DOMAIN_CODES.studyStepConflict,
      };
    }
    const issue = this.currentConceptIssue(step);
    if (issue !== undefined) {
      return { ok: false, code: 'conflict', message: issue.message, domainCode: issue.domainCode };
    }
    return { ok: true, step };
  }

  private currentConceptIssue(
    step: StudyStep,
  ): { message: string; domainCode: string } | undefined {
    const currentVersion = this.learning.studyConceptVersion(step.conceptId);
    if (currentVersion === undefined) {
      return {
        message: 'The pinned concept was removed.',
        domainCode: LEARNING_DOMAIN_CODES.conceptMissing,
      };
    }
    if (currentVersion !== step.conceptVersion) {
      return {
        message: 'The pinned concept changed.',
        domainCode: LEARNING_DOMAIN_CODES.conceptVersionMismatch,
      };
    }
    if (step.mode === 'recall' && !this.learning.studyEligible(step.conceptId)) {
      return {
        message: 'The pinned concept is no longer eligible.',
        domainCode: LEARNING_DOMAIN_CODES.studyStepConflict,
      };
    }
    return undefined;
  }

  private emptyPlanReason(reviewOnly: boolean, excludeTopics: string[]): StudyEmptyReason {
    if (
      excludeTopics.length > 0 &&
      this.learning.studyPlan({ reviewOnly, excludeTopics: [] }).length > 0
    ) {
      return 'exhausted';
    }
    if (reviewOnly) return 'no_reviews';
    if (this.learning.conceptViews().length === 0) return 'no_concepts';
    return 'nothing_due';
  }

  private buildTutorStep(
    sessionId: string,
    item: {
      conceptId: string;
      title: string;
      topic: string;
      reason: StudyStep['reason'];
    },
    mode: StudyStep['mode'],
    prompt: string,
    tutorRequest: NonNullable<StudyStep['tutorRequest']>,
    conceptVersion: string,
  ): StudyStep {
    return {
      id: this.idFactory(),
      sessionId,
      conceptId: item.conceptId,
      conceptVersion,
      title: this.redactText(item.title),
      topic: this.redactText(item.topic),
      prompt,
      mode,
      reason: item.reason,
      phase: 'awaiting_answer',
      revision: 1,
      revealed: false,
      tutorRequest,
    };
  }

  private selectPlacement(action: StudyStartRequest): SelectedPlan {
    if (action.conceptId !== undefined) {
      const view = this.learning.conceptView(action.conceptId);
      if (view === null || this.learning.studyConceptVersion(action.conceptId) === undefined) {
        throw notFound('Concept was not found.', LEARNING_DOMAIN_CODES.conceptMissing);
      }
      return { kind: 'concept', view };
    }
    const views = [...this.learning.conceptViews()].sort(compareConceptOrder);
    if (views.length === 0) return { kind: 'empty', empty: 'no_concepts' };
    const view = views.find((entry) => entry.mastery !== 'mastered') ?? views[0]!;
    return { kind: 'concept', view };
  }

  private emptyPlanResult(reviewOnly: boolean, excludeTopics: string[]): SelectedPlan {
    return { kind: 'empty', empty: this.emptyPlanReason(reviewOnly, excludeTopics) };
  }

  private selectPlan(action: StudyStartRequest, sessionId: string): SelectedPlan {
    if (action.action === 'placement') return this.selectPlacement(action);
    if (action.action === 'learn') this.store.clearSkippedStudyTopics(sessionId);
    const excludeTopics = action.action === 'learn' ? [] : this.store.skippedStudyTopics(sessionId);
    const reviewOnly = action.action === 'review';
    const plan = this.learning.studyPlan({ reviewOnly, excludeTopics });
    if (action.conceptId !== undefined) {
      const item = plan.find((entry) => entry.conceptId === action.conceptId);
      if (item === undefined) {
        throw conflict(
          'The selected concept is not eligible for this study action.',
          LEARNING_DOMAIN_CODES.studyStepConflict,
        );
      }
      return { kind: 'item', item };
    }
    if (plan.length > 0) return { kind: 'item', item: plan[0]! };
    return this.emptyPlanResult(reviewOnly, excludeTopics);
  }

  private buildStep(sessionId: string, selected: SelectedPlan): StudyStep {
    if (selected.kind === 'empty') throw invalidRequest('No study item was selected.');
    if (selected.kind === 'concept') {
      const { view } = selected;
      const conceptVersion = this.learning.studyConceptVersion(view.id);
      if (conceptVersion === undefined) {
        throw conflict('Concept was not found.', LEARNING_DOMAIN_CODES.conceptMissing);
      }
      const title = this.redactText(view.title);
      const topic = this.redactText(view.topic);
      return {
        id: this.idFactory(),
        sessionId,
        conceptId: view.id,
        conceptVersion,
        title,
        topic,
        prompt: promptFor('diagnostic', title),
        mode: 'diagnostic',
        reason: 'diagnostic',
        phase: 'awaiting_assessment',
        revision: 1,
        revealed: false,
      };
    }
    const { item } = selected;
    const conceptVersion = this.learning.studyConceptVersion(item.conceptId);
    if (conceptVersion === undefined) {
      throw conflict('Concept was not found.', LEARNING_DOMAIN_CODES.conceptMissing);
    }
    const title = this.redactText(item.title);
    const topic = this.redactText(item.topic);
    return {
      id: this.idFactory(),
      sessionId,
      conceptId: item.conceptId,
      conceptVersion,
      title,
      topic,
      prompt: promptFor('recall', title),
      mode: 'recall',
      reason: item.reason,
      phase: 'explaining',
      revision: 1,
      revealed: false,
    };
  }

  private async start(action: StudyStartRequest): Promise<StudyResult> {
    const binding = operationBinding(action);
    return await this.chat.withStudyLock(action.sessionId, async () => {
      const replay = this.replayOperation(action.sessionId, action.operationId, binding);
      if (replay !== undefined) return replay;
      const active = this.store.activeStudyStep(action.sessionId);
      if (active?.exercise) throw conflict('Finish the current exercise first.');
      if (active !== undefined) {
        const saved = this.store.saveStudyStep(active, action.operationId, undefined, binding);
        return { step: saved.message.step, session: saved.session };
      }
      const selected = this.selectPlan(action, action.sessionId);
      if (selected.kind === 'empty') return { empty: selected.empty };
      const step = this.buildStep(action.sessionId, selected);
      const saved = this.store.saveStudyStep(
        step,
        action.operationId,
        selectionFor(action),
        binding,
      );
      this.chat.publishStudy(saved);
      return { step: saved.message.step, session: saved.session };
    });
  }

  private existingStepResult(
    action: Exclude<StudyAction, StudyStartRequest>,
    step: StudyStep,
    receipt: { revision: number; outcome: StudyOutcome; syncId: number } | undefined,
    binding: string,
  ): StudyResult | undefined {
    if (step.phase === 'completed') {
      if (
        action.kind === 'confirm' &&
        step.outcome === action.outcome &&
        (receipt === undefined || receipt.revision === action.revision)
      ) {
        return this.resultForStep(step);
      }
      throw conflict(
        'This study step is already completed.',
        LEARNING_DOMAIN_CODES.studyStepConflict,
      );
    }
    if (step.phase === 'skipped') {
      throw conflict(
        'This study step was already skipped.',
        LEARNING_DOMAIN_CODES.studyStepConflict,
      );
    }
    if (receipt === undefined) return undefined;
    if (
      action.kind === 'confirm' &&
      receipt.revision === action.revision &&
      receipt.outcome === action.outcome
    ) {
      return this.projectConfirmed(
        step,
        receipt.outcome,
        receipt.syncId,
        action.operationId,
        binding,
      );
    }
    this.reconcileStep(step, true);
    throw conflict(
      'This study step was already confirmed.',
      LEARNING_DOMAIN_CODES.studyStepConflict,
    );
  }

  private async stepAction(action: Exclude<StudyAction, StudyStartRequest>): Promise<StudyResult> {
    return await this.chat.withStudyLock(action.sessionId, async () => {
      const initialStep = this.store.getStudyStep(action.stepId);
      const binding = this.answerBindingForAction(action, initialStep);
      const replay = this.replayOperation(action.sessionId, action.operationId, binding);
      if (replay !== undefined) return replay;
      const step = initialStep;
      if (step === undefined || step.sessionId !== action.sessionId) {
        throw notFound('Study step was not found.');
      }
      if (step.readOnly === true) throw conflict('This study step is read-only.');
      if (step.exercise) throw conflict('Use the current exercise controls.');
      const finished = this.existingStepResult(
        action,
        step,
        this.learning.studyReceipt(step.id),
        binding,
      );
      if (finished !== undefined) return finished;
      if (action.revision !== step.revision) {
        throw conflict('Study step revision is stale.', LEARNING_DOMAIN_CODES.studyStepConflict);
      }
      switch (action.kind) {
        case 'begin':
          return this.begin(action, step, binding);
        case 'answer':
          return this.answer(action, step, binding);
        case 'reveal':
          return this.reveal(action, step, binding);
        case 'skip':
          return this.skip(action, step, binding);
        case 'confirm':
          return await this.confirm(action, step, binding);
      }
    });
  }

  private answerBindingForAction(
    action: Exclude<StudyAction, StudyStartRequest>,
    step: StudyStep | undefined,
  ): string {
    if (action.kind !== 'answer' || action.selection === undefined) {
      return operationBinding(action);
    }
    if (action.answer !== '') {
      throw invalidRequest('Selection answers must use an empty text answer.');
    }
    const document =
      step !== undefined && step.sessionId === action.sessionId
        ? step.tutorRequest?.document
        : undefined;
    const canonical =
      document === undefined ? undefined : learningAnswer(document, action.selection);
    return answerBinding(
      action.stepId,
      action.revision,
      canonical ?? '',
      action.reviewModelId,
      action.selection,
    );
  }

  private saveTransition(step: StudyStep, operationId: string, binding: string): StudyResult {
    const saved = this.store.saveStudyStep(step, operationId, undefined, binding);
    this.chat.publishStudy(saved);
    return { step: saved.message.step, session: saved.session };
  }

  private begin(
    action: Extract<StudyAction, { kind: 'begin' }>,
    step: StudyStep,
    binding: string,
  ): StudyResult {
    if (step.mode !== 'recall' || step.phase !== 'explaining') {
      throw invalidRequest('Study step cannot begin in its current phase.');
    }
    return this.saveTransition(
      { ...step, phase: 'awaiting_answer', revision: step.revision + 1 },
      action.operationId,
      binding,
    );
  }

  private answer(
    action: Extract<StudyAction, { kind: 'answer' }>,
    step: StudyStep,
    binding: string,
  ): StudyResult {
    const document = step.tutorRequest?.document;
    if (document !== undefined) {
      return this.answerDocument(action, step, document, binding);
    }
    if (action.selection !== undefined) {
      throw invalidRequest('This study step does not accept a selection answer.');
    }
    if (action.answer.length > LEARNING_SELF_EXPLANATION_MAX_LENGTH) {
      throw invalidRequest('The answer is too long.');
    }
    this.assertReviewRequest(step, action.reviewModelId);
    this.assertCurrentConcept(step);
    if (step.mode === 'recall') {
      if (step.phase !== 'awaiting_answer' && step.phase !== 'discussing') {
        throw invalidRequest('Study step is not waiting for an answer.');
      }
      if (action.answer.trim().length === 0) {
        throw invalidRequest('A recall answer is required.');
      }
      return this.saveTransition(
        {
          ...step,
          phase: 'discussing',
          answer: action.answer,
          revision: step.revision + 1,
        },
        action.operationId,
        binding,
      );
    }
    if (step.phase !== 'awaiting_assessment' && step.phase !== 'awaiting_answer') {
      throw invalidRequest('Study step is not waiting for an assessment.');
    }
    if ((step.tutorRequest || action.reviewModelId) && action.answer.trim().length === 0) {
      throw invalidRequest('An answer is required.');
    }
    const next: StudyStep = {
      ...step,
      phase: 'awaiting_assessment',
      revision: step.revision + 1,
    };
    if (action.answer.trim().length > 0) next.answer = action.answer;
    else delete next.answer;
    return this.saveTransition(next, action.operationId, binding);
  }

  private documentWidgetsAvailable(step: StudyStep, document: LearningDocument): boolean {
    if (!documentHasSpecialistWidget(document)) return true;
    const modelId = step.tutorRequest?.modelId;
    const widgetsAllowed = this.widgetsAllowed;
    if (modelId === undefined || widgetsAllowed === undefined) return false;
    return widgetsAllowed(modelId, document);
  }

  private assertDocumentAnswerPhase(step: StudyStep): void {
    if (step.mode === 'recall') {
      if (step.phase !== 'awaiting_answer') {
        throw invalidRequest('Study step is not waiting for an answer.');
      }
      return;
    }
    if (step.phase !== 'awaiting_answer' && step.phase !== 'awaiting_assessment') {
      throw invalidRequest('Study step is not waiting for an assessment.');
    }
  }

  private answerDocument(
    action: Extract<StudyAction, { kind: 'answer' }>,
    step: StudyStep,
    document: LearningDocument,
    binding: string,
  ): StudyResult {
    if (step.answer !== undefined || step.selection !== undefined) {
      throw conflict(
        'This learning document already has a submitted answer.',
        LEARNING_DOMAIN_CODES.studyStepConflict,
      );
    }
    this.assertDocumentAnswerPhase(step);
    const interaction = documentInteraction(document);
    if (interaction.kind === 'invalid') {
      throw invalidRequest('The learning document has more than one response group.');
    }
    const widgetsAvailable = this.documentWidgetsAvailable(step, document);
    if (action.selection !== undefined) {
      return this.answerDocumentSelection(
        action,
        step,
        document,
        action.selection,
        interaction,
        widgetsAvailable,
        binding,
      );
    }
    if (interaction.kind === 'selection') {
      if (documentHasSpecialistWidget(document)) {
        return this.answerManualSpecialist(action, step, binding);
      }
      throw invalidRequest('A selection answer is required.');
    }
    return this.answerDocumentText(action, step, interaction, widgetsAvailable, binding);
  }

  private answerDocumentSelection(
    action: Extract<StudyAction, { kind: 'answer' }>,
    step: StudyStep,
    document: LearningDocument,
    selection: readonly string[],
    interaction: DocumentInteraction,
    widgetsAvailable: boolean,
    binding: string,
  ): StudyResult {
    if (action.answer !== '') {
      throw invalidRequest('Selection answers must use an empty text answer.');
    }
    if (interaction.kind !== 'selection') {
      throw invalidRequest('This question does not accept a selection answer.');
    }
    if (!widgetsAvailable) {
      throw invalidRequest('A required interactive widget is not available.');
    }
    const canonical = learningAnswer(document, selection);
    if (canonical === undefined) {
      throw invalidRequest('The selected answer is not valid for this question.');
    }
    this.assertReviewRequest(step, action.reviewModelId);
    this.assertCurrentConcept(step);
    return this.saveDocumentAnswer(action, step, binding, canonical, selection);
  }

  private answerManualSpecialist(
    action: Extract<StudyAction, { kind: 'answer' }>,
    step: StudyStep,
    binding: string,
  ): StudyResult {
    if (action.reviewModelId !== undefined) {
      throw invalidRequest('Manual resolution must not request paid review.');
    }
    if (action.answer.length > LEARNING_ANSWER_MAX_LENGTH) {
      throw invalidRequest('The answer is too long.');
    }
    if (action.answer.trim().length === 0) {
      throw invalidRequest('An answer is required.');
    }
    this.assertCurrentConcept(step);
    return this.saveDocumentAnswer(action, step, binding, action.answer, undefined);
  }

  private answerDocumentText(
    action: Extract<StudyAction, { kind: 'answer' }>,
    step: StudyStep,
    interaction: DocumentInteraction,
    widgetsAvailable: boolean,
    binding: string,
  ): StudyResult {
    const maxLength =
      interaction.kind === 'text' ? interaction.maxLength : LEARNING_ANSWER_MAX_LENGTH;
    if (action.answer.length > maxLength) {
      throw invalidRequest('The answer is too long.');
    }
    if (!widgetsAvailable && action.reviewModelId !== undefined) {
      throw invalidRequest('Paid review is not available for an unsupported interaction.');
    }
    this.assertReviewRequest(step, action.reviewModelId);
    this.assertCurrentConcept(step);
    if (action.answer.trim().length === 0) {
      throw invalidRequest('An answer is required.');
    }
    return this.saveDocumentAnswer(action, step, binding, action.answer, undefined);
  }

  private saveDocumentAnswer(
    action: Extract<StudyAction, { kind: 'answer' }>,
    step: StudyStep,
    binding: string,
    answer: string,
    selection: readonly string[] | undefined,
  ): StudyResult {
    const selectionValue = selection === undefined ? undefined : [...selection];
    if (step.mode === 'recall') {
      return this.saveTransition(
        {
          ...step,
          phase: 'discussing',
          answer,
          ...(selectionValue === undefined ? {} : { selection: selectionValue }),
          revision: step.revision + 1,
        },
        action.operationId,
        binding,
      );
    }
    return this.saveTransition(
      {
        ...step,
        phase: 'awaiting_assessment',
        answer,
        ...(selectionValue === undefined ? {} : { selection: selectionValue }),
        revision: step.revision + 1,
      },
      action.operationId,
      binding,
    );
  }

  private reveal(
    action: Extract<StudyAction, { kind: 'reveal' }>,
    step: StudyStep,
    binding: string,
  ): StudyResult {
    const document = step.tutorRequest?.document;
    if (document !== undefined && !document.blocks.some((block) => block.kind === 'reveal')) {
      throw invalidRequest('This question does not offer a reference reveal.');
    }
    if (step.revealed) return this.resultForStep(step);
    const currentVersion = this.learning.studyConceptVersion(step.conceptId);
    const view =
      currentVersion === step.conceptVersion ? this.learning.conceptView(step.conceptId) : null;
    const description = view?.description?.trim();
    const redacted = description === undefined ? undefined : this.redactText(description);
    const reference =
      redacted !== undefined &&
      redacted.length > 0 &&
      redacted.length <= LEARNING_SELF_EXPLANATION_MAX_LENGTH
        ? redacted
        : undefined;
    return this.saveTransition(
      {
        ...step,
        revealed: true,
        ...(reference === undefined ? {} : { reference }),
        revision: step.revision + 1,
      },
      action.operationId,
      binding,
    );
  }

  private skip(
    action: Extract<StudyAction, { kind: 'skip' }>,
    step: StudyStep,
    binding: string,
  ): StudyResult {
    return this.saveTransition(
      { ...step, phase: 'skipped', revision: step.revision + 1 },
      action.operationId,
      binding,
    );
  }

  private assertConfirmable(step: StudyStep): void {
    if (step.mode === 'recall') {
      if (step.phase !== 'discussing') {
        throw invalidRequest('Recall must be answered before confirmation.');
      }
      if (step.answer === undefined || step.answer.trim().length === 0) {
        throw invalidRequest('A recall answer is required.');
      }
      return;
    }
    if (step.phase !== 'awaiting_assessment') {
      throw invalidRequest('Diagnostic assessment is not ready to confirm.');
    }
  }

  private assertReviewRequest(step: StudyStep, reviewModelId: string | undefined): void {
    if (reviewModelId === undefined) return;
    const pinned = step.tutorRequest?.modelId;
    if (pinned !== undefined && pinned !== reviewModelId) {
      throw conflict(
        'The review model does not match the requested question.',
        LEARNING_DOMAIN_CODES.studyStepConflict,
      );
    }
    if (this.reviewAllowed !== undefined && !this.reviewAllowed(reviewModelId)) {
      throw new GatewayError({
        code: 'unauthorized',
        message: 'Paid answer review is not authorized for this model.',
      });
    }
  }

  private assertCurrentConcept(step: StudyStep): void {
    const issue = this.currentConceptIssue(step);
    if (issue !== undefined) throw conflict(issue.message, issue.domainCode);
  }

  private async confirm(
    action: Extract<StudyAction, { kind: 'confirm' }>,
    step: StudyStep,
    binding: string,
  ): Promise<StudyResult> {
    this.assertConfirmable(step);
    this.assertCurrentConcept(step);
    let selfExplanation: string | undefined;
    if (step.mode === 'recall') selfExplanation = step.answer;
    else if (step.answer !== undefined && step.answer.trim().length > 0) {
      selfExplanation = step.answer;
    }
    const attempt: AttemptInput = {
      conceptId: step.conceptId,
      mode: step.mode,
      outcome: action.outcome,
      sessionId: step.sessionId,
      ...(selfExplanation === undefined ? {} : { selfExplanation }),
    };
    let result: SyncTransactionCommitResult;
    try {
      result = await this.learning.confirmStudyStep({
        stepId: step.id,
        revision: action.revision,
        conceptVersion: step.conceptVersion,
        attempt,
      });
    } catch (error) {
      if (error instanceof SyncDomainError) throw mapSyncRejection(error);
      throw error;
    }
    if (result.status === 'rejected') throw mapSyncRejection(result.error);
    const receipt = this.learning.studyReceipt(step.id);
    if (
      receipt !== undefined &&
      (receipt.revision !== action.revision || receipt.outcome !== action.outcome)
    ) {
      throw conflict(
        'Study step was already confirmed with a different result.',
        LEARNING_DOMAIN_CODES.studyStepConflict,
      );
    }
    return this.projectConfirmed(
      step,
      receipt?.outcome ?? action.outcome,
      receipt?.syncId ?? result.syncId,
      action.operationId,
      binding,
    );
  }

  private projectConfirmed(
    step: StudyStep,
    outcome: StudyOutcome,
    syncId: number,
    operationId: string,
    binding: string,
  ): StudyResult {
    if (step.phase === 'completed' && step.outcome === outcome && step.syncId === syncId) {
      return this.resultForStep(step);
    }
    const completed: StudyStep = {
      ...step,
      revision: step.revision + 1,
      phase: 'completed',
      outcome,
      syncId,
    };
    try {
      const saved = this.store.saveStudyStep(completed, operationId, undefined, binding);
      this.pendingReconciliations.delete(step.id);
      this.chat.publishStudy(saved);
      return { step: saved.message.step, session: saved.session };
    } catch (error) {
      const latest = this.store.getStudyStep(step.id);
      if (
        latest !== undefined &&
        latest.phase === 'completed' &&
        latest.outcome === outcome &&
        latest.syncId === syncId
      ) {
        this.pendingReconciliations.delete(step.id);
        return this.resultForStep(latest);
      }
      this.pendingReconciliations.set(step.id, step.sessionId);
      this.reportError(error, 'study:confirm-projection');
      throw new GatewayError({
        code: 'llm_unavailable',
        message: 'Study result was recorded but could not be displayed. Reload or retry.',
        retryable: true,
      });
    }
  }
}
