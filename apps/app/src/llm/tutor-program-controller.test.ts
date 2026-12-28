// New file (not derived from Paseo): tests for the inline tutor program lifecycle controller.

import { describe, expect, test, vi } from 'vitest';
import { LlmSettingsError, SyncRpcError } from '@ophinion/client/llm';
import type { ProgramGenerationRecord } from '@ophinion/protocol/program';
import type { TutorProgram, TutorProgramAction, TutorProgramReview } from '@ophinion/protocol/llm';
import {
  TUTOR_PROGRAM_ACCESS_DENIED_ERROR,
  TUTOR_PROGRAM_CONNECTION_LOST_ERROR,
  TUTOR_PROGRAM_DRIFT_MESSAGE,
  TutorProgramController,
  type TutorProgramBackend,
} from './tutor-program-controller';

const NOW = '2026-12-27T10:00:00.000Z';

function program(
  status: TutorProgram['status'] = 'queued',
  overrides: Partial<TutorProgram> = {},
): TutorProgram {
  return {
    sessionId: 'session-1',
    messageId: 'message-program',
    generationId: 'gen-1',
    status,
    updatedAt: NOW,
    ...overrides,
  };
}

function record(
  status: ProgramGenerationRecord['status'],
  overrides: Partial<ProgramGenerationRecord> = {},
): ProgramGenerationRecord {
  return {
    id: 'gen-1',
    source: { kind: 'chat', chatSessionId: 'session-1' },
    status,
    attempts: 1,
    maxAttempts: 2,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function review(
  nextProgram: TutorProgram,
  nextRecord: ProgramGenerationRecord,
  reviewToken?: string,
): TutorProgramReview {
  return {
    program: nextProgram,
    record: nextRecord,
    ...(reviewToken !== undefined ? { reviewToken } : {}),
  };
}

class FakeBackend implements TutorProgramBackend {
  identity: string | undefined = 'daemon-a';
  connected = true;
  readonly actions: TutorProgramAction[] = [];
  script:
    ((action: TutorProgramAction) => Promise<TutorProgramReview> | TutorProgramReview) | null =
    null;

  tutorProgramAction(action: TutorProgramAction): Promise<TutorProgramReview> {
    this.actions.push(action);
    if (this.script === null) throw new Error('Unexpected tutor program action');
    return Promise.resolve(this.script(action));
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

async function flush(turns = 4): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

function setup() {
  const backend = new FakeBackend();
  const applied = vi.fn();
  const denied = vi.fn();
  const controller = new TutorProgramController({
    backend: () => backend,
    onProgramApplied: applied,
    onAccessDenied: denied,
  });
  controller.setConnectionIdentity('daemon-a');
  return { backend, controller, applied, denied };
}

describe('TutorProgramController snapshots and review', () => {
  test('fetches review once on ready transition and skips duplicate ready snapshots', async () => {
    const { controller, backend } = setup();
    controller.applyProgramSnapshot('session-1', program('running'));
    expect(backend.actions).toEqual([]);

    const ready = review(program('ready'), record('ready'), 'token-1');
    backend.script = () => ready;
    controller.applyProgramSnapshot('session-1', program('ready'));
    controller.applyProgramSnapshot('session-1', program('ready'));
    await flush();

    expect(backend.actions).toEqual([
      {
        sessionId: 'session-1',
        messageId: 'message-program',
        kind: 'review',
        generationId: 'gen-1',
      },
    ]);
    expect(controller.stateFor('session-1')).toMatchObject({
      program: program('ready'),
      record: record('ready'),
      reviewToken: 'token-1',
      pending: null,
      error: null,
    });
    expect(controller.overlayForMessage('session-1', 'message-program')).toEqual(ready);
    expect(controller.overlayForMessage('session-1', 'other')).toBeNull();
    controller.dispose();
  });

  test('restores a ready program after reconnect without polling and retries a failed review', async () => {
    const { controller, backend } = setup();
    backend.connected = false;
    controller.applyProgramSnapshot('session-1', program('ready'));
    await flush();
    expect(backend.actions).toEqual([]);

    backend.connected = true;
    backend.script = () => {
      throw new SyncRpcError({
        code: 'unavailable',
        message: 'Temporary failure',
        retryable: true,
      });
    };
    controller.noteReconnected();
    await flush();
    expect(backend.actions).toHaveLength(1);
    expect(controller.stateFor('session-1')).toMatchObject({
      pending: null,
      reviewToken: null,
    });
    expect(controller.stateFor('session-1').error).toMatchObject({
      title: 'Program status not confirmed',
    });

    const ready = review(program('ready'), record('ready'), 'token-restored');
    backend.script = () => ready;
    controller.noteReconnected();
    await flush();
    expect(backend.actions).toHaveLength(2);
    expect(controller.stateFor('session-1')).toMatchObject({
      record: record('ready'),
      reviewToken: 'token-restored',
    });
    expect(controller.errorForSession('session-1')).toBeNull();
    controller.dispose();
  });

  test('notifies learning once when applied and handles applied snapshots without duplicate refresh', async () => {
    const { controller, backend, applied } = setup();
    backend.script = () => ({
      program: program('applied'),
      record: record('applied', { appliedSyncId: 9 }),
    });
    controller.applyProgramSnapshot('session-1', program('ready'));
    await flush();
    const appliedReview = await controller.applyProgram('session-1', {
      messageId: 'message-program',
      generationId: 'gen-1',
      reviewToken: 'token-1',
    });
    expect(appliedReview?.program.status).toBe('applied');
    expect(applied).toHaveBeenCalledTimes(1);
    controller.applyProgramSnapshot('session-1', program('applied'));
    expect(applied).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  test('refreshProgram returns null without a linked program', async () => {
    const { controller, backend } = setup();
    await expect(controller.refreshProgram('session-1')).resolves.toBeNull();
    expect(backend.actions).toEqual([]);
    controller.dispose();
  });
});

describe('TutorProgramController actions', () => {
  test('a new offer after an earlier applied program starts a fresh generate and replaces the overlay', async () => {
    const { controller, backend } = setup();
    backend.script = () =>
      review(
        program('queued', { messageId: 'message-new', generationId: 'gen-2' }),
        record('queued', { id: 'gen-2' }),
      );
    controller.applyProgramSnapshot('session-1', program('applied'));
    await controller.generateProgram('session-1', 'message-new');
    expect(backend.actions[0]).toEqual({
      sessionId: 'session-1',
      messageId: 'message-new',
      kind: 'generate',
    });
    expect(controller.overlayForMessage('session-1', 'message-program')).toBeNull();
    expect(controller.overlayForMessage('session-1', 'message-new')?.program.generationId).toBe(
      'gen-2',
    );
    controller.dispose();
  });

  test('generate is used only before a program exists; terminal states emit retry with durable operation ids', async () => {
    const { controller, backend } = setup();
    backend.script = (action) => {
      if (action.kind === 'generate') {
        return review(program('queued'), record('queued'));
      }
      if (action.kind === 'retry') {
        return review(
          program('running', { generationId: 'gen-2' }),
          record('running', { id: 'gen-2' }),
        );
      }
      throw new Error(`Unexpected ${action.kind}`);
    };
    await controller.generateProgram('session-1', 'message-program');
    expect(backend.actions).toEqual([
      { sessionId: 'session-1', messageId: 'message-program', kind: 'generate' },
    ]);

    controller.applyProgramSnapshot('session-1', program('failed'));
    const retried = await controller.generateProgram('session-1', 'message-program');
    expect(retried?.program.generationId).toBe('gen-2');
    const retryAction = backend.actions[1];
    expect(retryAction).toMatchObject({
      sessionId: 'session-1',
      messageId: 'message-program',
      kind: 'retry',
      generationId: 'gen-1',
      operationId: expect.any(String),
    });

    controller.applyProgramSnapshot('session-1', program('failed', { generationId: 'gen-2' }));
    await controller.generateProgram('session-1', 'message-program');
    const nextRetry = backend.actions[2];
    expect(nextRetry).toMatchObject({ kind: 'retry', generationId: 'gen-2' });
    expect(nextRetry?.kind === 'retry' ? nextRetry.operationId : '').not.toBe(
      retryAction?.kind === 'retry' ? retryAction.operationId : '',
    );
    controller.dispose();
  });

  test('reuses retry and revise operation ids after uncertain transport failures', async () => {
    const { controller, backend } = setup();
    controller.applyProgramSnapshot('session-1', program('failed'));
    const first = deferred<TutorProgramReview>();
    backend.script = () => first.promise;
    const pendingRetry = controller.retryProgram('session-1', {
      messageId: 'message-program',
      generationId: 'gen-1',
    });
    await flush();
    first.reject(
      new SyncRpcError({ code: 'unavailable', message: 'socket closed', retryable: true }),
    );
    await expect(pendingRetry).resolves.toBeNull();
    expect(controller.stateFor('session-1').error?.title).toBe('Program status not confirmed');

    backend.script = () =>
      review(
        program('ready', { generationId: 'gen-2' }),
        record('ready', { id: 'gen-2' }),
        'token-2',
      );
    await controller.retryProgram('session-1', {
      messageId: 'message-program',
      generationId: 'gen-1',
    });
    const retries = backend.actions.filter((action) => action.kind === 'retry');
    expect(retries).toHaveLength(2);
    expect(retries[0]?.kind === 'retry' ? retries[0].operationId : null).toBe(
      retries[1]?.kind === 'retry' ? retries[1].operationId : null,
    );

    controller.applyProgramSnapshot('session-1', program('ready', { generationId: 'gen-2' }));
    const failedRevise = deferred<TutorProgramReview>();
    backend.script = () => failedRevise.promise;
    const revising = controller.reviseProgram('session-1', {
      messageId: 'message-program',
      generationId: 'gen-2',
      instruction: 'Add async debugging',
    });
    await flush();
    failedRevise.reject(
      new SyncRpcError({ code: 'unavailable', message: 'socket closed', retryable: true }),
    );
    await expect(revising).resolves.toBeNull();
    backend.script = () =>
      review(
        program('running', { generationId: 'gen-3' }),
        record('running', { id: 'gen-3', instruction: 'Add async debugging' }),
      );
    await controller.reviseProgram('session-1', {
      messageId: 'message-program',
      generationId: 'gen-2',
      instruction: 'Add async debugging',
    });
    const revisions = backend.actions.filter((action) => action.kind === 'revise');
    expect(revisions).toHaveLength(2);
    expect(revisions[0]?.kind === 'revise' ? revisions[0].operationId : null).toBe(
      revisions[1]?.kind === 'revise' ? revisions[1].operationId : null,
    );
    controller.dispose();
  });

  test('rejects blank revision instructions without a daemon call', async () => {
    const { controller, backend } = setup();
    controller.applyProgramSnapshot('session-1', program('ready'));
    backend.script = () => review(program('ready'), record('ready'), 'token-1');
    await flush();
    backend.actions.length = 0;

    await expect(
      controller.reviseProgram('session-1', {
        messageId: 'message-program',
        generationId: 'gen-1',
        instruction: '   ',
      }),
    ).resolves.toBeNull();
    expect(backend.actions).toEqual([]);
    expect(controller.stateFor('session-1').error).toMatchObject({
      title: 'Revision not requested',
      message: 'Enter revision instructions.',
    });
    controller.dispose();
  });

  test('apply conflict refreshes the review and requires a second confirmation with the new token', async () => {
    const { controller, backend, applied } = setup();
    const readyOne = review(program('ready'), record('ready'), 'token-1');
    controller.applyProgramSnapshot('session-1', program('ready'));
    backend.script = () => readyOne;
    await flush();
    backend.actions.length = 0;

    const readyTwo = review(program('ready'), record('ready', { diff: undefined }), 'token-2');
    backend.script = (action) => {
      if (action.kind === 'apply') {
        if (action.reviewToken === 'token-1') {
          throw new LlmSettingsError({ code: 'conflict', message: 'stale diff', retryable: false });
        }
        return review(program('applied'), record('applied', { appliedSyncId: 4 }));
      }
      if (action.kind === 'review') return readyTwo;
      throw new Error(`Unexpected ${action.kind}`);
    };

    await expect(
      controller.applyProgram('session-1', {
        messageId: 'message-program',
        generationId: 'gen-1',
        reviewToken: 'token-1',
      }),
    ).resolves.toBeNull();
    await flush(6);
    expect(backend.actions.map((action) => action.kind)).toEqual(['apply', 'review']);
    expect(controller.stateFor('session-1')).toMatchObject({
      pending: null,
      reviewToken: 'token-2',
      notice: { title: 'Program changed', message: TUTOR_PROGRAM_DRIFT_MESSAGE },
    });
    expect(applied).not.toHaveBeenCalled();

    const retried = await controller.applyProgram('session-1', {
      messageId: 'message-program',
      generationId: 'gen-1',
      reviewToken: 'token-2',
    });
    expect(retried?.program.status).toBe('applied');
    expect(applied).toHaveBeenCalledTimes(1);
    expect(controller.stateFor('session-1').notice).toBeNull();
    controller.dispose();
  });

  test('maps permission denial to a safe notice and access refresh callback', async () => {
    const { controller, backend, denied } = setup();
    backend.script = () => {
      throw new LlmSettingsError({
        code: 'permission_denied',
        message: 'raw secret path /home/user/private',
        retryable: false,
      });
    };
    await controller.generateProgram('session-1', 'message-program');
    expect(denied).toHaveBeenCalledTimes(1);
    const state = controller.stateFor('session-1');
    expect(state.error).toEqual({
      title: 'Tutor access denied',
      message: TUTOR_PROGRAM_ACCESS_DENIED_ERROR,
    });
    expect(state.error?.message).not.toContain('/home/user');
    controller.dispose();
  });

  test('reject and cancel delegate and update linked state', async () => {
    const { controller, backend } = setup();
    backend.script = (action) => {
      if (action.kind === 'review') return review(program('ready'), record('ready'), 'token-1');
      if (action.kind === 'reject') return review(program('rejected'), record('rejected'));
      if (action.kind === 'cancel') return review(program('cancelled'), record('cancelled'));
      throw new Error(`Unexpected ${action.kind}`);
    };
    controller.applyProgramSnapshot('session-1', program('ready'));
    await flush();
    await controller.rejectProgram('session-1', {
      messageId: 'message-program',
      generationId: 'gen-1',
    });
    expect(controller.stateFor('session-1').program?.status).toBe('rejected');
    await controller.cancelProgram('session-1', {
      messageId: 'message-program',
      generationId: 'gen-1',
    });
    expect(controller.stateFor('session-1').program?.status).toBe('cancelled');
    expect(backend.actions.map((action) => action.kind)).toEqual(['review', 'reject', 'cancel']);
    controller.dispose();
  });
});

describe('TutorProgramController recovery boundaries', () => {
  test('connection loss clears pending and ignores a late action result', async () => {
    const { controller, backend } = setup();
    const ready = review(program('ready'), record('ready'), 'token-1');
    controller.applyProgramSnapshot('session-1', program('ready'));
    backend.script = () => ready;
    await flush();
    backend.actions.length = 0;

    const pending = deferred<TutorProgramReview>();
    backend.script = () => pending.promise;
    const applying = controller.applyProgram('session-1', {
      messageId: 'message-program',
      generationId: 'gen-1',
      reviewToken: 'token-1',
    });
    await flush();
    expect(controller.stateFor('session-1').pending).toBe('apply');
    controller.noteConnectionLost();
    expect(controller.stateFor('session-1')).toMatchObject({
      pending: null,
      pendingMessageId: null,
    });
    expect(controller.stateFor('session-1').error?.message).toBe(
      TUTOR_PROGRAM_CONNECTION_LOST_ERROR,
    );
    pending.resolve(review(program('applied'), record('applied')));
    await expect(applying).resolves.toBeNull();
    expect(controller.stateFor('session-1').program?.status).toBe('ready');
    controller.dispose();
  });

  test('identity change clears program state and ignores late results', async () => {
    const { controller, backend } = setup();
    backend.script = () => review(program('ready'), record('ready'), 'token-1');
    controller.applyProgramSnapshot('session-1', program('ready'));
    await flush();
    const pending = deferred<TutorProgramReview>();
    backend.script = () => pending.promise;
    const applying = controller.applyProgram('session-1', {
      messageId: 'message-program',
      generationId: 'gen-1',
      reviewToken: 'token-1',
    });
    await flush();
    controller.setConnectionIdentity('daemon-b');
    expect(controller.stateFor('session-1').program).toBeNull();
    pending.resolve(review(program('applied'), record('applied')));
    await expect(applying).resolves.toBeNull();
    expect(controller.stateFor('session-1').program).toBeNull();
    controller.dispose();
  });

  test('generation snapshot changes reset record, token and pending retry state', async () => {
    const { controller, backend } = setup();
    backend.script = () => review(program('ready'), record('ready'), 'token-1');
    controller.applyProgramSnapshot('session-1', program('ready'));
    await flush();
    expect(controller.stateFor('session-1').reviewToken).toBe('token-1');
    controller.applyProgramSnapshot(
      'session-1',
      program('queued', { generationId: 'gen-2', messageId: 'message-program' }),
    );
    expect(controller.stateFor('session-1')).toMatchObject({
      reviewToken: null,
      record: null,
    });
    controller.dispose();
  });
});
