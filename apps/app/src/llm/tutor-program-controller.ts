// New file (not derived from Paseo): MobX lifecycle controller for inline tutor program
// generation. Snapshots and events own the latest program link; explicit settings actions own
// generation, review, revisions, rejection, cancellation and application. Never applies a program
// locally and never polls.

import { LlmSettingsError, SyncRpcError } from '@ophinion/client/llm';
import type { ProgramGenerationRecord } from '@ophinion/protocol/program';
import type { TutorProgram, TutorProgramAction, TutorProgramReview } from '@ophinion/protocol/llm';
import { actionBound, makeObservable, observable, runInAction } from 'mobx';
import { chatId } from '../shell/session-history';

export interface TutorNotice {
  readonly title: string;
  readonly message: string;
}

export interface TutorProgramBackend {
  readonly identity: string | undefined;
  readonly connected: boolean;
  tutorProgramAction(args: TutorProgramAction): Promise<TutorProgramReview>;
}

export interface TutorProgramOverlay {
  readonly program: TutorProgram;
  readonly record?: ProgramGenerationRecord;
  readonly reviewToken?: string;
}

export interface LastProgramRevision {
  readonly generationId: string;
  readonly instruction: string;
  readonly operationId: string;
}

export interface SessionProgramState {
  readonly program: TutorProgram | null;
  readonly record: ProgramGenerationRecord | null;
  readonly reviewToken: string | null;
  readonly pending: TutorProgramAction['kind'] | null;
  readonly pendingMessageId: string | null;
  readonly error: TutorNotice | null;
  readonly errorMessageId: string | null;
  readonly notice: TutorNotice | null;
  readonly noticeMessageId: string | null;
  readonly autoReviewedGenerationId: string | null;
  readonly appliedGenerationId: string | null;
  readonly lastRevise: LastProgramRevision | null;
  readonly lastRetry: { readonly generationId: string; readonly operationId: string } | null;
}

const EMPTY_PROGRAM_STATE: SessionProgramState = Object.freeze({
  program: null,
  record: null,
  reviewToken: null,
  pending: null,
  pendingMessageId: null,
  error: null,
  errorMessageId: null,
  notice: null,
  noticeMessageId: null,
  autoReviewedGenerationId: null,
  appliedGenerationId: null,
  lastRevise: null,
  lastRetry: null,
});

type ProgramStatePatch = Partial<{
  -readonly [K in keyof SessionProgramState]: SessionProgramState[K];
}>;

export const TUTOR_PROGRAM_DISCONNECTED_ERROR =
  'Connect to the daemon to use Tutor. Plain chat and manual study still work.';
export const TUTOR_PROGRAM_ACCESS_DENIED_ERROR =
  'Tutor access is not available for this model. Check Models or continue manually.';
export const TUTOR_PROGRAM_DRIFT_MESSAGE =
  'The program or graph changed. Review the refreshed program and apply again.';
export const TUTOR_PROGRAM_REVIEW_FAILED_ERROR =
  'The program review could not be loaded. Try again.';
export const TUTOR_PROGRAM_GENERATE_FAILED_ERROR = 'The program could not be generated. Try again.';
export const TUTOR_PROGRAM_REVISE_FAILED_ERROR =
  'The program revision could not be requested. Try again.';
export const TUTOR_PROGRAM_REJECT_FAILED_ERROR = 'The program could not be rejected. Try again.';
export const TUTOR_PROGRAM_CANCEL_FAILED_ERROR =
  'The program generation could not be cancelled. Try again.';
export const TUTOR_PROGRAM_APPLY_FAILED_ERROR =
  'The program could not be applied. Review the program and try again.';
export const TUTOR_PROGRAM_UNAVAILABLE_ERROR =
  'This program offer or generation is no longer available.';
export const TUTOR_PROGRAM_UNCERTAIN_ERROR =
  'The connection changed before the program status was known. Try again.';
