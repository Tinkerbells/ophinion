// New file (not derived from Paseo): shell model tests for tutor consent and guided turns.

import { afterEach, describe, expect, test, vi } from 'vitest';
import { LlmSettingsError } from '@ophinion/client/llm';
import type {
  ChatSessionSummary,
  LearningBlock,
  LearningDocument,
  StudyAction,
  StudyResult,
  StudyStep,
  TutorAccess,
  TutorProgramAction,
  TutorProgramReview,
} from '@ophinion/protocol/llm';
import { LEARNING_INPUT_MAX_LENGTH, TUTOR_RESPONSE_TEXT } from '@ophinion/protocol/llm';
import type { ProgramGenerationRecord } from '@ophinion/protocol/program';
import type {
  ComposerAttachment,
  ModelOption,
  ModelSelection,
  ShellMessage,
  ShellSessionSummary,
} from '@ophinion/ui';
import type { StudyLearningBackend } from '../llm/study-controller';
import { learningWidgets } from './learning-widgets';
import {
  LEARNING_HINT_REQUEST_DRAFT,
  ShellModel,
  TUTOR_ACCESS_UPDATE_FAILED_ERROR,
} from './model.js';
import {
  WORKSPACE_PROVIDER_REASON,
  WORKSPACE_TUTOR_REASON,
  WorkspaceSendError,
  type WorkspaceReply,
  type WorkspaceSession,
  type WorkspaceSource,
} from './workspace-source.js';

vi.mock('@ophinion/ui', async () => ({
  ...(await import('../../../../packages/ui/src/components/ui/shell/registry')),
  ...(await import('../../../../packages/ui/src/components/ui/shell/safe-reason')),
  ...(await import('../../../../packages/ui/src/components/ui/shell/composer-attachment-uri')),
  ...(await import('../../../../packages/ui/src/components/ui/shell/slash-commands')),
  supportedLearningWidgets: ['ai-tutor/Ordering@1', 'ai-tutor/Matching@1', 'ai-tutor/CodeTrace@1'],
}));

afterEach(() => {
  learningWidgets.setEnabled(true);
});

const NOW = '2026-12-27T10:00:00.000Z';
const MODEL_A = 'main/alpha';
const MODEL_B = 'main/beta';

function summary(id: string, modelId = MODEL_A): ChatSessionSummary {
  return {
    id,
    title: 'Tutor session',
    modelId,
    busy: false,
    createdAt: NOW,
    updatedAt: NOW,
    lastActivityAt: NOW,
  };
}