export const TUTOR_PROGRAM_CONNECTION_LOST_ERROR =
  'The connection was lost before the program status was known. Reconnect and check the program.';
export const TUTOR_PROGRAM_PROVIDER_UNAVAILABLE_ERROR =
  'The selected provider is unavailable. Check Models and try again.';
export const TUTOR_PROGRAM_PROVIDER_TIMEOUT_ERROR = 'The provider request timed out. Try again.';
export const TUTOR_PROGRAM_PROVIDER_BUDGET_ERROR =
  'The study budget has been reached. Check the budget and try again.';
export const TUTOR_PROGRAM_PROVIDER_CANCELLED_ERROR = 'The request was cancelled.';
export const TUTOR_PROGRAM_INVALID_ERROR = 'The program request is not valid.';
export const TUTOR_PROGRAM_BUSY_REASON = 'Wait for the current program action to finish.';
export const TUTOR_PROGRAM_CONNECT_REASON = 'Connect to the daemon to manage the program.';
export const TUTOR_PROGRAM_EMPTY_INSTRUCTION_ERROR = 'Enter revision instructions.';

interface FailureInfo {
  readonly code: string | null;
  readonly message: string;
}

interface Capture {
  readonly lifecycle: number;
  readonly identity: string | undefined;
  readonly connectionEpoch: number;
}

function failureOf(error: unknown): FailureInfo {
  if (error instanceof LlmSettingsError || error instanceof SyncRpcError) {
    return { code: error.envelope.code, message: error.envelope.message };
  }
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = typeof error.code === 'string' ? error.code : null;
    const message =
      'message' in error && typeof error.message === 'string' ? error.message : 'unknown';
    return { code, message };
  }
  return { code: null, message: 'unknown' };
}

function actionTitle(action: TutorProgramAction['kind']): string {
  switch (action) {
    case 'generate':
      return 'Program not started';
    case 'review':
      return 'Program review unavailable';
    case 'revise':
      return 'Revision not requested';
    case 'reject':
      return 'Program not rejected';
    case 'cancel':
      return 'Generation not cancelled';
    case 'apply':
      return 'Program not applied';
    case 'retry':
      return 'Program not retried';
  }
}

function actionRefusedMessage(action: TutorProgramAction['kind']): string {
  switch (action) {
    case 'generate':
      return TUTOR_PROGRAM_GENERATE_FAILED_ERROR;
    case 'review':
      return TUTOR_PROGRAM_REVIEW_FAILED_ERROR;
    case 'revise':
      return TUTOR_PROGRAM_REVISE_FAILED_ERROR;
    case 'reject':
      return TUTOR_PROGRAM_REJECT_FAILED_ERROR;
    case 'cancel':
      return TUTOR_PROGRAM_CANCEL_FAILED_ERROR;
    case 'apply':
      return TUTOR_PROGRAM_APPLY_FAILED_ERROR;
    case 'retry':
      return TUTOR_PROGRAM_GENERATE_FAILED_ERROR;
  }
}

function isRefusalCode(code: string | null, message: string): boolean {
  if (code === null) return false;
  if (
    code === 'invalid_request' ||
    code === 'conflict' ||
    code === 'not_found' ||
    code === 'unauthorized' ||
    code === 'permission_denied' ||
    code === 'forbidden' ||
    code === 'rejected'
  ) {
    return true;
  }
  return code === 'unavailable' && message === 'Not connected to the daemon';
}

function providerFailureMessage(failure: FailureInfo): string | null {
  switch (failure.code) {
    case 'llm_unavailable':
      return TUTOR_PROGRAM_PROVIDER_UNAVAILABLE_ERROR;
    case 'llm_timeout':
      return TUTOR_PROGRAM_PROVIDER_TIMEOUT_ERROR;
    case 'llm_budget_exhausted':
      return TUTOR_PROGRAM_PROVIDER_BUDGET_ERROR;
    case 'llm_cancelled':
      return TUTOR_PROGRAM_PROVIDER_CANCELLED_ERROR;
    case 'queue_full':
      return TUTOR_PROGRAM_PROVIDER_UNAVAILABLE_ERROR;
    default:
      return null;
  }
}

function failureNotice(action: TutorProgramAction['kind'], failure: FailureInfo): TutorNotice {
  if (
    failure.code === 'permission_denied' ||
    failure.code === 'unauthorized' ||
    failure.code === 'forbidden'
  ) {
    return { title: 'Tutor access denied', message: TUTOR_PROGRAM_ACCESS_DENIED_ERROR };
  }
  if (failure.code === 'not_found') {
    return { title: 'Program unavailable', message: TUTOR_PROGRAM_UNAVAILABLE_ERROR };
  }
  if (failure.code === 'invalid_request') {
    return { title: actionTitle(action), message: TUTOR_PROGRAM_INVALID_ERROR };
  }
  if (failure.code === 'unavailable') {
    if (failure.message === 'Not connected to the daemon') {
      return { title: 'Tutor unavailable', message: TUTOR_PROGRAM_DISCONNECTED_ERROR };
    }
    return { title: 'Program status not confirmed', message: TUTOR_PROGRAM_UNCERTAIN_ERROR };
  }
  if (failure.code === 'conflict') {
    return { title: 'Program changed', message: TUTOR_PROGRAM_GENERATE_FAILED_ERROR };
  }
  if (!isRefusalCode(failure.code, failure.message)) {
    const providerMessage = providerFailureMessage(failure);
    if (providerMessage !== null) {
      return { title: actionTitle(action), message: providerMessage };
    }
  }
  return { title: actionTitle(action), message: actionRefusedMessage(action) };
}

export class TutorProgramController {
  private readonly states = observable.map<string, SessionProgramState>(undefined, {
    deep: false,
  });
  private readonly actionTokens = new Map<string, number>();
  private readonly backend: () => TutorProgramBackend | null;
  private readonly onProgramApplied: () => void;
  private readonly onAccessDenied: (() => void) | undefined;
  private identity: string | undefined;
  private lifecycle = 0;
  private connectionEpoch = 0;
  private disposed = false;

  constructor(options: {
    readonly backend: () => TutorProgramBackend | null;
    readonly onProgramApplied: () => void;
    readonly onAccessDenied?: () => void;
  }) {
    this.backend = options.backend;
    this.onProgramApplied = options.onProgramApplied;
    this.onAccessDenied = options.onAccessDenied;
    makeObservable(this, {
      applyProgramSnapshot: actionBound,
      generateProgram: actionBound,
      refreshProgram: actionBound,
      reviseProgram: actionBound,
      rejectProgram: actionBound,
      cancelProgram: actionBound,
      applyProgram: actionBound,
      retryProgram: actionBound,
      clearNotice: actionBound,
      clearMessageFeedback: actionBound,
      clearSession: actionBound,
      clearAll: actionBound,
      setConnectionIdentity: actionBound,
      setConnected: actionBound,
      noteConnectionLost: actionBound,
      noteReconnected: actionBound,
      dispose: actionBound,
      revive: actionBound,
    });
  }

  stateFor(sessionId: string): SessionProgramState {
    return this.states.get(sessionId) ?? EMPTY_PROGRAM_STATE;
  }

  programFor(sessionId: string): TutorProgram | null {
    return this.stateFor(sessionId).program;
  }

  overlayForMessage(sessionId: string, messageId: string): TutorProgramOverlay | null {
    const state = this.stateFor(sessionId);
    if (state.program === null || state.program.messageId !== messageId) return null;
    return {
      program: state.program,
      ...(state.record !== null ? { record: state.record } : {}),
      ...(state.reviewToken !== null ? { reviewToken: state.reviewToken } : {}),
    };
  }

  busyMessageIdFor(sessionId: string): string | null {
    return this.stateFor(sessionId).pendingMessageId;
  }