function step(overrides: Partial<StudyStep> = {}): StudyStep {
  return {
    id: 'step-1',
    sessionId: 'session-1',
    conceptId: 'concept-1',
    conceptVersion: 'v1',
    title: 'Scope',
    topic: 'javascript',
    prompt: 'Explain Scope from memory.',
    mode: 'recall',
    reason: 'new',
    phase: 'awaiting_answer',
    revision: 3,
    revealed: false,
    ...overrides,
  };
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

function codeTraceDocument(): LearningDocument {
  return learningDocument(
    [
      {
        id: 'block-trace',
        kind: 'codeTrace',
        label: 'Trace the callbacks',
        text: 'setTimeout(() => log("a"))',
        widget: { owner: 'ai-tutor', name: 'CodeTrace', version: 1 },
      },
      { id: 'block-answer', kind: 'answer', label: 'Describe the order' },
      { id: 'block-submit', kind: 'submit' },
    ],
    'occurrence-trace',
  );
}

function documentStep(document: LearningDocument, overrides: Partial<StudyStep> = {}): StudyStep {
  return step({
    phase: 'awaiting_answer',
    revision: 1,
    tutorRequest: {
      messageId: 'message-1',
      callId: 'call-1',
      modelId: MODEL_A,
      document,
    },
    ...overrides,
  });
}

const CATALOG: readonly ModelOption[] = [
  { id: MODEL_A, label: 'Alpha Model', providerLabel: 'Main', status: 'ready' },
  { id: MODEL_B, label: 'Beta Model', providerLabel: 'Main', status: 'ready' },
];

interface Submission {
  readonly id: string;
  readonly text: string;
  readonly turn: unknown;
  readonly selection: ModelSelection;
  readonly history?: readonly ShellMessage[];
}

class TutorSource implements WorkspaceSource {
  historyIdentity: string | undefined = 'daemon:a';
  studyConnected = true;
  tutorConnected = true;
  readonly sent: Submission[] = [];
  readonly studyActions: StudyAction[] = [];
  readonly activeLookups: { sessionId?: string }[] = [];
  readonly tutorProgramActions: TutorProgramAction[] = [];
  readonly accessLookups: { modelId: string }[] = [];
  readonly accessUpdates: {
    modelId: string;
    enabled: boolean;
    discoverWidgets?: boolean;
  }[] = [];
  readonly access = new Map<string, TutorAccess>([
    [MODEL_A, { enabled: true, available: true }],
    [MODEL_B, { enabled: false, available: true }],
  ]);
  accessError: Error | null = null;
  setAccessError: Error | null = null;
  accessGate: Promise<TutorAccess> | null = null;
  sendError: Error | null = null;
  programReview: TutorProgramReview | null = null;
  programActionScript:
    ((action: TutorProgramAction) => Promise<TutorProgramReview> | TutorProgramReview) | null =
    null;
  studyScript: ((action: StudyAction) => StudyResult | Promise<StudyResult>) | null = null;
  private sessionMessages = new Map<string, ShellMessage[]>();
  private sessionProgram = new Map<string, WorkspaceSession['program']>();
  private sessionActiveStep = new Map<string, StudyStep>();

  listSessions(): Promise<readonly ShellSessionSummary[]> {
    return Promise.resolve([]);
  }

  listSessionPage() {
    return Promise.resolve({ sessions: [], hasOlder: false });
  }

  subscribeSessions(): () => void {
    return () => undefined;
  }

  loadSession(id: string): Promise<WorkspaceSession> {
    const active = this.sessionActiveStep.get(id);
    const program = this.sessionProgram.get(id);
    return Promise.resolve({
      id,
      title: 'Tutor session',
      summary: summary(id),
      messages: [...(this.sessionMessages.get(id) ?? [])],
      ...(active !== undefined ? { activeStep: active } : {}),
      ...(program !== undefined ? { program } : {}),
      hasOlder: false,
    });
  }

  setSessionMessages(id: string, messages: ShellMessage[]): void {
    this.sessionMessages.set(id, messages);
  }

  setSessionProgram(id: string, program: WorkspaceSession['program']): void {
    this.sessionProgram.set(id, program);
  }

  setActiveStep(id: string, active: StudyStep): void {
    this.sessionActiveStep.set(id, active);
  }

  subscribeSession(): () => void {
    return () => undefined;
  }

  sendMessage(
    id: string,
    text: string,
    selection: ModelSelection,
    _signal: AbortSignal,
    _attachments?: readonly ComposerAttachment[],
    history?: readonly ShellMessage[],
    _observer?: unknown,
    turn?: unknown,
  ): Promise<WorkspaceReply> {
    this.sent.push({
      id,
      text,
      turn,
      selection,
      ...(history !== undefined ? { history } : {}),
    });
    if (this.sendError !== null) return Promise.reject(this.sendError);
    return Promise.resolve({
      text: 'Tutor reply',
      ...(turn
        ? { assistantMessageId: (turn as { assistantMessageId: string }).assistantMessageId }
        : {}),
      ...(turn
        ? { learnerMessageId: (turn as { learnerMessageId: string }).learnerMessageId }
        : {}),
    });
  }

  async studyAction(action: StudyAction): Promise<StudyResult> {
    this.studyActions.push(action);
    return this.studyScript?.(action) ?? {};
  }

  async getActiveStudyStep(args: { sessionId?: string } = {}): Promise<StudyResult> {
    this.activeLookups.push(args);
    return {};
  }

  async getTutorAccess(args: { modelId: string }): Promise<TutorAccess> {
    this.accessLookups.push(args);
    if (this.accessGate !== null) return this.accessGate;
    if (this.accessError !== null) throw this.accessError;
    return this.access.get(args.modelId) ?? { enabled: false, available: false, reason: 'missing' };
  }

  async setTutorAccess(args: {
    modelId: string;
    enabled: boolean;
    discoverWidgets?: boolean;
  }): Promise<TutorAccess> {
    this.accessUpdates.push(args);
    if (this.setAccessError !== null) throw this.setAccessError;
    const current = this.access.get(args.modelId) ?? { enabled: false, available: true };
    const next = {
      ...current,
      enabled: args.enabled,
      ...(args.discoverWidgets === undefined ? {} : { discoverWidgets: args.discoverWidgets }),
    };
    this.access.set(args.modelId, next);
    return next;
  }

  async tutorProgramAction(action: TutorProgramAction): Promise<TutorProgramReview> {
    this.tutorProgramActions.push(action);
    if (this.programActionScript !== null) return this.programActionScript(action);
    if (this.programReview !== null) return this.programReview;
    throw new Error(`Unexpected program action ${action.kind}`);
  }
}

class FakeLearning implements StudyLearningBackend {
  status = 'ready';
  error: string | null = null;
  graph = [];
  plan = [];
  studyPending = false;
  refreshCalls = 0;

  async refresh(): Promise<void> {
    this.refreshCalls += 1;
  }

  async createConcept(): Promise<void> {
    await Promise.resolve();
  }
}

async function flush(turns = 12): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

function setup() {
  const source = new TutorSource();
  const shell = new ShellModel(source);
  const learning = new FakeLearning();
  shell.setStudyLearning(learning);
  shell.useExternalModelCatalog(CATALOG);
  shell.syncStudyConnection('daemon:a', true);
  return { source, shell, learning };
}

describe('ShellModel tutor consent', () => {
  test('loads access per encoded model and toggles only the selected model', async () => {
    const { source, shell } = setup();
    await flush();
    expect(source.accessLookups.map((args) => args.modelId)).toEqual([MODEL_A]);
    expect(shell.tutorAccessFor(MODEL_A)).toEqual({ enabled: true, available: true });
    expect(shell.tutorAccessFor(MODEL_B)).toBeNull();
    await expect(shell.ensureTutorAccess(MODEL_B)).resolves.toEqual({
      enabled: false,
      available: true,
    });
    expect(shell.tutorEnabledForSelection({ modelId: MODEL_A })).toBe(true);
    expect(shell.tutorEnabledForSelection({ modelId: MODEL_B })).toBe(false);

    const result = await shell.setTutorAccess(MODEL_A, false);
    expect(result).toEqual({ ok: true });
    expect(source.accessUpdates).toEqual([{ modelId: MODEL_A, enabled: false }]);
    expect(shell.tutorAccessFor(MODEL_A)).toEqual({ enabled: false, available: true });
    expect(shell.tutorEnabledForSelection({ modelId: MODEL_A })).toBe(false);
    shell.dispose();
  });

  test('invalidating access refreshes the active encoded model after provider changes', async () => {
    const { source, shell } = setup();
    await flush();
    source.access.set(MODEL_A, {
      enabled: false,
      available: false,
      reason: 'Provider tools are off.',
    });
    const before = source.accessLookups.length;
    shell.invalidateTutorAccess();
    await flush();
    expect(source.accessLookups).toHaveLength(before + 1);
    expect(shell.tutorAccessFor(MODEL_A)).toEqual({
      enabled: false,
      available: false,
      reason: 'Provider tools are off.',
    });
    shell.dispose();
  });

  test('surfaces safe access load and update failures and keeps plain chat available', async () => {
    const { source, shell } = setup();
    await flush();
    source.accessError = new Error('raw /home/private failure');
    await shell.refreshTutorAccess(MODEL_A);
    expect(shell.tutorAccessErrorFor(MODEL_A)).toBe(
      'Tutor access could not be checked. Check the connection and try again.',
    );
    expect(shell.tutorAccessErrorFor(MODEL_A)).not.toContain('/home/private');

    source.accessError = null;
    source.setAccessError = new Error('raw failure');
    await expect(shell.setTutorAccess(MODEL_A, true)).resolves.toEqual({
      ok: false,
      message: TUTOR_ACCESS_UPDATE_FAILED_ERROR,
    });
    expect(shell.tutorAccessBusyFor(MODEL_A)).toBe(false);

    const id = shell.newSession();
    shell.setDraft(id, 'Plain question');
    await shell.send();
    expect(source.sent[0]?.text).toBe('Plain question');
    expect(source.sent[0]?.turn).toMatchObject({ tutor: { intent: 'conversation' } });
    shell.dispose();
  });

  test('forwards discoverWidgets only when provided', async () => {
    const { source, shell } = setup();
    await flush();
    await shell.setTutorAccess(MODEL_A, false);
    expect(source.accessUpdates.at(-1)).toEqual({ modelId: MODEL_A, enabled: false });
    await shell.setTutorAccess(MODEL_A, true, true);
    expect(source.accessUpdates.at(-1)).toEqual({
      modelId: MODEL_A,
      enabled: true,
      discoverWidgets: true,
    });
    await shell.setTutorAccess(MODEL_A, true, false);
    expect(source.accessUpdates.at(-1)).toEqual({
      modelId: MODEL_A,
      enabled: true,
      discoverWidgets: false,
    });
    shell.dispose();
  });

  test('does not attach tutor metadata when access is unavailable or off', async () => {
    const { source, shell } = setup();
    await flush();
    source.access.set(MODEL_A, {
      enabled: true,
      available: false,
      reason: 'Provider tools are disabled.',
    });
    await shell.refreshTutorAccess(MODEL_A);
    expect(shell.tutorActionDisabledReason(null)).toBe('Provider tools are disabled.');
    const id = shell.newSession();
    shell.setDraft(id, 'Plain question');
    await shell.send();
    expect(source.sent[0]?.turn).toEqual({
      create: true,
      learnerMessageId: expect.any(String),
      assistantMessageId: expect.any(String),
      goal: undefined,
    });
    shell.dispose();
  });
});

describe('ShellModel guided tutor turns', () => {
  test('natural chat waits for in-flight tutor access before building the turn', async () => {
    const source = new TutorSource();
    let resolveAccess!: (access: TutorAccess) => void;
    source.accessGate = new Promise<TutorAccess>((resolve) => {
      resolveAccess = resolve;
    });
    const shell = new ShellModel(source);
    shell.setStudyLearning(new FakeLearning());
    shell.useExternalModelCatalog(CATALOG);
    shell.syncStudyConnection('daemon:a', true);
    const id = shell.newSession();
    shell.setDraft(id, 'Teach me closures');
    const sending = shell.send();
    await flush();
    expect(source.sent).toEqual([]);
    expect(shell.isBusy(id)).toBe(false);
    resolveAccess({ enabled: true, available: true });
    await sending;
    expect(source.sent[0]?.turn).toMatchObject({ tutor: { intent: 'conversation' } });
    shell.dispose();
  });

  test('ordinary enabled natural chat asks with active step binding and no model tools on ordinary disabled chat', async () => {
    const { source, shell } = setup();
    await flush();
    const id = shell.newSession();
    const active = step({ sessionId: id, id: 'step-active', revision: 4 });
    shell.study.applySnapshot(id, { id, title: 'Scope', messages: [], activeStep: active });
    shell.setDraft(id, 'What is a closure?');
    await shell.send();
    expect(source.sent[0]?.turn).toMatchObject({
      tutor: { intent: 'conversation', stepId: 'step-active', revision: 4 },
    });

    source.access.set(MODEL_A, { enabled: false, available: true });
    await shell.refreshTutorAccess(MODEL_A);
    shell.setDraft(id, 'Ordinary question');
    await shell.send();
    const last = source.sent[1]?.turn;
    expect(last).toEqual({
      create: false,
      learnerMessageId: expect.any(String),
      assistantMessageId: expect.any(String),
      goal: undefined,
    });
    shell.dispose();
  });

  test('conversation keeps active step binding, skips read-only forks and leaves local drafts alone', async () => {
    const { source, shell } = setup();
    await flush();
    const id = shell.newSession();
    const active = step({ sessionId: id, id: 'step-active', revision: 5, answer: 'submitted' });
    shell.study.applySnapshot(id, { id, title: 'Scope', messages: [], activeStep: active });
    shell.setDraft(id, 'Ask draft');
    shell.study.setAnswerDraft(id, active.id, 'Answer draft');
    shell.setComposerIntent(id, 'ask');

    await shell.send();
    expect(source.sent[0]?.text).toBe('Ask draft');
    expect(source.sent[0]?.turn).toMatchObject({
      tutor: { intent: 'conversation', stepId: 'step-active', revision: 5 },
    });
    expect(shell.draftFor(id)).toBe('');
    expect(shell.study.answerDraftFor(id, active.id)).toBe('Answer draft');

    const forkStep = step({
      sessionId: id,
      id: 'step-fork',
      revision: 1,
      readOnly: true,
      tutorRequest: { messageId: 'message-1', callId: 'call-1', modelId: MODEL_A },
    });
    shell.study.applySnapshot(id, {
      id,
      title: 'Scope',
      messages: [],
      activeStep: forkStep,
    });
    expect(shell.reviewModelIdFor(id)).toBeUndefined();
    expect(shell.answerIntentFor(id)).toBeNull();
    shell.setDraft(id, 'New conversation');
    await shell.send();
    expect(source.sent[1]?.turn).toEqual({
      create: false,
      learnerMessageId: expect.any(String),
      assistantMessageId: expect.any(String),
      goal: undefined,
      tutor: { intent: 'conversation' },
    });
    shell.dispose();
  });

  test('home conversation sends tutor conversation metadata without synthetic prompts', async () => {
    const { source, shell } = setup();
    await flush();
    shell.setHomeDraft('Help me learn closures');
    await shell.send();
    await flush();
    expect(source.sent[0]?.text).toBe('Help me learn closures');
    expect(source.sent[0]?.turn).toMatchObject({ tutor: { intent: 'conversation' } });
    shell.dispose();
  });
});

describe('ShellModel answer feedback responses', () => {
  function savedAnswer(
    action: Extract<StudyAction, { kind: 'answer' }>,
    active: StudyStep,
    sessionId: string,
  ): StudyResult {
    return {
      step: {
        ...active,
        phase: 'discussing',
        revision: action.revision + 1,
        answer: action.answer,
      },
      session: summary(sessionId),
    };
  }

  function prepareAnswer(overrides: Partial<StudyStep> = {}) {
    const { source, shell } = setup();
    const id = shell.newSession();
    const active = step({
      sessionId: id,
      id: 'step-answer',
      revision: 2,
      phase: 'awaiting_answer',
      ...overrides,
    });
    source.studyScript = (action) => {
      if (action.kind === 'start') return { step: active, session: summary(id) };
      if (action.kind === 'answer') return savedAnswer(action, active, id);
      return {};
    };
    source.setActiveStep(id, active);
    return { source, shell, id, active };
  }

  test('saves the answer with explicit review and sends the fixed response turn', async () => {
    const { source, shell, id } = prepareAnswer();
    await flush();
    await shell.startStudy('learn', { sessionId: id });
    shell.updateComposerDraft('private raw answer');
    expect(shell.reviewModelIdFor(id)).toBe(MODEL_A);

    await shell.sendStudyAnswer();

    const answerAction = source.studyActions.find(
      (action): action is Extract<StudyAction, { kind: 'answer' }> => action.kind === 'answer',
    );
    expect(answerAction).toMatchObject({
      kind: 'answer',
      stepId: 'step-answer',
      revision: 2,
      answer: 'private raw answer',
      reviewModelId: MODEL_A,
    });
    expect(source.sent).toHaveLength(1);
    expect(source.sent[0]?.text).toBe(TUTOR_RESPONSE_TEXT);
    expect(source.sent[0]?.text).not.toContain('private raw answer');
    expect(source.sent[0]?.selection).toEqual({ modelId: MODEL_A });
    expect(source.sent[0]?.turn).toMatchObject({
      tutor: {
        intent: 'response',
        stepId: 'step-answer',
        revision: 3,
        operationId: answerAction?.operationId,
      },
    });
    expect(shell.study.answerDraftFor(id, 'step-answer')).toBe('');
    expect(shell.study.activeStepFor(id)).toMatchObject({
      phase: 'discussing',
      revision: 3,
      answer: 'private raw answer',
    });
    expect(shell.study.stateFor(id).error).toBeNull();
    shell.dispose();
  });

  test('manual submission omits reviewModelId and never starts a paid turn', async () => {
    const { source, shell, id } = prepareAnswer();
    await flush();
    await shell.startStudy('learn', { sessionId: id });
    shell.setDraft(id, 'chat draft stays');
    shell.updateComposerDraft('manual answer');

    await shell.sendStudyAnswer(true);

    const answerAction = source.studyActions.find(
      (action): action is Extract<StudyAction, { kind: 'answer' }> => action.kind === 'answer',
    );
    expect(answerAction).toMatchObject({ kind: 'answer', answer: 'manual answer' });
    expect(answerAction).not.toHaveProperty('reviewModelId');
    expect(source.sent).toEqual([]);
    expect(shell.draftFor(id)).toBe('chat draft stays');
    expect(shell.study.activeStepFor(id)).toMatchObject({
      phase: 'discussing',
      revision: 3,
      answer: 'manual answer',
    });
    shell.dispose();
  });

  test('binds review to the selected enabled model and keeps tutorRequest model identity', async () => {
    const binding = { messageId: 'message-1', callId: 'call-1', modelId: MODEL_B };
    const first = prepareAnswer({ tutorRequest: binding });
    await flush();
    await first.shell.startStudy('learn', { sessionId: first.id });
    expect(first.shell.reviewModelIdFor(first.id)).toBeUndefined();

    first.source.access.set(MODEL_B, { enabled: true, available: true });
    await first.shell.refreshTutorAccess(MODEL_B);
    expect(first.shell.reviewModelIdFor(first.id)).toBeUndefined();
    await first.shell.selectModel(first.id, { modelId: MODEL_B });
    await first.shell.refreshTutorAccess(MODEL_B);
    expect(first.shell.reviewModelIdFor(first.id)).toBe(MODEL_B);
    first.shell.dispose();

    const second = prepareAnswer();
    await flush();
    await second.shell.startStudy('learn', { sessionId: second.id });
    expect(second.shell.reviewModelIdFor(second.id)).toBe(MODEL_A);
    second.source.access.set(MODEL_A, { enabled: true, available: false, reason: 'off' });
    await second.shell.refreshTutorAccess(MODEL_A);
    expect(second.shell.reviewModelIdFor(second.id)).toBeUndefined();
    second.shell.dispose();
  });

  test('revision after failed feedback keeps the saved answer and retries the same turn', async () => {
    const { source, shell, id } = prepareAnswer();
    await flush();
    await shell.startStudy('learn', { sessionId: id });
    shell.updateComposerDraft('saved answer');
    source.sendError = new WorkspaceSendError('tutor', WORKSPACE_TUTOR_REASON);
    const lookups = source.accessLookups.length;

    await shell.sendStudyAnswer();

    expect(source.studyActions.filter((action) => action.kind === 'answer')).toHaveLength(1);
    expect(source.sent).toHaveLength(1);
    expect(source.sent[0]?.text).toBe(TUTOR_RESPONSE_TEXT);
    expect(shell.activeSendError).toBe(WORKSPACE_TUTOR_REASON);
    expect(shell.retryTargetFor(id)).toBe('previous');
    expect(shell.draftFor(id)).toBe('');
    expect(shell.study.answerDraftFor(id, 'step-answer')).toBe('');
    expect(shell.study.activeStepFor(id)).toMatchObject({
      phase: 'discussing',
      answer: 'saved answer',
    });
    expect(source.accessLookups.length).toBeGreaterThan(lookups);

    source.sendError = null;
    await shell.retry(id);
    expect(source.sent).toHaveLength(2);
    expect(source.sent[1]?.text).toBe(TUTOR_RESPONSE_TEXT);
    expect(source.sent[1]?.turn).toEqual(source.sent[0]?.turn);
    expect(shell.activeSendError).toBeNull();
    expect(shell.retryTargetFor(id)).toBeNull();
    expect(shell.draftFor(id)).toBe('');
    shell.dispose();
  });

  test('revised answer after failed feedback starts a new operation and revision', async () => {
    const { source, shell, id } = prepareAnswer();
    await flush();
    await shell.startStudy('learn', { sessionId: id });
    shell.updateComposerDraft('first answer');
    source.sendError = new WorkspaceSendError('provider', WORKSPACE_PROVIDER_REASON);
    await shell.sendStudyAnswer();
    const first = source.sent[0]?.turn;
    expect(shell.retryTargetFor(id)).toBe('previous');

    source.sendError = null;
    shell.updateComposerDraft('second answer');
    await shell.sendStudyAnswer();

    const actions = source.studyActions.filter(
      (action): action is Extract<StudyAction, { kind: 'answer' }> => action.kind === 'answer',
    );
    expect(actions).toHaveLength(2);
    expect(actions[1]).toMatchObject({
      kind: 'answer',
      revision: 3,
      answer: 'second answer',
      reviewModelId: MODEL_A,
    });
    expect(actions[1]?.operationId).not.toBe(actions[0]?.operationId);
    expect(source.sent).toHaveLength(2);
    expect(source.sent[1]?.text).toBe(TUTOR_RESPONSE_TEXT);
    expect(source.sent[1]?.turn).not.toEqual(first);
    expect(source.sent[1]?.turn).toMatchObject({
      tutor: {
        intent: 'response',
        stepId: 'step-answer',
        revision: 4,
        operationId: actions[1]?.operationId,
      },
    });
    expect(shell.retryTargetFor(id)).toBeNull();
    expect(shell.activeSendError).toBeNull();
    shell.dispose();
  });

  test('tutor-issued diagnostic requires an answer and sends feedback after it is saved', async () => {
    const { source, shell } = setup();
    await flush();
    const id = shell.newSession();
    const diagnostic = step({
      sessionId: id,
      id: 'step-diagnostic',
      mode: 'diagnostic',
      reason: 'diagnostic',
      phase: 'awaiting_answer',
      revision: 1,
      tutorRequest: { messageId: 'message-1', callId: 'call-1', modelId: MODEL_A },
    });
    source.studyScript = (action) => {
      if (action.kind === 'start') return { step: diagnostic, session: summary(id) };
      if (action.kind === 'answer') {
        return {
          step: {
            ...diagnostic,
            phase: 'awaiting_assessment',
            revision: action.revision + 1,
            answer: action.answer,
          },
          session: summary(id),
        };
      }
      return {};
    };
    source.setActiveStep(id, diagnostic);
    await shell.startStudy('learn', { sessionId: id });
    expect(shell.answerIntentFor(id)).toMatchObject({ required: true, canSubmit: true });
    expect(shell.reviewModelIdFor(id)).toBe(MODEL_A);

    shell.updateComposerDraft('   ');
    await shell.sendStudyAnswer();
    expect(source.studyActions.some((action) => action.kind === 'answer')).toBe(false);
    expect(source.sent).toEqual([]);

    shell.updateComposerDraft('diagnostic response');
    await shell.sendStudyAnswer();
    const answerAction = source.studyActions.find(
      (action): action is Extract<StudyAction, { kind: 'answer' }> => action.kind === 'answer',
    );
    expect(answerAction).toMatchObject({
      kind: 'answer',
      stepId: 'step-diagnostic',
      revision: 1,
      answer: 'diagnostic response',
      reviewModelId: MODEL_A,
    });
    expect(source.sent).toHaveLength(1);
    expect(source.sent[0]?.turn).toMatchObject({
      tutor: {
        intent: 'response',
        stepId: 'step-diagnostic',
        revision: 2,
        operationId: answerAction?.operationId,
      },
    });
    expect(shell.study.activeStepFor(id)).toMatchObject({
      phase: 'awaiting_assessment',
      revision: 2,
      answer: 'diagnostic response',
    });
    shell.updateComposerDraft('   ');
    await shell.sendStudyAnswer();
    expect(source.studyActions.filter((action) => action.kind === 'answer')).toHaveLength(1);
    expect(source.sent).toHaveLength(1);
    shell.dispose();
  });

  test('revoked access before submission saves manually without sharing the answer', async () => {
    const { source, shell, id } = prepareAnswer();
    await flush();
    await shell.startStudy('learn', { sessionId: id });
    source.access.set(MODEL_A, { enabled: false, available: true });
    await shell.refreshTutorAccess(MODEL_A);
    expect(shell.reviewModelIdFor(id)).toBeUndefined();
    shell.updateComposerDraft('answer after revoke');

    await shell.sendStudyAnswer();

    const answerAction = source.studyActions.find(
      (action): action is Extract<StudyAction, { kind: 'answer' }> => action.kind === 'answer',
    );
    expect(answerAction).toMatchObject({ kind: 'answer', answer: 'answer after revoke' });
    expect(answerAction).not.toHaveProperty('reviewModelId');
    expect(source.sent).toEqual([]);
    expect(shell.study.activeStepFor(id)).toMatchObject({
      phase: 'discussing',
      answer: 'answer after revoke',
    });
    shell.dispose();
  });
});

describe('ShellModel learning document interactions', () => {
  test('signals structured selection, preserves drafts across Ask and submits once with review', async () => {
    const { source, shell } = setup();
    await flush();
    const id = shell.newSession();
    const active = documentStep(choiceDocument(), { sessionId: id, id: 'step-choice' });
    source.studyScript = (action) => {
      if (action.kind === 'start') return { step: active, session: summary(id) };
      if (action.kind === 'answer') {
        return {
          step: {
            ...active,
            phase: 'awaiting_assessment',
            revision: active.revision + 1,
            answer: '2. log n',
            selection: action.selection,
          },
          session: summary(id),
        };
      }
      return {};
    };
    source.setActiveStep(id, active);
    await shell.startStudy('learn', { sessionId: id });

    const initial = shell.answerIntentFor(id);
    expect(initial).toMatchObject({
      stepId: active.id,
      required: true,
      structured: true,
      label: 'Choose one',
      canSubmit: false,
    });
    expect(initial?.submitReason).toBe('Complete your selection before submitting.');

    shell.selectLearningAnswer(id, ['opt-log']);
    expect(shell.learningSelectionFor(id, active)).toEqual(['opt-log']);
    expect(shell.answerIntentFor(id)).toMatchObject({
      structured: true,
      canSubmit: true,
    });
    shell.updateComposerDraft('answer draft kept');
    shell.setComposerIntent(id, 'ask');
    shell.updateComposerDraft('side question');
    expect(shell.learningSelectionFor(id, active)).toEqual(['opt-log']);
    expect(shell.composerDraftFor(id)).toBe('side question');
    shell.setComposerIntent(id, 'answer');
    expect(shell.composerDraftFor(id)).toBe('answer draft kept');

    await shell.sendStudyAnswer();

    expect(source.studyActions.at(-1)).toMatchObject({
      kind: 'answer',
      stepId: active.id,
      revision: active.revision,
      answer: '',
      selection: ['opt-log'],
      reviewModelId: MODEL_A,
    });
    expect(source.sent).toHaveLength(1);
    expect(source.sent[0]?.text).toBe(TUTOR_RESPONSE_TEXT);
    expect(shell.study.activeStepFor(id)).toMatchObject({
      phase: 'awaiting_assessment',
      selection: ['opt-log'],
    });
    expect(shell.answerIntentFor(id)).toBeNull();
    expect(shell.reviewModelIdFor(id)).toBeUndefined();
    expect(shell.learningInteractionFor(id)).toMatchObject({
      stepId: active.id,
      revision: active.revision + 1,
      selection: ['opt-log'],
      disabled: true,
    });
    const actions = source.studyActions.length;
    await shell.sendStudyAnswer();
    expect(source.studyActions).toHaveLength(actions);
    shell.dispose();
  });

  test('submits a manual selection without review or a feedback turn', async () => {
    const { source, shell } = setup();
    await flush();
    const id = shell.newSession();
    const active = documentStep(choiceDocument(), { sessionId: id, id: 'step-manual-select' });
    source.studyScript = (action) => {
      if (action.kind === 'start') return { step: active, session: summary(id) };
      if (action.kind === 'answer') {
        return {
          step: {
            ...active,
            phase: 'awaiting_assessment',
            revision: active.revision + 1,
            answer: '1. n',
            selection: action.selection,
          },
          session: summary(id),
        };
      }
      return {};
    };
    source.setActiveStep(id, active);
    await shell.startStudy('learn', { sessionId: id });
    shell.selectLearningAnswer(id, ['opt-linear']);
    await shell.sendStudyAnswer(true);
    expect(source.studyActions.at(-1)).toMatchObject({
      kind: 'answer',
      answer: '',
      selection: ['opt-linear'],
    });
    expect(source.studyActions.at(-1)).not.toHaveProperty('reviewModelId');
    expect(source.sent).toEqual([]);
    shell.dispose();
  });

  test('signals structured multi-selection and matching only for complete valid selections', async () => {
    const { source, shell } = setup();
    await flush();
    source.access.set(MODEL_A, {
      enabled: true,
      available: true,
      discoverWidgets: true,
      widgets: ['ai-tutor/Matching@1'],
    });
    await shell.refreshTutorAccess(MODEL_A);
    const id = shell.newSession();
    const matchingDocument = learningDocument(
      [
        {
          id: 'block-matching',
          kind: 'matching',
          label: 'Match both',
          options: [
            { id: 'left-1', label: 'Left one' },
            { id: 'left-2', label: 'Left two' },
          ],
          targets: [
            { id: 'right-1', label: 'Right one' },
            { id: 'right-2', label: 'Right two' },
          ],
          widget: { owner: 'ai-tutor', name: 'Matching', version: 1 },
        },
        { id: 'block-submit', kind: 'submit' },
      ],
      'occurrence-matching',
    );
    const active = documentStep(matchingDocument, { sessionId: id, id: 'step-matching' });
    source.studyScript = (action) =>
      action.kind === 'start' ? { step: active, session: summary(id) } : {};
    source.setActiveStep(id, active);
    await shell.startStudy('learn', { sessionId: id });

    expect(shell.answerIntentFor(id)).toMatchObject({
      structured: true,
      label: 'Match both',
      canSubmit: false,
    });
    shell.selectLearningAnswer(id, ['right-1']);
    expect(shell.answerIntentFor(id)).toMatchObject({ structured: true, canSubmit: false });
    shell.selectLearningAnswer(id, ['right-1', 'right-2']);
    expect(shell.answerIntentFor(id)).toMatchObject({ structured: true, canSubmit: true });
    shell.dispose();

    const multi = setup();
    await flush();
    const multiId = multi.shell.newSession();
    const multiDocument = learningDocument(
      [
        {
          id: 'block-multi',
          kind: 'multiChoice',
          label: 'Pick all that apply',
          options: [
            { id: 'opt-a', label: 'A' },
            { id: 'opt-b', label: 'B' },
          ],
        },
        { id: 'block-submit', kind: 'submit' },
      ],
      'occurrence-multi',
    );
    const multiStep = documentStep(multiDocument, {
      sessionId: multiId,
      id: 'step-multi',
    });
    multi.source.studyScript = (action) =>
      action.kind === 'start' ? { step: multiStep, session: summary(multiId) } : {};
    multi.source.setActiveStep(multiId, multiStep);
    await multi.shell.startStudy('learn', { sessionId: multiId });
    expect(multi.shell.answerIntentFor(multiId)).toMatchObject({
      structured: true,
      label: 'Pick all that apply',
      canSubmit: false,
    });
    multi.shell.selectLearningAnswer(multiId, ['opt-b', 'opt-a']);
    expect(multi.shell.answerIntentFor(multiId)).toMatchObject({
      structured: true,
      canSubmit: true,
    });
    multi.shell.dispose();
  });

  test('uses the specialist intersection and falls back to manual review-free text when unavailable', async () => {
    const { source, shell } = setup();
    await flush();
    const id = shell.newSession();
    const active = documentStep(orderingDocument(), { sessionId: id, id: 'step-order' });
    source.studyScript = (action) => {
      if (action.kind === 'start') return { step: active, session: summary(id) };
      if (action.kind === 'answer') {
        return {
          step: {
            ...active,
            phase: 'awaiting_assessment',
            revision: active.revision + 1,
            answer: '1. First\n2. Second',
          },
          session: summary(id),
        };
      }
      return {};
    };
    source.setActiveStep(id, active);
    await shell.startStudy('learn', { sessionId: id });

    const fallbackIntent = shell.answerIntentFor(id);
    expect(fallbackIntent).toMatchObject({ label: 'Answer', canSubmit: true });
    expect(fallbackIntent?.structured).toBeUndefined();
    expect(shell.reviewModelIdFor(id)).toBeUndefined();
    expect(shell.learningWidgetsFor(id)).toEqual([]);
    shell.updateComposerDraft('/next');
    await shell.sendStudyAnswer();
    expect(source.studyActions.filter((action) => action.kind === 'start')).toHaveLength(1);
    expect(source.studyActions.at(-1)).toMatchObject({ kind: 'answer', answer: '/next' });
    expect(source.studyActions.at(-1)).not.toHaveProperty('selection');
    expect(source.studyActions.at(-1)).not.toHaveProperty('reviewModelId');
    expect(source.sent).toEqual([]);
    shell.dispose();

    const granted = setup();
    await flush();
    granted.source.access.set(MODEL_A, {
      enabled: true,
      available: true,
      discoverWidgets: true,
      widgets: ['ai-tutor/Ordering@1'],
    });
    await granted.shell.refreshTutorAccess(MODEL_A);
    const grantedId = granted.shell.newSession();
    const grantedStep = documentStep(orderingDocument(), {
      sessionId: grantedId,
      id: 'step-order-granted',
    });
    granted.source.studyScript = (action) => {
      if (action.kind === 'start') return { step: grantedStep, session: summary(grantedId) };
      return {};
    };
    granted.source.setActiveStep(grantedId, grantedStep);
    await granted.shell.startStudy('learn', { sessionId: grantedId });
    expect(granted.shell.learningWidgetsFor(grantedId)).toEqual(['ai-tutor/Ordering@1']);
    expect(granted.shell.answerIntentFor(grantedId)).toMatchObject({
      structured: true,
      label: 'Order the steps',
      canSubmit: false,
    });
    granted.shell.selectLearningAnswer(grantedId, ['opt-a', 'opt-b']);
    expect(granted.shell.answerIntentFor(grantedId)).toMatchObject({ canSubmit: true });
    expect(granted.shell.reviewModelIdFor(grantedId)).toBe(MODEL_A);
    learningWidgets.setEnabled(false);
    expect(granted.shell.learningWidgetsFor(grantedId)).toEqual([]);
    expect(granted.shell.answerIntentFor(grantedId)?.structured).toBeUndefined();
    granted.shell.dispose();
  });

  test('treats a missing CodeTrace widget as manual-only without paid review', async () => {
    const { source, shell } = setup();
    await flush();
    source.access.set(MODEL_A, {
      enabled: true,
      available: true,
      discoverWidgets: true,
      widgets: ['ai-tutor/Ordering@1'],
    });
    await shell.refreshTutorAccess(MODEL_A);
    const id = shell.newSession();
    const active = documentStep(codeTraceDocument(), { sessionId: id, id: 'step-trace' });
    source.studyScript = (action) => {
      if (action.kind === 'start') return { step: active, session: summary(id) };
      return {};
    };
    source.setActiveStep(id, active);
    await shell.startStudy('learn', { sessionId: id });

    expect(shell.reviewModelIdFor(id)).toBeUndefined();
    expect(shell.answerIntentFor(id)).toMatchObject({ label: 'Describe the order' });
    shell.updateComposerDraft('first, second');
    await shell.sendStudyAnswer();
    expect(source.studyActions.at(-1)).toMatchObject({
      kind: 'answer',
      answer: 'first, second',
    });
    expect(source.studyActions.at(-1)).not.toHaveProperty('reviewModelId');
    shell.dispose();
  });

  test('sets a clarification draft on hint without sending and preserves the answer state', async () => {
    const { source, shell } = setup();
    await flush();
    const id = shell.newSession();
    const active = documentStep(choiceDocument(), { sessionId: id, id: 'step-hint' });
    source.studyScript = (action) =>
      action.kind === 'start' ? { step: active, session: summary(id) } : {};
    source.setActiveStep(id, active);
    await shell.startStudy('learn', { sessionId: id });
    shell.selectLearningAnswer(id, ['opt-log']);
    shell.updateComposerDraft('my answer draft');

    shell.requestLearningHint(id);

    expect(shell.composerIntentFor(id)).toBe('ask');
    expect(shell.draftFor(id)).toBe(LEARNING_HINT_REQUEST_DRAFT);
    expect(shell.study.answerDraftFor(id, active.id)).toBe('my answer draft');
    expect(shell.learningSelectionFor(id, active)).toEqual(['opt-log']);
    await flush();
    expect(source.sent).toEqual([]);
    expect(source.studyActions.filter((action) => action.kind === 'answer')).toHaveLength(0);
    shell.dispose();
  });

  test('enforces the short composer limit from an Input block', async () => {
    const { source, shell } = setup();
    await flush();
    const id = shell.newSession();
    const inputDocument = learningDocument([
      { id: 'block-input', kind: 'input', label: 'Short answer' },
      { id: 'block-submit', kind: 'submit' },
    ]);
    const active = documentStep(inputDocument, { sessionId: id, id: 'step-input' });
    source.studyScript = (action) =>
      action.kind === 'start' ? { step: active, session: summary(id) } : {};
    source.setActiveStep(id, active);
    await shell.startStudy('learn', { sessionId: id });
    shell.updateComposerDraft('x'.repeat(LEARNING_INPUT_MAX_LENGTH + 1));
    expect(shell.answerIntentFor(id)).toMatchObject({
      label: 'Short answer',
      canSubmit: false,
      submitReason: `Keep your answer to ${LEARNING_INPUT_MAX_LENGTH} characters or fewer.`,
    });
    shell.updateComposerDraft('x'.repeat(LEARNING_INPUT_MAX_LENGTH));
    expect(shell.answerIntentFor(id)).toMatchObject({ canSubmit: true });
    shell.dispose();
  });

  test('refreshes tutor access once after a refused specialist answer and offers manual fallback', async () => {
    const { source, shell } = setup();
    await flush();
    source.access.set(MODEL_A, {
      enabled: true,
      available: true,
      discoverWidgets: true,
      widgets: ['ai-tutor/Ordering@1'],
    });
    await shell.refreshTutorAccess(MODEL_A);
    const id = shell.newSession();
    const active = documentStep(orderingDocument(), { sessionId: id, id: 'step-refused' });
    source.studyScript = (action) => {
      if (action.kind === 'start') return { step: active, session: summary(id) };
      if (action.kind === 'answer') {
        throw new LlmSettingsError({
          code: 'permission_denied',
          message: 'Specialist access was revoked elsewhere.',
          retryable: false,
        });
      }
      return {};
    };
    source.setActiveStep(id, active);
    await shell.startStudy('learn', { sessionId: id });
    shell.selectLearningAnswer(id, ['opt-a', 'opt-b']);
    expect(shell.answerIntentFor(id)).toMatchObject({ structured: true, canSubmit: true });
    expect(shell.reviewModelIdFor(id)).toBe(MODEL_A);

    source.access.set(MODEL_A, {
      enabled: true,
      available: false,
      reason: 'Tutor access was revoked.',
    });
    const lookups = source.accessLookups.length;
    await shell.sendStudyAnswer();
    await flush();

    expect(source.accessLookups).toHaveLength(lookups + 1);
    expect(source.studyActions.filter((action) => action.kind === 'answer')).toHaveLength(1);
    const fallback = shell.answerIntentFor(id);
    expect(fallback).toMatchObject({ label: 'Answer' });
    expect(fallback?.structured).toBeUndefined();
    expect(shell.reviewModelIdFor(id)).toBeUndefined();
    expect(shell.learningWidgetsFor(id)).toEqual([]);
    shell.dispose();
  });

  test('drops a stale structured review when a new snapshot revokes widgets while pending', async () => {
    const { source, shell } = setup();
    await flush();
    source.access.set(MODEL_A, {
      enabled: true,
      available: true,
      discoverWidgets: true,
      widgets: ['ai-tutor/Ordering@1'],
    });
    await shell.refreshTutorAccess(MODEL_A);
    const id = shell.newSession();
    const active = documentStep(orderingDocument(), { sessionId: id, id: 'step-pending' });
    let resolveAnswer!: (result: StudyResult) => void;
    const answerPromise = new Promise<StudyResult>((resolve) => {
      resolveAnswer = resolve;
    });
    source.studyScript = (action) => {
      if (action.kind === 'start') return { step: active, session: summary(id) };
      if (action.kind === 'answer') return answerPromise;
      return {};
    };
    source.setActiveStep(id, active);
    await shell.startStudy('learn', { sessionId: id });
    shell.selectLearningAnswer(id, ['opt-a', 'opt-b']);
    expect(shell.answerIntentFor(id)).toMatchObject({ structured: true, canSubmit: true });
    expect(shell.reviewModelIdFor(id)).toBe(MODEL_A);

    const sending = shell.sendStudyAnswer();
    await flush();
    expect(shell.sendingAnswerFor(id)).toBe(true);
    source.access.set(MODEL_A, {
      enabled: true,
      available: true,
      discoverWidgets: true,
    });
    await shell.refreshTutorAccess(MODEL_A);

    expect(shell.reviewModelIdFor(id)).toBeUndefined();
    const pendingIntent = shell.answerIntentFor(id);
    expect(pendingIntent).toMatchObject({ label: 'Answer', canSubmit: false });
    expect(pendingIntent?.structured).toBeUndefined();
    expect(shell.learningInteractionFor(id)?.widgets).toEqual([]);

    resolveAnswer({
      step: {
        ...active,
        phase: 'awaiting_assessment',
        revision: active.revision + 1,
        answer: '1. First\n2. Second',
        selection: ['opt-a', 'opt-b'],
      },
      session: summary(id),
    });
    await sending;
    expect(source.sent).toEqual([]);
    expect(source.studyActions.filter((action) => action.kind === 'answer')).toHaveLength(1);
    shell.dispose();
  });

  test('keeps widgets and saved selection for read-only history cards', async () => {
    const { source, shell } = setup();
    await flush();
    source.access.set(MODEL_A, {
      enabled: true,
      available: true,
      discoverWidgets: true,
      widgets: ['ai-tutor/Ordering@1'],
    });
    await shell.refreshTutorAccess(MODEL_A);
    const id = shell.newSession();
    const completed = {
      ...documentStep(orderingDocument(), { sessionId: id, id: 'step-history' }),
      phase: 'completed' as const,
      revision: 2,
      answer: '1. First\n2. Second',
      selection: ['opt-a', 'opt-b'],
      outcome: 'correct' as const,
      syncId: 3,
    };
    source.setSessionMessages(id, [
      { id: 'msg-study', role: 'study', text: completed.title, step: completed },
    ]);
    await shell.loadSession(id);

    expect(shell.learningInteractionFor(id)).toMatchObject({
      stepId: completed.id,
      revision: completed.revision,
      selection: ['opt-a', 'opt-b'],
      widgets: ['ai-tutor/Ordering@1'],
      disabled: true,
    });
    shell.dispose();
  });

  test('advertises granted and supported widgets only for unbound conversations', async () => {
    const { source, shell } = setup();
    await flush();
    source.access.set(MODEL_A, {
      enabled: true,
      available: true,
      discoverWidgets: true,
      widgets: ['ai-tutor/Ordering@1', 'ai-tutor/Unknown@1'],
    });
    await shell.refreshTutorAccess(MODEL_A);
    const id = shell.newSession();
    shell.setDraft(id, 'Teach me closures');
    await shell.send();
    expect(source.sent[0]?.turn).toMatchObject({
      tutor: { intent: 'conversation', widgets: ['ai-tutor/Ordering@1'] },
    });

    const active = step({ sessionId: id, id: 'step-bound', revision: 4 });
    shell.study.applySnapshot(id, { id, title: 'Scope', messages: [], activeStep: active });
    shell.setDraft(id, 'Clarify the question');
    await shell.send();
    expect(source.sent[1]?.turn).toMatchObject({
      tutor: { intent: 'conversation', stepId: 'step-bound', revision: 4 },
    });
    expect((source.sent[1]?.turn as { tutor?: object } | undefined)?.tutor).not.toHaveProperty(
      'widgets',
    );

    learningWidgets.setEnabled(false);
    const other = shell.newSession();
    shell.setDraft(other, 'Teach me scope');
    await shell.send();
    expect(source.sent[2]?.turn).toMatchObject({ tutor: { intent: 'conversation' } });
    expect((source.sent[2]?.turn as { tutor?: object } | undefined)?.tutor).not.toHaveProperty(
      'widgets',
    );
    shell.dispose();
  });
});

describe('ShellModel tutor effects and assessment', () => {
  test('overlays program lifecycle state on the matching assistant message', async () => {
    const { source, shell } = setup();
    await flush();
    const id = shell.newSession();
    const message: ShellMessage = {
      id: 'message-program',
      role: 'assistant',
      text: 'I can draft a program.',
      tutor: { kind: 'program', goal: 'Learn JavaScript in two weeks' },
    };
    const readyReview: TutorProgramReview = {
      program: {
        sessionId: id,
        messageId: message.id,
        generationId: 'gen-1',
        status: 'ready',
        updatedAt: NOW,
      },
      record: {
        id: 'gen-1',
        source: { kind: 'chat', chatSessionId: id },
        status: 'ready',
        attempts: 1,
        maxAttempts: 2,
        createdAt: NOW,
        updatedAt: NOW,
      },
    };
    source.setSessionMessages(id, [message]);
    source.setSessionProgram(id, readyReview.program);
    source.programActionScript = () => ({ ...readyReview, reviewToken: 'token-1' });
    await shell.loadSession(id);
    await flush();
    expect(source.tutorProgramActions).toEqual([
      {
        sessionId: id,
        messageId: message.id,
        kind: 'review',
        generationId: 'gen-1',
      },
    ]);
    expect(shell.messagesFor(id)[0]).toMatchObject({
      id: message.id,
      tutor: { kind: 'program', goal: 'Learn JavaScript in two weeks' },
      tutorProgram: {
        program: readyReview.program,
        record: readyReview.record,
        reviewToken: 'token-1',
      },
    });
    shell.dispose();
  });

  test('assessment Accept/Change confirms the chosen outcome through the direct study action', async () => {
    const { source, shell } = setup();
    await flush();
    const id = shell.newSession();
    const active = step({
      sessionId: id,
      id: 'step-assess',
      phase: 'discussing',
      revision: 4,
      answer: 'my answer',
    });
    const message: ShellMessage = {
      id: 'message-assessment',
      role: 'assistant',
      text: 'Here is a suggested outcome.',
      tutor: {
        kind: 'assessment',
        stepId: active.id,
        revision: active.revision,
        outcome: 'partial',
        rationale: 'The ordering is partially right.',
        assisted: false,
      },
    };
    source.setSessionMessages(id, [message]);
    source.setActiveStep(id, active);
    shell.study.applySnapshot(id, {
      id,
      title: 'Scope',
      messages: [message],
      activeStep: active,
    });
    await shell.loadSession(id);
    source.studyScript = (action) => ({
      step: {
        ...active,
        phase: 'completed',
        revision: action.kind === 'confirm' ? action.revision + 1 : active.revision,
        outcome: action.kind === 'confirm' ? action.outcome : undefined,
        syncId: 4,
      },
      session: summary(id),
    });

    await expect(
      shell.confirmTutorAssessment(id, {
        messageId: message.id,
        stepId: active.id,
        revision: active.revision,
        outcome: 'incorrect',
      }),
    ).resolves.toBe(true);
    expect(source.studyActions[0]).toMatchObject({
      kind: 'confirm',
      sessionId: id,
      stepId: active.id,
      revision: 4,
      outcome: 'incorrect',
    });
    shell.dispose();
  });

  test('stale assessment revisions cannot confirm and report an outdated notice', async () => {
    const { source, shell } = setup();
    await flush();
    const id = shell.newSession();
    const active = step({
      sessionId: id,
      id: 'step-assess',
      phase: 'discussing',
      revision: 5,
      answer: 'my answer',
    });
    const message: ShellMessage = {
      id: 'message-assessment',
      role: 'assistant',
      text: 'Suggested outcome.',
      tutor: {
        kind: 'assessment',
        stepId: active.id,
        revision: 4,
        outcome: 'correct',
        rationale: 'Looks right.',
        assisted: false,
      },
    };
    source.setSessionMessages(id, [message]);
    shell.study.applySnapshot(id, {
      id,
      title: 'Scope',
      messages: [message],
      activeStep: active,
    });
    await shell.loadSession(id);

    await expect(
      shell.confirmTutorAssessment(id, {
        messageId: message.id,
        stepId: active.id,
        revision: 4,
        outcome: 'correct',
      }),
    ).resolves.toBe(false);
    expect(source.studyActions).toEqual([]);
    expect(shell.tutorConfirmErrorFor(id)).toMatchObject({
      title: 'Outdated suggestion',
      messageId: message.id,
    });
    shell.dispose();
  });

  test('program actions retry through the controller with generation-bound operation ids', async () => {
    const { source, shell } = setup();
    await flush();
    const id = shell.newSession();
    const failedProgram = {
      sessionId: id,
      messageId: 'message-program',
      generationId: 'gen-1',
      status: 'failed' as const,
      updatedAt: NOW,
    };
    shell.tutorPrograms.applyProgramSnapshot(id, failedProgram);
    const record: ProgramGenerationRecord = {
      id: 'gen-2',
      source: { kind: 'chat', chatSessionId: id },
      status: 'running',
      attempts: 1,
      maxAttempts: 2,
      createdAt: NOW,
      updatedAt: NOW,
    };
    source.programActionScript = () => ({
      program: { ...failedProgram, generationId: 'gen-2', status: 'running' },
      record,
    });

    await shell.tutorPrograms.retryProgram(id, {
      messageId: failedProgram.messageId,
      generationId: failedProgram.generationId,
    });
    expect(source.tutorProgramActions[0]).toMatchObject({
      sessionId: id,
      messageId: failedProgram.messageId,
      kind: 'retry',
      generationId: failedProgram.generationId,
      operationId: expect.any(String),
    });
    shell.dispose();
  });
});