  errorForMessage(sessionId: string, messageId: string): TutorNotice | null {
    const state = this.stateFor(sessionId);
    if (state.error === null) return null;
    if (state.errorMessageId !== null && state.errorMessageId !== messageId) return null;
    return state.error;
  }

  noticeForMessage(sessionId: string, messageId: string): TutorNotice | null {
    const state = this.stateFor(sessionId);
    if (state.notice === null) return null;
    if (state.noticeMessageId !== null && state.noticeMessageId !== messageId) return null;
    return state.notice;
  }

  errorForSession(sessionId: string): (TutorNotice & { readonly messageId?: string }) | null {
    const state = this.stateFor(sessionId);
    if (state.error === null) return null;
    return {
      ...state.error,
      ...(state.errorMessageId !== null ? { messageId: state.errorMessageId } : {}),
    };
  }

  noticeForSession(sessionId: string): (TutorNotice & { readonly messageId?: string }) | null {
    const state = this.stateFor(sessionId);
    if (state.notice === null) return null;
    return {
      ...state.notice,
      ...(state.noticeMessageId !== null ? { messageId: state.noticeMessageId } : {}),
    };
  }

  disabledReasonFor(sessionId: string): string | null {
    const state = this.stateFor(sessionId);
    if (state.pending !== null) return TUTOR_PROGRAM_BUSY_REASON;
    const backend = this.backend();
    if (backend === null || !backend.connected) return TUTOR_PROGRAM_CONNECT_REASON;
    return null;
  }

  clearNotice(sessionId: string): void {
    const state = this.states.get(sessionId);
    if (state === undefined) return;
    this.states.set(sessionId, { ...state, error: null, errorMessageId: null });
  }

  clearMessageFeedback(sessionId: string, messageId: string): void {
    const state = this.states.get(sessionId);
    if (state === undefined) return;
    const clearError = state.errorMessageId === messageId || state.errorMessageId === null;
    const clearNotice = state.noticeMessageId === messageId || state.noticeMessageId === null;
    if (!clearError && !clearNotice) return;
    this.states.set(sessionId, {
      ...state,
      ...(clearError ? { error: null, errorMessageId: null } : {}),
      ...(clearNotice ? { notice: null, noticeMessageId: null } : {}),
    });
  }

  applyProgramSnapshot(sessionId: string, program: TutorProgram | undefined): void {
    if (this.disposed || program === undefined) return;
    const previous = this.stateFor(sessionId);
    const generationChanged =
      previous.program !== null && previous.program.generationId !== program.generationId;
    const next: SessionProgramState = {
      ...previous,
      program,
      ...(generationChanged
        ? {
            record: null,
            reviewToken: null,
            autoReviewedGenerationId: null,
            lastRevise: null,
            lastRetry: null,
          }
        : {}),
    };
    this.states.set(sessionId, next);
    if (program.status === 'applied' && next.appliedGenerationId !== program.generationId) {
      this.states.set(sessionId, {
        ...next,
        appliedGenerationId: program.generationId,
      });
      this.onProgramApplied();
    }
    this.scheduleReadyReview(sessionId, next);
  }

  generateProgram(sessionId: string, messageId: string): Promise<TutorProgramReview | null> {
    const state = this.stateFor(sessionId);
    const program = state.program;
    if (
      program !== null &&
      program.messageId === messageId &&
      (program.status === 'failed' ||
        program.status === 'cancelled' ||
        program.status === 'rejected')
    ) {
      return this.retryProgram(sessionId, { messageId, generationId: program.generationId });
    }
    return this.runAction(sessionId, messageId, 'generate', (token) => ({
      token,
      action: { sessionId, messageId, kind: 'generate' },
      messageId,
    }));
  }

  retryProgram(
    sessionId: string,
    input: { readonly messageId: string; readonly generationId: string },
  ): Promise<TutorProgramReview | null> {
    return this.runAction(sessionId, input.messageId, 'retry', (token) => {
      const prior = this.stateFor(sessionId).lastRetry;
      const operationId =
        prior !== null && prior.generationId === input.generationId
          ? prior.operationId
          : chatId('operation');
      runInAction(() => {
        this.patchState(sessionId, {
          lastRetry: { generationId: input.generationId, operationId },
        });
      });
      return {
        token,
        action: {
          sessionId,
          messageId: input.messageId,
          kind: 'retry',
          generationId: input.generationId,
          operationId,
        },
        messageId: input.messageId,
      };
    });
  }

  refreshProgram(sessionId: string): Promise<TutorProgramReview | null> {
    if (this.disposed) return Promise.resolve(null);
    const state = this.stateFor(sessionId);
    const program = state.program;
    if (program === null) return Promise.resolve(null);
    return this.runAction(sessionId, program.messageId, 'review', (token) => ({
      token,
      action: {
        sessionId,
        messageId: program.messageId,
        kind: 'review',
        generationId: program.generationId,
      },
      messageId: program.messageId,
    }));
  }

  reviseProgram(
    sessionId: string,
    input: {
      readonly messageId: string;
      readonly generationId: string;
      readonly instruction: string;
    },
  ): Promise<TutorProgramReview | null> {
    const instruction = input.instruction.trim();
    if (instruction.length === 0) {
      runInAction(() => {
        this.patchState(sessionId, {
          error: {
            title: 'Revision not requested',
            message: TUTOR_PROGRAM_EMPTY_INSTRUCTION_ERROR,
          },
          errorMessageId: input.messageId,
        });
      });
      return Promise.resolve(null);
    }
    return this.runAction(sessionId, input.messageId, 'revise', (token) => {
      const prior = this.stateFor(sessionId).lastRevise;
      const operationId =
        prior !== null &&
        prior.generationId === input.generationId &&
        prior.instruction === instruction
          ? prior.operationId
          : chatId('operation');
      runInAction(() => {
        this.patchState(sessionId, {
          lastRevise: { generationId: input.generationId, instruction, operationId },
        });
      });
      return {
        token,
        action: {
          sessionId,
          messageId: input.messageId,
          kind: 'revise',
          generationId: input.generationId,
          instruction,
          operationId,
        },
        messageId: input.messageId,
      };
    });
  }

  rejectProgram(
    sessionId: string,
    input: { readonly messageId: string; readonly generationId: string },
  ): Promise<TutorProgramReview | null> {
    return this.runAction(sessionId, input.messageId, 'reject', (token) => ({
      token,
      action: {
        sessionId,
        messageId: input.messageId,
        kind: 'reject',
        generationId: input.generationId,
      },
      messageId: input.messageId,
    }));
  }

  cancelProgram(
    sessionId: string,
    input: { readonly messageId: string; readonly generationId: string },
  ): Promise<TutorProgramReview | null> {
    return this.runAction(sessionId, input.messageId, 'cancel', (token) => ({
      token,
      action: {
        sessionId,
        messageId: input.messageId,
        kind: 'cancel',
        generationId: input.generationId,
      },
      messageId: input.messageId,
    }));
  }

  applyProgram(
    sessionId: string,
    input: {
      readonly messageId: string;
      readonly generationId: string;
      readonly reviewToken: string;
    },
  ): Promise<TutorProgramReview | null> {
    return this.runAction(sessionId, input.messageId, 'apply', (token) => ({
      token,
      action: {
        sessionId,
        messageId: input.messageId,
        kind: 'apply',
        generationId: input.generationId,
        reviewToken: input.reviewToken,
      },
      messageId: input.messageId,
    }));
  }

  setConnectionIdentity(next: string | undefined): void {
    if (this.disposed) return;
    const previous = this.identity;
    this.identity = next;
    if (previous === next) return;
    this.lifecycle += 1;
    this.connectionEpoch += 1;
    for (const sessionId of Array.from(this.states.keys())) {
      this.actionTokens.set(sessionId, (this.actionTokens.get(sessionId) ?? 0) + 1);
    }
    if (previous !== undefined || next === undefined) this.clearAll();
  }

  setConnected(connected: boolean): void {
    if (this.disposed) return;
    if (connected) this.noteReconnected();
  }

  noteConnectionLost(): void {
    if (this.disposed) return;
    this.connectionEpoch += 1;
    for (const [sessionId, state] of Array.from(this.states.entries())) {
      this.actionTokens.set(sessionId, (this.actionTokens.get(sessionId) ?? 0) + 1);
      if (state.pending === null) continue;
      const notice = {
        title: 'Program status not confirmed',
        message: TUTOR_PROGRAM_CONNECTION_LOST_ERROR,
      };
      this.states.set(sessionId, {
        ...state,
        pending: null,
        pendingMessageId: null,
        error: notice,
        errorMessageId: state.pendingMessageId ?? state.program?.messageId ?? null,
      });
    }
  }

  noteReconnected(): void {
    if (this.disposed) return;
    for (const [sessionId, state] of Array.from(this.states.entries())) {
      if (state.program === null) continue;
      if (state.pending !== null) continue;
      if (state.program.status === 'ready' && state.reviewToken === null) {
        this.states.set(sessionId, { ...state, autoReviewedGenerationId: null });
      }
      this.scheduleReadyReview(sessionId, this.stateFor(sessionId));
    }
  }

  clearSession(sessionId: string): void {
    this.actionTokens.set(sessionId, (this.actionTokens.get(sessionId) ?? 0) + 1);
    this.states.delete(sessionId);
  }

  clearAll(): void {
    this.lifecycle += 1;
    this.connectionEpoch += 1;
    for (const sessionId of Array.from(this.states.keys())) {
      this.actionTokens.set(sessionId, (this.actionTokens.get(sessionId) ?? 0) + 1);
    }
    this.states.clear();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearAll();
  }

  revive(): void {
    if (this.disposed) this.disposed = false;
  }

  private capture(): Capture {
    return {
      lifecycle: this.lifecycle,
      identity: this.identity,
      connectionEpoch: this.connectionEpoch,
    };
  }

  private isCurrent(capture: Capture, sessionId: string, token: number): boolean {
    return (
      !this.disposed &&
      this.lifecycle === capture.lifecycle &&
      this.identity === capture.identity &&
      this.connectionEpoch === capture.connectionEpoch &&
      this.actionTokens.get(sessionId) === token
    );
  }

  private nextToken(sessionId: string): number {
    const token = (this.actionTokens.get(sessionId) ?? 0) + 1;
    this.actionTokens.set(sessionId, token);
    return token;
  }

  private patchState(sessionId: string, patch: ProgramStatePatch): SessionProgramState {
    const next = { ...this.stateFor(sessionId), ...patch };
    this.states.set(sessionId, next);
    return next;
  }

  private scheduleReadyReview(sessionId: string, state: SessionProgramState): void {
    const program = state.program;
    if (program === null || program.status !== 'ready') return;
    if (state.reviewToken !== null && state.record !== null) return;
    if (state.autoReviewedGenerationId === program.generationId) return;
    if (state.pending !== null) return;
    const backend = this.backend();
    if (backend === null || !backend.connected) return;
    runInAction(() => {
      this.patchState(sessionId, {
        autoReviewedGenerationId: program.generationId,
        pending: 'review',
        pendingMessageId: program.messageId,
        error: null,
        errorMessageId: null,
      });
    });
    void this.loadReviewInternal(
      sessionId,
      program.messageId,
      program.generationId,
      this.nextToken(sessionId),
    );
  }

  private runAction(
    sessionId: string,
    messageId: string,
    kind: TutorProgramAction['kind'],
    build: (token: number) => {
      readonly token: number;
      readonly action: TutorProgramAction;
      readonly messageId: string;
    },
  ): Promise<TutorProgramReview | null> {
    if (this.disposed) return Promise.resolve(null);
    if (this.stateFor(sessionId).pending !== null) return Promise.resolve(null);
    const backend = this.backend();
    if (backend === null || !backend.connected) {
      runInAction(() => {
        this.patchState(sessionId, {
          error: { title: actionTitle(kind), message: TUTOR_PROGRAM_DISCONNECTED_ERROR },
          errorMessageId: messageId,
        });
      });
      return Promise.resolve(null);
    }
    const token = this.nextToken(sessionId);
    const { action } = build(token);
    const capture = this.capture();
    runInAction(() => {
      this.patchState(sessionId, {
        pending: kind,
        pendingMessageId: messageId,
        error: null,
        errorMessageId: null,
        notice: null,
        noticeMessageId: null,
      });
    });
    return this.executeAction(sessionId, messageId, action, capture, token);
  }

  private async executeAction(
    sessionId: string,
    messageId: string,
    action: TutorProgramAction,
    capture: Capture,
    token: number,
  ): Promise<TutorProgramReview | null> {
    if (token <= 0) return null;
    const backend = this.backend();
    if (backend === null) return null;
    let review: TutorProgramReview | null = null;
    let failure: unknown = undefined;
    let failed = false;
    try {
      review = await backend.tutorProgramAction(action);
    } catch (error) {
      failed = true;
      failure = error;
    }
    if (!this.isCurrent(capture, sessionId, token)) return null;
    if (failed) {
      await this.handleActionFailure(sessionId, messageId, action, failure!);
      return null;
    }
    if (review === null) return null;
    runInAction(() => {
      this.patchState(sessionId, {
        pending: null,
        pendingMessageId: null,
        error: null,
        errorMessageId: null,
      });
      this.applyReviewResponse(sessionId, review, action.kind);
    });
    return review;
  }

  private async handleActionFailure(
    sessionId: string,
    messageId: string,
    action: TutorProgramAction,
    error: unknown,
  ): Promise<void> {
    const failure = failureOf(error);
    if (
      failure.code === 'permission_denied' ||
      failure.code === 'unauthorized' ||
      failure.code === 'forbidden'
    ) {
      this.onAccessDenied?.();
    }
    if (
      failure.code === 'conflict' &&
      (action.kind === 'apply' ||
        action.kind === 'review' ||
        action.kind === 'revise' ||
        action.kind === 'retry')
    ) {
      runInAction(() => {
        this.patchState(sessionId, {
          pending: null,
          pendingMessageId: null,
          ...(action.kind === 'apply'
            ? {
                reviewToken: null,
                notice: { title: 'Program changed', message: TUTOR_PROGRAM_DRIFT_MESSAGE },
                noticeMessageId: messageId,
              }
            : {}),
          ...(action.kind === 'revise' ? { lastRevise: null } : {}),
        });
      });
      if (action.kind === 'apply') {
        await this.refreshAfterConflict(sessionId, messageId, action.generationId);
      } else if (action.kind === 'revise' || action.kind === 'retry') {
        runInAction(() => {
          this.patchState(sessionId, {
            error: { title: 'Program changed', message: TUTOR_PROGRAM_DRIFT_MESSAGE },
            errorMessageId: messageId,
            ...(action.kind === 'revise' ? { lastRevise: null } : {}),
          });
        });
      } else {
        runInAction(() => {
          this.patchState(sessionId, {
            error: failureNotice(action.kind, failure),
            errorMessageId: messageId,
          });
        });
      }
      return;
    }
    runInAction(() => {
      this.patchState(sessionId, {
        pending: null,
        pendingMessageId: null,
        error: failureNotice(action.kind, failure),
        errorMessageId: messageId,
      });
    });
  }

  private async refreshAfterConflict(
    sessionId: string,
    messageId: string,
    generationId: string,
  ): Promise<void> {
    if (this.disposed) return;
    const backend = this.backend();
    if (backend === null || !backend.connected) {
      runInAction(() => {
        this.patchState(sessionId, {
          error: { title: 'Program review unavailable', message: TUTOR_PROGRAM_DISCONNECTED_ERROR },
          errorMessageId: messageId,
        });
      });
      return;
    }
    const token = this.nextToken(sessionId);
    const capture = this.capture();
    runInAction(() => {
      this.patchState(sessionId, {
        pending: 'review',
        pendingMessageId: messageId,
        autoReviewedGenerationId: generationId,
      });
    });
    await this.loadReviewInternal(sessionId, messageId, generationId, token, capture);
  }

  private async loadReviewInternal(
    sessionId: string,
    messageId: string,
    generationId: string,
    token: number,
    capture: Capture = this.capture(),
  ): Promise<void> {
    if (this.disposed) return;
    const backend = this.backend();
    if (backend === null) return;
    let review: TutorProgramReview | null = null;
    let failure: unknown = undefined;
    let failed = false;
    try {
      review = await backend.tutorProgramAction({
        sessionId,
        messageId,
        kind: 'review',
        generationId,
      });
    } catch (error) {
      failed = true;
      failure = error;
    }
    if (!this.isCurrent(capture, sessionId, token)) return;
    if (failed) {
      const failureInfo = failureOf(failure);
      if (
        failureInfo.code === 'permission_denied' ||
        failureInfo.code === 'unauthorized' ||
        failureInfo.code === 'forbidden'
      ) {
        this.onAccessDenied?.();
      }
      runInAction(() => {
        this.patchState(sessionId, {
          pending: null,
          pendingMessageId: null,
          autoReviewedGenerationId: null,
          error:
            failureInfo.code === 'conflict'
              ? { title: 'Program changed', message: TUTOR_PROGRAM_DRIFT_MESSAGE }
              : failureNotice('review', failureInfo),
          errorMessageId: messageId,
        });
      });
      return;
    }
    if (review === null) return;
    runInAction(() => {
      this.patchState(sessionId, {
        pending: null,
        pendingMessageId: null,
        error: null,
        errorMessageId: null,
      });
      this.applyReviewResponse(sessionId, review, 'review');
    });
  }

  private applyReviewResponse(
    sessionId: string,
    review: TutorProgramReview,
    kind: TutorProgramAction['kind'],
  ): void {
    const previous = this.stateFor(sessionId);
    const generationChanged =
      previous.program !== null && previous.program.generationId !== review.program.generationId;
    const nextRecord = review.record;
    const nextToken = review.reviewToken ?? null;
    const applied = review.program.status === 'applied' || nextRecord.status === 'applied';
    const shouldNotifyApplied =
      applied && previous.appliedGenerationId !== review.program.generationId;
    const patch: ProgramStatePatch = {
      program: review.program,
      record: nextRecord,
      reviewToken: nextToken,
      autoReviewedGenerationId:
        review.program.status === 'ready' && nextToken !== null
          ? review.program.generationId
          : null,
      ...(generationChanged ? { lastRevise: null, lastRetry: null } : {}),
      ...(kind === 'revise' && !generationChanged ? { lastRevise: null } : {}),
      ...(kind === 'retry' ? { lastRetry: null } : {}),
      ...(shouldNotifyApplied ? { appliedGenerationId: review.program.generationId } : {}),
    };
    const next = this.patchState(sessionId, patch);
    if (shouldNotifyApplied) this.onProgramApplied();
    if (review.program.status === 'ready' && next.reviewToken === null) {
      // A ready review without a token is not actionable; keep the state reviewable on retry.
      this.states.set(sessionId, {
        ...next,
        autoReviewedGenerationId: null,
        error:
          kind === 'review'
            ? { title: 'Program review unavailable', message: TUTOR_PROGRAM_REVIEW_FAILED_ERROR }
            : { title: actionTitle(kind), message: actionRefusedMessage(kind) },
        errorMessageId: review.program.messageId,
      });
    }
  }
}
